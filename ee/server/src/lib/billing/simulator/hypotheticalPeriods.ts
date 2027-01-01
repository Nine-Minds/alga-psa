/**
 * Hypothetical billing timeline generation for the EE contract simulator.
 *
 * The simulator never reads or writes `recurring_service_periods`; every
 * service period is generated in memory through the same pure cadence layer
 * (`shared/billingClients/materialize*ServicePeriods`) that production
 * materialization uses, so hypothetical timelines cannot drift from the
 * periods real invoicing would settle.
 *
 * The overall invoice timeline is `horizon.period_count` consecutive periods
 * of the CONTRACT's billing frequency starting at `horizon.start_date`. Each
 * line generates service periods on its own cadence; a service period is
 * assigned to the invoice period whose window contains its due boundary
 * (advance: the service period start; arrears: the exclusive service-period
 * end boundary — arrears bills after the covered period closes).
 */

import type {
  IPersistedRecurringObligationRef,
  IRecurringActivityWindow,
  IRecurringServicePeriod,
  IRecurringServicePeriodRecord,
  ISO8601String,
  ScenarioBillingSchedule,
  ScenarioLine,
  SimulationHorizon,
} from '@alga-psa/types';
import { assertSimulationPeriodCountWithinBounds, RECURRING_RANGE_SEMANTICS } from '@alga-psa/types';
import type { ResolvedBillingTiming } from '@alga-psa/billing/lib/billing/domain';
import { toISODate, toPlainDate } from '@alga-psa/core';
import { resolveContractLineBillingWindow } from '@alga-psa/billing/lib/billing/contractLineCoverage';
import { generateClientCadenceServicePeriods } from '@alga-psa/shared/billingClients/clientCadenceServicePeriods';
import { materializeClientCadenceServicePeriods } from '@alga-psa/shared/billingClients/materializeClientCadenceServicePeriods';
import { materializeContractCadenceServicePeriods } from '@alga-psa/shared/billingClients/materializeContractCadenceServicePeriods';
import {
  calculateServicePeriodCoverage,
  intersectActivityWindow,
  resolveCadenceOwner,
} from '@alga-psa/shared/billingClients/recurringTiming';
import {
  contractLineRecurringStreams,
  type RecurringChargeStream,
} from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { simulationRefusal } from './simulationRefusal';

export type SimulatorBillingCycle =
  | 'monthly'
  | 'quarterly'
  | 'semi-annually'
  | 'annually';

const SIMULATOR_SOURCE_RULE_VERSION = 'contract-simulator:v1';

/**
 * Normalizes a stored billing frequency to the cadences the simulator (and
 * the contract cadence generators) support. Unknown/absent values fall back
 * to monthly; callers that care can detect the fallback via
 * isSupportedBillingFrequency and surface a diagnostic.
 */
export function normalizeBillingCycle(
  frequency: string | null | undefined,
): SimulatorBillingCycle {
  switch ((frequency ?? '').trim().toLowerCase()) {
    case 'quarterly':
      return 'quarterly';
    case 'semi-annually':
    case 'semi-annual':
    case 'semiannually':
      return 'semi-annually';
    case 'annually':
    case 'annual':
    case 'yearly':
      return 'annually';
    default:
      return 'monthly';
  }
}

/** Client cadence also supports week-based periods; contract cadence does not. */
export function normalizeClientBillingCycle(
  frequency: string | null | undefined,
): SimulatorBillingCycle | 'weekly' | 'bi-weekly' {
  const normalized = (frequency ?? '').trim().toLowerCase();
  return normalized === 'weekly' || normalized === 'bi-weekly'
    ? normalized
    : normalizeBillingCycle(normalized);
}

export function isSupportedBillingFrequency(
  frequency: string | null | undefined,
): boolean {
  const normalized = (frequency ?? '').trim().toLowerCase();
  return (
    normalized === '' ||
    normalized === 'monthly' ||
    normalized === 'quarterly' ||
    normalized === 'semi-annually' ||
    normalized === 'semi-annual' ||
    normalized === 'semiannually' ||
    normalized === 'annually' ||
    normalized === 'annual' ||
    normalized === 'yearly'
  );
}

export function monthsPerCycle(cycle: SimulatorBillingCycle): number {
  switch (cycle) {
    case 'monthly':
      return 1;
    case 'quarterly':
      return 3;
    case 'semi-annually':
      return 6;
    case 'annually':
      return 12;
  }
}

/** One invoice period of the simulated timeline. Dates are 'YYYY-MM-DD'. */
export interface SimulatedInvoicePeriodWindow {
  index: number;
  /** Inclusive first day of the invoice period. */
  startDate: ISO8601String;
  /** Exclusive end boundary ([start, end) semantics). */
  endDateExclusive: ISO8601String;
}

export function buildInvoicePeriods(
  horizon: SimulationHorizon,
  schedule: ScenarioBillingSchedule,
): SimulatedInvoicePeriodWindow[] {
  if (!Number.isInteger(horizon.period_count) || horizon.period_count < 1) {
    throw simulationRefusal(
      "CONTRACT_SIMULATION_SCENARIO_INVALID",
      `Simulation horizon requires a positive integer period_count; got ${horizon.period_count}. Choose a number of billing periods to simulate.`,
    );
  }
  assertSimulationPeriodCountWithinBounds(horizon.period_count);
  if (!horizon.start_date) {
    throw simulationRefusal(
      "CONTRACT_SIMULATION_SCENARIO_INVALID",
      "Simulation horizon requires a start_date. Choose a start date for the simulation.",
    );
  }

  const windows = listInvoiceWindows(
    schedule,
    toISODate(toPlainDate(horizon.start_date)),
    horizon.period_count,
  );
  return windows.map((window, index) => ({
    index,
    startDate: window.start,
    endDateExclusive: window.end,
  }));
}

const SCHEDULE_OBLIGATION: IPersistedRecurringObligationRef = {
  tenant: 'contract-simulator',
  obligationId: 'invoice-schedule',
  chargeFamily: 'fixed',
};

/** More days than any one billing cycle spans, so a chunk always reaches its periods. */
const MAX_CYCLE_DAYS = 366;
const WINDOWS_PER_CHUNK = 60;

/**
 * `count` consecutive invoice windows of a client billing schedule, the first
 * being the window that contains `from`. Windows come from the shared
 * client-cadence generator, which takes the client's persisted cycle windows
 * (`schedule.history`) verbatim and anchors the current cycle only outside
 * them. Generation starts at the earliest history window, because the
 * window containing `from` after a cycle change depends on where the last
 * persisted window ended, not on the new anchor alone.
 */
export function listInvoiceWindows(
  schedule: ScenarioBillingSchedule,
  from: string,
  count: number,
): Array<{ start: string; end: string }> {
  assertSimulationPeriodCountWithinBounds(count);
  const historicalCycles = scheduleHistoricalCycles(schedule);
  const earliestHistory = historicalCycles
    .map((cycle) => toISODate(toPlainDate(cycle.start)))
    .sort()[0];
  let cursor = earliestHistory && earliestHistory < from ? earliestHistory : from;
  const anchorSettings = {
    dayOfMonth: schedule.anchor.day_of_month,
    monthOfYear: schedule.anchor.month_of_year,
    dayOfWeek: schedule.anchor.day_of_week,
    referenceDate: schedule.anchor.reference_date,
  };
  const windows: Array<{ start: string; end: string }> = [];
  while (windows.length < count) {
    const remaining = Math.min(count - windows.length, WINDOWS_PER_CHUNK);
    const base = cursor > from ? cursor : from;
    const rangeEnd = toISODate(
      toPlainDate(base).add({ days: remaining * MAX_CYCLE_DAYS }),
    );
    const chunk = generateClientCadenceServicePeriods({
      billingCycle: schedule.billing_cycle,
      rangeStart: toUtcMidnight(cursor),
      rangeEnd: toUtcMidnight(rangeEnd),
      sourceObligation: SCHEDULE_OBLIGATION,
      duePosition: 'advance',
      anchorSettings,
      historicalCycles,
    });
    if (chunk.length === 0) {
      throw new Error('Invoice schedule generation produced no windows.');
    }
    for (const period of chunk) {
      const end = toISODate(toPlainDate(period.end));
      if (end > from && windows.length < count) {
        windows.push({ start: toISODate(toPlainDate(period.start)), end });
      }
    }
    cursor = toISODate(toPlainDate(chunk[chunk.length - 1].end));
  }
  return windows;
}

function toUtcMidnight(value: ISO8601String): ISO8601String {
  return `${toISODate(toPlainDate(value))}T00:00:00Z`;
}

/**
 * A scenario schedule's billed cycle history in the UTC-midnight form the
 * shared client-cadence generator requires. The scenario stores date-only
 * values; every reader converts here so none passes bare dates through.
 */
function scheduleHistoricalCycles(
  schedule: ScenarioBillingSchedule,
): Array<{ start: ISO8601String; end: ISO8601String }> {
  return (schedule.history ?? []).map((cycle) => ({
    start: toUtcMidnight(cycle.start_date),
    end: toUtcMidnight(cycle.end_date),
  }));
}

export interface GenerateLineServicePeriodsInput {
  line: ScenarioLine;
  horizon: SimulationHorizon;
  invoiceSchedule: ScenarioBillingSchedule;
  /** Anchor for contract-cadence lines; null anchors at the horizon start. */
  contractStartDate: ISO8601String | null;
  scenarioId: string;
}

/** One stream's hypothetical service periods for a line. */
export interface LineStreamServicePeriods {
  stream: RecurringChargeStream;
  records: IRecurringServicePeriodRecord[];
}

/**
 * Generates a line's hypothetical service periods in memory via the shared
 * pure cadence layer (the same generalization recurringAuthoringPreview.ts
 * applies with hardcoded dates), once per recurring stream of the line (the
 * streams come from contractLineRecurringStreams, the same function the
 * production materializers use). No rows are read or written.
 */
export function generateLineServicePeriods(
  input: GenerateLineServicePeriodsInput,
  invoicePeriods = buildInvoicePeriods(input.horizon, input.invoiceSchedule),
): LineStreamServicePeriods[] {
  const {
    line,
    horizon,
    invoiceSchedule,
    contractStartDate,
    scenarioId,
  } =
    input;

  const lineCycle = normalizeBillingCycle(line.billing_frequency);
  const cadenceOwner = resolveCadenceOwner(line.cadence_owner);
  // A client-owned stream follows the CLIENT's cycle, or its billing profile's
  // (as the production regeneration does), not the line's frequency.
  const lineSchedule = line.billing_schedule ?? invoiceSchedule;
  const streamCycle =
    cadenceOwner === 'client' ? normalizeClientBillingCycle(lineSchedule.billing_cycle) : lineCycle;
  const asOf = toUtcMidnight(horizon.start_date);
  const anchorDate = toUtcMidnight(contractStartDate ?? horizon.start_date);

  // Cover the whole invoice timeline plus one extra line-cadence period so
  // boundary periods (arrears due at the horizon edge) are always generated.
  const finalInvoiceEnd = invoicePeriods.at(-1)?.endDateExclusive ?? toISODate(toPlainDate(horizon.start_date));
  const invoiceHorizonDays = toPlainDate(horizon.start_date).until(
    toPlainDate(finalInvoiceEnd),
    { largestUnit: 'days' },
  ).days;
  const extraPeriodDays = streamCycle === 'weekly' ? 7
    : streamCycle === 'bi-weekly' ? 14
    : monthsPerCycle(streamCycle) * 31;
  const targetHorizonDays = invoiceHorizonDays + extraPeriodDays + 60;

  return contractLineRecurringStreams(line, line.prepaid_block).map(
    ({ stream, family, duePosition }) => {
      const sourceObligation: IPersistedRecurringObligationRef = {
        tenant: 'contract-simulator',
        obligationId: line.key,
        chargeFamily: family,
      };
      const common = {
        asOf,
        materializedAt: asOf,
        billingCycle: lineCycle,
        sourceObligation,
        duePosition,
        sourceRuleVersion: SIMULATOR_SOURCE_RULE_VERSION,
        sourceRunKey: `simulation-${scenarioId}`,
        targetHorizonDays,
        replenishmentThresholdDays: 30,
      } as const;

      return {
        stream,
        records:
          cadenceOwner === 'contract'
            ? materializeContractCadenceServicePeriods({ ...common, anchorDate }).records
            : materializeClientCadenceServicePeriods({
                ...common,
                billingCycle: streamCycle,
                anchorSettings: {
                  dayOfMonth: lineSchedule.anchor.day_of_month,
                  monthOfYear: lineSchedule.anchor.month_of_year,
                  dayOfWeek: lineSchedule.anchor.day_of_week,
                  referenceDate: lineSchedule.anchor.reference_date,
                },
                historicalCycles: scheduleHistoricalCycles(lineSchedule),
              }).records,
      };
    },
  );
}

export interface ServicePeriodAssignment {
  periodIndex: number;
  record: IRecurringServicePeriodRecord;
}

/**
 * Assigns each service period to the invoice period whose window contains its
 * due boundary: the service period start for advance, the exclusive service
 * period end boundary for arrears (mirroring the engine's due-selection rule
 * that arrears periods bill in the window opening at their close). Periods
 * whose boundary falls outside the horizon are dropped.
 */
export function assignServicePeriodsToInvoicePeriods(
  records: IRecurringServicePeriodRecord[],
  invoicePeriods: SimulatedInvoicePeriodWindow[],
): ServicePeriodAssignment[] {
  const assignments: ServicePeriodAssignment[] = [];

  // Invoice windows are contiguous and non-overlapping, so index them once by
  // start date and binary-search each boundary: O((n + m) log n) rather than a
  // scan of every window per service period.
  const windows = invoicePeriods
    .map((candidate) => ({
      index: candidate.index,
      start: toISODate(toPlainDate(candidate.startDate)),
      end: toISODate(toPlainDate(candidate.endDateExclusive)),
    }))
    .sort((left, right) => (left.start < right.start ? -1 : left.start > right.start ? 1 : 0));

  for (const record of records) {
    const boundary = toISODate(
      record.duePosition === 'advance'
        ? toPlainDate(record.servicePeriod.start)
        : toPlainDate(record.servicePeriod.end),
    );

    // Last window starting on or before the boundary.
    let low = 0;
    let high = windows.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (windows[mid].start <= boundary) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (found >= 0 && boundary < windows[found].end) {
      assignments.push({ periodIndex: windows[found].index, record });
    }
  }

  return assignments;
}

/**
 * The line's coverage as billing sees it: the line's own dates narrow the
 * contract's, and the contract start stays the period anchor. Client-safe, so
 * the rate editor and the projection price the same service dates.
 */
export function resolveLineActivityWindow(
  contractStartDate: ISO8601String | null,
  contractEndDate: ISO8601String | null,
  line: { start_date?: unknown; end_date?: unknown },
) {
  const billingWindow = resolveContractLineBillingWindow(
    { start_date: contractStartDate, end_date: contractEndDate },
    line,
  );
  const activityWindow: IRecurringActivityWindow = {
    start: billingWindow.coverageStart ?? undefined,
    end: billingWindow.coverageEndExclusive ?? undefined,
    semantics: RECURRING_RANGE_SEMANTICS,
  };
  return { billingWindow, activityWindow };
}

/** Resolve invoice assignments and covered service dates for calculation and rate display. */
export function assignLineServiceTimings(input: GenerateLineServicePeriodsInput & {
  contractEndDate: ISO8601String | null;
  invoicePeriods: SimulatedInvoicePeriodWindow[];
  /**
   * Coverage after the line's own dates narrow the contract's (`resolveLineActivityWindow`). Omitted
   * only by callers with no line dates to narrow by.
   */
  activityWindow?: IRecurringActivityWindow;
}) {
  const activityWindow: IRecurringActivityWindow = input.activityWindow ?? {
    start: input.contractStartDate ? toISODate(toPlainDate(input.contractStartDate)) : undefined,
    // Contract end dates are inclusive.
    end: input.contractEndDate
      ? toISODate(toPlainDate(input.contractEndDate).add({ days: 1 }))
      : undefined,
    semantics: RECURRING_RANGE_SEMANTICS,
  };
  return generateLineServicePeriods(input, input.invoicePeriods).map(({ stream, records }) => ({
    stream,
    assignments: assignServicePeriodsToInvoicePeriods(records, input.invoicePeriods).map(
      ({ periodIndex, record }) => ({ periodIndex, timing: buildChargeTiming(record, activityWindow) }),
    ),
  }));
}

/**
 * Builds the ChargeComputeTiming for one hypothetical service period,
 * mirroring how the engine derives ResolvedRecurringChargeTiming from a
 * settled service period (billingEngine.buildRecurringChargeTimingSelection /
 * buildRecurringTimingSelectionsFromPersistedRecords): the covered period
 * (service period ∩ contract activity window) supplies both the half-open
 * exclusive range and the inclusive start/end (end = day before the exclusive
 * boundary); coverageRatio is coveredDays / totalDays.
 */
function buildChargeTiming(
  record: IRecurringServicePeriodRecord,
  activityWindow: IRecurringActivityWindow,
): ResolvedBillingTiming | null {
  const servicePeriod: IRecurringServicePeriod = {
    kind: "service_period",
    cadenceOwner: record.cadenceOwner,
    duePosition: record.duePosition,
    sourceObligation: record.sourceObligation,
    start: record.servicePeriod.start,
    end: record.servicePeriod.end,
    semantics: RECURRING_RANGE_SEMANTICS,
  };

  const covered = intersectActivityWindow(servicePeriod, activityWindow);
  if (!covered) {
    return null;
  }

  const coverage = calculateServicePeriodCoverage(servicePeriod, covered);
  if (coverage.coveredDays <= 0) {
    return null;
  }

  return {
    duePosition: record.duePosition,
    servicePeriodStart: toISODate(toPlainDate(coverage.coveredPeriod.start)),
    servicePeriodEnd: toISODate(
      toPlainDate(coverage.coveredPeriod.end).subtract({ days: 1 }),
    ),
    servicePeriodStartExclusive: toISODate(
      toPlainDate(coverage.coveredPeriod.start),
    ),
    servicePeriodEndExclusive: toISODate(
      toPlainDate(coverage.coveredPeriod.end),
    ),
    coverageRatio: coverage.coverageRatio,
  };
}
