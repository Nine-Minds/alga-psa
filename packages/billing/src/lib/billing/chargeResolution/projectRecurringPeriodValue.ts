import type { BillingCycleType, IClientContractLine, IRecurringServicePeriodRecord, ISO8601String } from '@alga-psa/types';
import type { ClientCadenceLineValue, RecurringPeriodValue } from '@alga-psa/shared/billingClients/clientCadencePeriodValue';
import { getBillingPeriodForDate, type NormalizedBillingCycleAnchorSettings } from '@alga-psa/shared/billingClients/billingCycleAnchors';
import { effectiveBillingCadence, SUPPORTED_CONTRACT_CADENCE_FREQUENCIES } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import type { CadenceAdvanceRule } from '@alga-psa/shared/billingClients/cadenceBoundaryAdvance';
import { contractLineRecurringStreams, streamForChargeFamily, type RecurringChargeStream } from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { resolveCadenceOwner } from '@alga-psa/shared/billingClients/recurringTiming';
import { toISODate, toPlainDate } from '@alga-psa/core';
import { normalizeToMonthlyCents } from '@alga-psa/shared/billingClients/recurringMemberRate';
import { calculateNormalizedContractCharge } from '../domain/calculateContractCharge';
import { dateOnlyToUtcMidnightIso } from '../../prepaidBlockDates';
import type { ChargeComputeTaxContext, ChargeComputeTiming } from '../compute';
import type { CadencePrepaidBlockSupply, ChargeFamily, ResolvedLineCharge } from './types';

/** Families whose amount can be projected without assuming usage or time worked. */
export const PERIOD_VALUE_FAMILIES: ReadonlySet<ChargeFamily> = new Set([
  'fixed', 'cadencePrepaidBlock', 'product', 'license',
]);

export const PERIOD_VALUE_TAX_CONTEXT: ChargeComputeTaxContext = {
  getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => null,
  isTaxExemptForProfile: () => true,
  calculateTax: () => ({ taxAmount: 0, taxRate: 0 }),
};

function isUnavailablePrice(error: unknown): boolean {
  // These are configuration refusals from the live loaders and charge compute.
  // Infrastructure and unexpected errors must still fail the review request.
  return error instanceof Error && (
    /^Missing pricing for (product|license) /.test(error.message)
    || /^(Fixed fee line |Scheduled revision for unit-priced service ).* has no .* unit price/.test(error.message)
    || /^Scheduled revision .* for (product|license) .* has no valid unit rate override/.test(error.message)
    || /^Prepaid block line .* has no sold-as service configured/.test(error.message)
    || /^Contract (currency is missing|for prepaid block line .* has no currency)/.test(error.message)
  );
}

/** Price one supplied period, with its original coverage ratio, before tax and document adjustments. */
export async function resolveRecurringPeriodCents(
  resolveCharges: () => Promise<ResolvedLineCharge[]>,
): Promise<{ periodCents: number | null; hasRecurringCharge: boolean }> {
  try {
    const charges = (await resolveCharges()).filter(({ family }) => PERIOD_VALUE_FAMILIES.has(family));
    let total = 0;
    let hasRecurringCharge = false;
    for (const { obligation, taxContext } of charges) {
      const calculated = calculateNormalizedContractCharge(obligation.facts, 'live', taxContext);
      if (calculated.kind === 'fixed' && calculated.blockers?.length) {
        return { periodCents: null, hasRecurringCharge: true };
      }
      // Fixed-fee compute can intentionally emit no invoice rows for a zero
      // fee. The same family also probes lines without a fixed fee, so an
      // empty result on those lines does not establish a recurring value.
      const facts = obligation.facts;
      hasRecurringCharge ||= calculated.chargeExplanations.length > 0
        || (facts.kind === 'fixed' && facts.contractLine.type === 'Fixed' && !facts.hasProductMembers);
      for (const { charge } of calculated.chargeExplanations) total += charge.total;
    }
    return { periodCents: hasRecurringCharge && Number.isFinite(total) ? total : null, hasRecurringCharge };
  } catch (error) {
    if (!isUnavailablePrice(error)) throw error;
    return { periodCents: null, hasRecurringCharge: true };
  }
}

export function projectRecurringPeriodValue(
  frequency: BillingCycleType | null,
  periodCents: number | null,
): RecurringPeriodValue {
  return {
    frequency,
    periodCents,
    monthlyCents: frequency !== null && periodCents !== null
      ? normalizeToMonthlyCents(periodCents, frequency)
      : null,
  };
}

type Schedule = { billingCycle: BillingCycleType; anchor: NormalizedBillingCycleAnchorSettings };
type ProjectionTiming = ChargeComputeTiming & { servicePeriodRecordId: string | null };
type StreamTimings = Partial<Record<RecurringChargeStream, ProjectionTiming>>;
type Period = { start: ISO8601String; end: ISO8601String };

type LineProjectionInput = {
  line: IClientContractLine & {
    contract_id: string;
    coverage_start_date?: ISO8601String;
    coverage_end_date?: ISO8601String;
  };
  historicalCoverage?: Period;
  asOf: ISO8601String;
  current: Schedule;
  proposed: Schedule;
  cadenceBlock: CadencePrepaidBlockSupply | null;
  contractPeriod: (frequency: BillingCycleType, asOf: ISO8601String) => Period | null;
  transitionRecords: IRecurringServicePeriodRecord[];
  transitionTiming: (record: IRecurringServicePeriodRecord) => ProjectionTiming;
  resolveCharges: (period: Period, timings: StreamTimings, block: CadencePrepaidBlockSupply | null) => Promise<ResolvedLineCharge[]>;
};

export async function projectLinePeriodValues(input: LineProjectionInput): Promise<ClientCadenceLineValue | null> {
  const { line, asOf, current, proposed, cadenceBlock, resolveCharges } = input;
  const cadenceOwner = resolveCadenceOwner(line.cadence_owner);
  const affected = cadenceOwner === 'client'
    && (current.billingCycle !== proposed.billingCycle || JSON.stringify(current.anchor) !== JSON.stringify(proposed.anchor));
  const streams = contractLineRecurringStreams(
    { contract_line_type: line.contract_line_type, billing_timing: line.billing_timing },
    cadenceBlock ? { issue_mode: 'cadence' } : null,
  );
  const coverageStart = input.historicalCoverage?.start ?? line.coverage_start_date ?? line.start_date;
  const coverageEnd = input.historicalCoverage?.end ?? line.coverage_end_date;
  // Either may be a bare date, which the shared date functions read as
  // server-local midnight and reject on a non-UTC host.
  const sampleDate = dateOnlyToUtcMidnightIso(coverageStart > asOf.slice(0, 10) ? coverageStart : asOf);

  const blockFor = (schedule: Schedule, frequency: BillingCycleType | null): CadencePrepaidBlockSupply | null => {
    if (!cadenceBlock || !frequency) return cadenceBlock;
    const cadence: CadenceAdvanceRule = cadenceBlock.cadence.owner === 'contract'
      ? { ...cadenceBlock.cadence, billingCycle: frequency }
      : { owner: 'client', ...schedule };
    return { ...cadenceBlock, cadence };
  };

  const priceFullPeriod = async (schedule: Schedule) => {
    const lineCadence = effectiveBillingCadence({ cadence_owner: cadenceOwner, billing_frequency: line.billing_frequency }, schedule.billingCycle);
    const frequency = cadenceOwner === 'client'
      ? schedule.billingCycle
      : SUPPORTED_CONTRACT_CADENCE_FREQUENCIES.find(value => value === lineCadence) ?? null;
    let period: Period | null = null;
    if (cadenceOwner === 'client') {
      const { periodStartDate, periodEndDate } = getBillingPeriodForDate(sampleDate, schedule.billingCycle, schedule.anchor);
      period = { start: periodStartDate, end: periodEndDate };
    } else if (frequency) {
      period = input.contractPeriod(frequency, sampleDate);
    }
    if (period) {
      // Bound rate selection to effective coverage while valuing a whole
      // period. Transition pricing below uses the actual coverage ratio.
      period = {
        start: period.start.slice(0, 10) < coverageStart ? coverageStart : period.start,
        end: coverageEnd && period.end.slice(0, 10) > coverageEnd ? coverageEnd : period.end,
      };
    }
    const resolved = period && period.start.slice(0, 10) < period.end.slice(0, 10) && line.currency_code
      ? await resolveRecurringPeriodCents(() => {
        const start = toISODate(toPlainDate(period.start));
        const end = toISODate(toPlainDate(period.end));
        const timings: StreamTimings = {};
        for (const { stream, duePosition } of streams) {
          timings[stream] = {
            servicePeriodRecordId: null,
            duePosition,
            servicePeriodStart: start,
            servicePeriodEnd: toISODate(toPlainDate(end).subtract({ days: 1 })),
            servicePeriodStartExclusive: start,
            servicePeriodEndExclusive: end,
            coverageRatio: 1,
          };
        }
        return resolveCharges(period, timings, blockFor(schedule, frequency));
      })
      : { periodCents: null, hasRecurringCharge: false };
    return { value: projectRecurringPeriodValue(frequency, resolved.periodCents), hasRecurringCharge: resolved.hasRecurringCharge };
  };

  const before = await priceFullPeriod(current);
  const after = affected ? await priceFullPeriod(proposed) : before;
  const expectsPeriodCharge = cadenceBlock !== null || expectsOwnPeriodCharge(line);
  if (cadenceOwner === 'client' && !expectsPeriodCharge && !before.hasRecurringCharge && !after.hasRecurringCharge) {
    return null;
  }

  // Price each distinct covered range with the same persisted timing adapter as
  // invoicing. These estimates never feed the full-period monthly comparison.
  const transitionGroups = new Map<string, { period: Period; timings: StreamTimings }>();
  for (const record of input.transitionRecords) {
    const stream = streamForChargeFamily(record.sourceObligation.chargeFamily);
    const timing = input.transitionTiming(record);
    const period = { start: timing.servicePeriodStartExclusive, end: timing.servicePeriodEndExclusive };
    const key = `${period.start}:${period.end}`;
    const group = transitionGroups.get(key) ?? { period, timings: {} };
    group.timings[stream] = timing;
    transitionGroups.set(key, group);
  }
  const transitions: ClientCadenceLineValue['transitions'] = [];
  for (const { period, timings } of transitionGroups.values()) {
    const { periodCents, hasRecurringCharge } = await resolveRecurringPeriodCents(
      () => resolveCharges(period, timings, blockFor(proposed, after.value.frequency)),
    );
    if (hasRecurringCharge || (timings.line && expectsOwnPeriodCharge(line)) || timings.prepaid_block) {
      transitions.push({ ...period, periodCents });
    }
  }

  const { value: currentValue } = before;
  const { value: proposedValue } = after;
  return {
    contractId: line.contract_id,
    contractName: line.contract_name ?? '',
    lineId: line.contract_line_id,
    lineName: line.contract_line_name ?? '',
    assignmentId: line.client_contract_id ?? null,
    cadenceOwner,
    affected,
    currencyCode: line.currency_code ?? null,
    current: currentValue,
    proposed: proposedValue,
    requiresAcknowledgement: affected && (
      currentValue.periodCents !== proposedValue.periodCents
      || currentValue.monthlyCents !== proposedValue.monthlyCents
      || (currentValue.frequency !== proposedValue.frequency && currentValue.periodCents === null)
    ),
    prepaidBlock: cadenceBlock && {
      blockMinutes: cadenceBlock.blockMinutes,
      rolloverPeriods: cadenceBlock.rolloverPeriods,
    },
    transitions,
  };
}

function expectsOwnPeriodCharge(line: IClientContractLine): boolean {
  return ['fixed', 'product', 'license'].includes(line.contract_line_type?.toLowerCase() ?? '');
}
