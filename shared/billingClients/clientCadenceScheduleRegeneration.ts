import { assignmentEndExclusive } from './assignmentEndBoundary';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import type {
  BillingCycleType,
  DuePosition,
  IRecurringServicePeriodRecord,
  ISO8601String,
  RecurringChargeFamily,
} from '@alga-psa/types';
import {
  ensureUtcMidnightIsoDate,
  getBillingPeriodForDate,
  withBillingCycle,
  type BillingSchedule,
  type NormalizedBillingCycleAnchorSettings,
} from './billingCycleAnchors';
import type { HistoricalBillingCycleBoundary } from './clientCadenceServicePeriods';
import { materializeClientCadenceServicePeriods } from './materializeClientCadenceServicePeriods';
import { clipRecurringCandidatesToObligationBounds } from './clipRecurringCandidatesToObligationBounds';
import { isRecurringLineExpectedInClientCadenceWindow } from './recurringTiming';
import { whereLiveClientCadenceRecurringLine } from './liveClientCadenceRecurringLine';
import { getClientBillingCycleAnchor } from './billingSchedule';
import {
  loadBilledClientCadenceRecurringPeriods,
  type BilledClientCadenceRecurringPeriodRow,
} from './billedClientCadenceRecurringPeriods';
import {
  ENDED_CONTRACT_PERIOD_HELD,
  ENDED_CONTRACT_PERIOD_LEFT_UNBILLED,
  NOT_AN_ENDED_CONTRACT_HOLD_SQL,
} from './endedContractHoldReasons';
import { holdPastEndedContractRecords } from './endedContractHold';
import { isBillingPeriodOf, loadLineCycleOverrides } from './billingProfileCadence';
import { lockTenantBilling } from './billingMutationLock';
import { getClientCadenceRateImpact } from './clientCadenceLineFrequency';
import {
  backfillRecurringServicePeriods,
  type IRecurringServicePeriodBackfillPlan,
} from './backfillRecurringServicePeriods';
import { contractLineRecurringStreams, streamForChargeFamily } from './contractLineTimingRule';
import type { ClientCadenceLineValue } from './clientCadencePeriodValue';

type ClientCadenceRecurringObligationRow = {
  client_contract_line_id: string;
  contract_id: string;
  client_contract_id: string;
  start_date: unknown;
  end_date: unknown;
  /** Authored line bounds, intersected with the assignment in the planner. */
  line_start_date?: unknown;
  line_end_date?: unknown;
  contract_line_type: string | null;
  billing_timing: string | null;
  /** contract_line_prepaid_blocks.issue_mode (null when the line has no block config). */
  prepaid_block_issue_mode?: string | null;
};

const recurringServicePeriodRecordIdFactory = () => uuidv4();

// LEVERAGE: pattern recurring-period-row-mapping
type RecurringServicePeriodDbRow = {
  record_id: string;
  tenant: string;
  schedule_key: string;
  period_key: string;
  revision: number | string;
  obligation_id: string;
  charge_family: RecurringChargeFamily;
  cadence_owner: 'client' | 'contract';
  due_position: DuePosition;
  lifecycle_state: IRecurringServicePeriodRecord['lifecycleState'];
  service_period_start: unknown;
  service_period_end: unknown;
  invoice_window_start: unknown;
  invoice_window_end: unknown;
  activity_window_start: unknown;
  activity_window_end: unknown;
  timing_metadata: IRecurringServicePeriodRecord['timingMetadata'] | null;
  provenance_kind: IRecurringServicePeriodRecord['provenance']['kind'];
  source_rule_version: string;
  reason_code: IRecurringServicePeriodRecord['provenance']['reasonCode'] | null;
  source_run_key: string | null;
  supersedes_record_id: string | null;
  invoice_id: string | null;
  invoice_charge_id: string | null;
  invoice_charge_detail_id: string | null;
  invoice_linked_at: unknown;
  created_at: unknown;
  updated_at: unknown;
};

function isDateObject(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]';
}

function normalizeDateOnlyValue(value: unknown): ISO8601String | null {
  if (value == null) {
    return null;
  }

  const toUtcMidnightDateOnly = (date: Date): ISO8601String =>
    `${date.toISOString().slice(0, 10)}T00:00:00Z` as ISO8601String;

  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return `${value}T00:00:00Z` as ISO8601String;
    }
    try {
      return ensureUtcMidnightIsoDate(value);
    } catch (_error) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) {
        return toUtcMidnightDateOnly(parsed);
      }
      throw _error;
    }
  }

  if (isDateObject(value)) {
    return toUtcMidnightDateOnly(value);
  }

  const parsed = new Date(String(value));
  if (!Number.isNaN(parsed.getTime())) {
    return toUtcMidnightDateOnly(parsed);
  }
  return ensureUtcMidnightIsoDate(String(value));
}

function normalizeTimestampValue(value: unknown): string | null {
  if (value == null) {
    return null;
  }

  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }

  if (isDateObject(value)) {
    return value.toISOString();
  }

  try {
    return new Date(value as string | number).toISOString();
  } catch (_error) {
    return null;
  }
}

function compareIsoDateOnly(left: ISO8601String, right: ISO8601String) {
  return left.slice(0, 10).localeCompare(right.slice(0, 10));
}

function maxIsoDateOnly(left: ISO8601String, right: ISO8601String) {
  return compareIsoDateOnly(left, right) >= 0 ? left : right;
}

/**
 * First eligible client-cadence obligation start. A line inherits its
 * assignment's start (lines have no effective date of their own) but cannot
 * reopen service already consumed by its CONTRACT: `billedBoundaryEnd` must be
 * the boundary of the contract the line belongs to
 * (ClientCadenceLineRules.billedBoundaryFor).
 *  - A line added to an already-billed contract starts at that contract's
 *    billed / draft-linked boundary, not at the assignment start (otherwise it
 *    would bill every period back to a years-old assignment).
 *  - A line on a NEW contract starting mid-cycle is not limited by another
 *    contract's invoices, so it keeps its first partial period.
 * Keep discovery, initial materialization and operator repairs on this rule.
 */
export function resolveClientCadenceObligationStart(input: {
  assignmentStart: unknown;
  billedBoundaryEnd: ISO8601String | null;
  fallbackStart: ISO8601String;
}): ISO8601String {
  const assignmentStart = normalizeDateOnlyValue(input.assignmentStart)
    ?? ensureUtcMidnightIsoDate(input.fallbackStart);
  return input.billedBoundaryEnd
    ? maxIsoDateOnly(assignmentStart, input.billedBoundaryEnd)
    : assignmentStart;
}

/**
 * The single "does this client-cadence line owe a service period in this
 * invoice window?" rule: the window expectation evaluated from the line's
 * contract-scoped obligation start (resolveClientCadenceObligationStart), not
 * the raw assignment start. Gap discovery and the generation guard both call
 * this so listing, discovery and generation can never disagree.
 */
export function isClientCadenceLineExpectedInWindow(input: {
  duePosition: DuePosition;
  assignmentStart: unknown;
  assignmentEnd?: unknown;
  /** Boundary of the line (ClientCadenceLineRules.billedBoundaryFor). */
  billedBoundaryEnd: ISO8601String | null;
  fallbackStart: ISO8601String;
  windowStart: string;
  windowEnd: string;
}): boolean {
  const obligationStart = resolveClientCadenceObligationStart({
    assignmentStart: input.assignmentStart,
    billedBoundaryEnd: input.billedBoundaryEnd,
    fallbackStart: input.fallbackStart,
  });
  return isRecurringLineExpectedInClientCadenceWindow({
    duePosition: input.duePosition,
    assignmentStart: obligationStart,
    assignmentEnd: normalizeDateOnlyValue(input.assignmentEnd) ?? null,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
  });
}

function mapRecurringServicePeriodRow(row: RecurringServicePeriodDbRow): IRecurringServicePeriodRecord {
  return {
    kind: 'persisted_service_period_record',
    recordId: row.record_id,
    scheduleKey: row.schedule_key,
    periodKey: row.period_key,
    revision: Number(row.revision),
    sourceObligation: {
      tenant: row.tenant,
      obligationId: row.obligation_id,
      chargeFamily: row.charge_family,
    },
    cadenceOwner: row.cadence_owner,
    duePosition: row.due_position,
    lifecycleState: row.lifecycle_state,
    servicePeriod: {
      start: normalizeDateOnlyValue(row.service_period_start)!,
      end: normalizeDateOnlyValue(row.service_period_end)!,
      semantics: 'half_open',
    },
    invoiceWindow: {
      start: normalizeDateOnlyValue(row.invoice_window_start)!,
      end: normalizeDateOnlyValue(row.invoice_window_end)!,
      semantics: 'half_open',
    },
    activityWindow:
      row.activity_window_start && row.activity_window_end
        ? {
            start: normalizeDateOnlyValue(row.activity_window_start)!,
            end: normalizeDateOnlyValue(row.activity_window_end)!,
            semantics: 'half_open',
          }
        : null,
    timingMetadata: row.timing_metadata ?? undefined,
    provenance: {
      kind: row.provenance_kind,
      sourceRuleVersion: row.source_rule_version,
      reasonCode: row.reason_code ?? null,
      sourceRunKey: row.source_run_key ?? null,
      supersedesRecordId: row.supersedes_record_id ?? null,
    } as IRecurringServicePeriodRecord['provenance'],
    invoiceLinkage:
      row.invoice_id && row.invoice_charge_id && row.invoice_charge_detail_id && row.invoice_linked_at
        ? {
            invoiceId: row.invoice_id,
            invoiceChargeId: row.invoice_charge_id,
            invoiceChargeDetailId: row.invoice_charge_detail_id,
            linkedAt: normalizeTimestampValue(row.invoice_linked_at)!,
          }
        : null,
    createdAt: normalizeTimestampValue(row.created_at)!,
    updatedAt: normalizeTimestampValue(row.updated_at)!,
  };
}

function serializeRecurringServicePeriodRecord(record: IRecurringServicePeriodRecord) {
  return {
    record_id: record.recordId,
    tenant: record.sourceObligation.tenant,
    schedule_key: record.scheduleKey,
    period_key: record.periodKey,
    revision: record.revision,
    obligation_id: record.sourceObligation.obligationId,
    charge_family: record.sourceObligation.chargeFamily,
    cadence_owner: record.cadenceOwner,
    due_position: record.duePosition,
    lifecycle_state: record.lifecycleState,
    service_period_start: record.servicePeriod.start,
    service_period_end: record.servicePeriod.end,
    invoice_window_start: record.invoiceWindow.start,
    invoice_window_end: record.invoiceWindow.end,
    activity_window_start: record.activityWindow?.start ?? null,
    activity_window_end: record.activityWindow?.end ?? null,
    timing_metadata: record.timingMetadata ?? null,
    provenance_kind: record.provenance.kind,
    source_rule_version: record.provenance.sourceRuleVersion,
    reason_code: record.provenance.reasonCode ?? null,
    source_run_key: 'sourceRunKey' in record.provenance ? record.provenance.sourceRunKey ?? null : null,
    supersedes_record_id:
      'supersedesRecordId' in record.provenance ? record.provenance.supersedesRecordId ?? null : null,
    invoice_id: record.invoiceLinkage?.invoiceId ?? null,
    invoice_charge_id: record.invoiceLinkage?.invoiceChargeId ?? null,
    invoice_charge_detail_id: record.invoiceLinkage?.invoiceChargeDetailId ?? null,
    invoice_linked_at: record.invoiceLinkage?.linkedAt ?? null,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

export function buildScheduleSourceRuleVersion(
  billingCycle: BillingCycleType,
  anchor: NormalizedBillingCycleAnchorSettings,
) {
  return [
    'client_schedule',
    billingCycle,
    `dom:${anchor.dayOfMonth ?? 'none'}`,
    `moy:${anchor.monthOfYear ?? 'none'}`,
    `dow:${anchor.dayOfWeek ?? 'none'}`,
    `ref:${anchor.referenceDate ?? 'none'}`,
  ].join('|');
}

function latestBilledEndBy(
  billedRows: BilledClientCadenceRecurringPeriodRow[],
  keyOf: (row: BilledClientCadenceRecurringPeriodRow) => string,
): Map<string, ISO8601String> {
  const boundaries = new Map<string, ISO8601String>();
  for (const row of billedRows) {
    const end = normalizeDateOnlyValue(row.service_period_end);
    if (!end) {
      continue;
    }
    const current = boundaries.get(keyOf(row));
    if (!current || compareIsoDateOnly(end, current) > 0) {
      boundaries.set(keyOf(row), end);
    }
  }
  return boundaries;
}

export interface ClientCadenceLineRules {
  /** The client's latest billed end, over every contract. Reporting only. */
  clientBilledBoundaryEnd: ISO8601String | null;
  /** The schedule the line bills on: the client's, on its billing profile's cycle. */
  scheduleFor(contractLineId: string): BillingSchedule;
  /** End of the service already billed (or on a draft invoice) that limits the line. */
  billedBoundaryFor(line: { contractLineId: string; contractId: string }): ISO8601String | null;
  /** False when the invoice window belongs to another profile's cycle. */
  billsInWindow(contractLineId: string, windowStart: string, windowEnd: string): boolean;
}

/**
 * What each client-cadence line of a client bills on. Regeneration, gap
 * discovery, the generation guard and operator repair all read it here.
 *
 * The "already billed" boundary is scoped to the CONTRACT/ASSIGNMENT:
 *  - invoice history on ANY line of a contract limits a line newly added to
 *    that contract (it starts after the contract's ledger, F029/T019/T020 of
 *    the contract-quantity-and-usage-semantics plan);
 *  - history on a DIFFERENT contract of the same client does not: a new
 *    contract starting mid-cycle keeps its first partial period even when
 *    another contract is already billed (e.g. in advance) through the cycle.
 *
 * When a billing profile sets its own cycle, one contract can hold a quarterly
 * line next to a monthly one, and a quarter billed in advance must not hide the
 * monthly line's next two months. The boundary is then the latest billed end of
 * the contract's lines on the SAME cycle.
 */
export async function loadClientCadenceLineRules(
  trx: Knex | Knex.Transaction,
  params: {
    tenant: string;
    clientId: string;
    /** Defaults to the client's stored schedule. */
    clientSchedule?: BillingSchedule;
    /** This client's already loaded overrides (loadLineCycleOverridesByClient). */
    cycleOverrides?: ReadonlyMap<string, BillingCycleType>;
  },
): Promise<ClientCadenceLineRules> {
  const overrides = params.cycleOverrides ?? await loadLineCycleOverrides(trx, params.tenant, {
    clientIds: [params.clientId],
    clientBillingCycle: params.clientSchedule?.billingCycle,
  });
  const billedRows = await loadBilledClientCadenceRecurringPeriods(trx, params);
  const byContract = latestBilledEndBy(billedRows, (row) => row.contract_id);
  const clientBilledBoundaryEnd = [...byContract.values()]
    .reduce<ISO8601String | null>((latest, end) => (latest ? maxIsoDateOnly(latest, end) : end), null);
  const clientSchedule = params.clientSchedule
    ?? (overrides.size > 0 ? await getClientBillingCycleAnchor(trx, params.tenant, params.clientId) : null);

  if (overrides.size === 0) {
    return {
      clientBilledBoundaryEnd,
      scheduleFor: () => {
        if (!clientSchedule) throw new Error('The client schedule was not loaded.');
        return clientSchedule;
      },
      billedBoundaryFor: (line) => byContract.get(line.contractId) ?? null,
      billsInWindow: () => true,
    };
  }

  const scheduleFor = (contractLineId: string) => withBillingCycle(clientSchedule!, overrides.get(contractLineId));
  const cycleKey = (contractId: string, contractLineId: string) =>
    `${contractId}|${scheduleFor(contractLineId).billingCycle}`;
  const byLine = latestBilledEndBy(billedRows, (row) => row.contract_line_id);
  const byCycle = latestBilledEndBy(billedRows, (row) => cycleKey(row.contract_id, row.contract_line_id));
  const firstPeriodByLine = await loadFirstLivePeriodStarts(trx, params);
  const today = `${new Date().toISOString().slice(0, 10)}T00:00:00Z` as ISO8601String;

  return {
    clientBilledBoundaryEnd,
    scheduleFor,
    billedBoundaryFor: ({ contractId, contractLineId }) => {
      const own = byLine.get(contractLineId);
      const sameCycle = byCycle.get(cycleKey(contractId, contractLineId));
      if (own && sameCycle) return maxIsoDateOnly(own, sameCycle);
      if (own || sameCycle) return own ?? sameCycle!;
      const contractBoundary = byContract.get(contractId);
      if (!contractBoundary) return null;
      // Only lines on another cycle were billed so far. Keep the periods the
      // line already has; a line with none starts in its own current period
      // instead of reaching back over the contract's history.
      const firstPeriodStart = firstPeriodByLine.get(contractLineId);
      if (firstPeriodStart) return firstPeriodStart;
      const { billingCycle, anchor } = scheduleFor(contractLineId);
      const { periodStartDate } = getBillingPeriodForDate(today, billingCycle, anchor);
      return compareIsoDateOnly(periodStartDate, contractBoundary) < 0 ? periodStartDate : contractBoundary;
    },
    billsInWindow: (contractLineId, windowStart, windowEnd) =>
      isBillingPeriodOf(scheduleFor(contractLineId), windowStart, windowEnd),
  };
}

/** The earliest live client-cadence period of each of the client's lines. */
async function loadFirstLivePeriodStarts(
  trx: Knex | Knex.Transaction,
  params: { tenant: string; clientId: string },
): Promise<Map<string, ISO8601String>> {
  const db = tenantDb(trx, params.tenant);
  const query = db.table('recurring_service_periods as rsp');
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  const rows = await query
    .where('rsp.cadence_owner', 'client')
    .where('ct.owner_client_id', params.clientId)
    .whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
    .groupBy('rsp.obligation_id')
    .select('rsp.obligation_id')
    .min({ first_start: 'rsp.service_period_start' }) as Array<{ obligation_id: string; first_start: unknown }>;
  return new Map(rows.map((row) => [row.obligation_id, normalizeDateOnlyValue(row.first_start)!]));
}

/**
 * A line whose cycle changed can be billed through a day inside its new
 * period. The first new period then starts at that day, so the generator treats
 * it as a boundary; service that is already billed is never reopened.
 */
export function billedHistoryBefore(
  regenerationStart: ISO8601String,
  billedBoundaryEnd: ISO8601String | null,
): HistoricalBillingCycleBoundary[] | undefined {
  if (!billedBoundaryEnd || compareIsoDateOnly(regenerationStart, billedBoundaryEnd) !== 0) return undefined;
  const dayBefore = new Date(ensureUtcMidnightIsoDate(billedBoundaryEnd));
  dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
  return [{ start: dayBefore.toISOString() as ISO8601String, end: billedBoundaryEnd }];
}

async function loadClientCadenceRecurringObligations(
  trx: Knex.Transaction,
  params: { tenant: string; clientId: string },
): Promise<ClientCadenceRecurringObligationRow[]> {
  const db = tenantDb(trx, params.tenant);
  const query = db.table('client_contracts as cc');
  // template_contract_id is provenance only; regeneration must read the
  // client-owned contract that owns the live cloned lines.
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');
  db.tenantJoin(query, 'contract_line_prepaid_blocks as pb', 'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  return whereLiveClientCadenceRecurringLine(query.andWhere('cc.client_id', params.clientId))
    .select(
      'cl.contract_line_id as client_contract_line_id',
      'cl.contract_id as contract_id',
      'cc.client_contract_id',
      'cc.start_date',
      'cc.end_date',
      'cl.start_date as line_start_date',
      'cl.end_date as line_end_date',
      'cl.contract_line_type',
      'cl.billing_timing',
      'pb.issue_mode as prepaid_block_issue_mode',
    );
}

async function loadExistingRecurringServicePeriodRecords(
  trx: Knex.Transaction,
  params: { tenant: string; obligationId: string },
): Promise<IRecurringServicePeriodRecord[]> {
  const rows = await tenantDb(trx, params.tenant).table('recurring_service_periods')
    .where({
      obligation_id: params.obligationId,
      cadence_owner: 'client',
    })
    .orderBy('service_period_start', 'asc')
    .orderBy('revision', 'asc')
    .select(
      'record_id',
      'tenant',
      'schedule_key',
      'period_key',
      'revision',
      'obligation_id',
      'charge_family',
      'cadence_owner',
      'due_position',
      'lifecycle_state',
      'service_period_start',
      'service_period_end',
      'invoice_window_start',
      'invoice_window_end',
      'activity_window_start',
      'activity_window_end',
      'timing_metadata',
      'provenance_kind',
      'source_rule_version',
      'reason_code',
      'source_run_key',
      'supersedes_record_id',
      'invoice_id',
      'invoice_charge_id',
      'invoice_charge_detail_id',
      'invoice_linked_at',
      'created_at',
      'updated_at',
    ) as RecurringServicePeriodDbRow[];

  return rows.map(mapRecurringServicePeriodRow);
}

async function persistRecurringServicePeriodRegeneration(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    recordsToSupersede: IRecurringServicePeriodRecord[];
    recordsToInsert: IRecurringServicePeriodRecord[];
  },
) {
  if (params.recordsToSupersede.length === 0 && params.recordsToInsert.length === 0) return;
  await lockTenantBilling(trx, params.tenant);
  const db = tenantDb(trx, params.tenant);
  for (const record of params.recordsToSupersede) {
    await db.table('recurring_service_periods')
      .where({ record_id: record.recordId })
      .update({
        lifecycle_state: record.lifecycleState,
        updated_at: record.updatedAt,
      });
  }

  if (params.recordsToInsert.length > 0) {
    await db.table('recurring_service_periods').insert(
      params.recordsToInsert.map(serializeRecurringServicePeriodRecord),
    );
    await holdPastEndedContractRecords(trx, params.tenant, params.recordsToInsert);
  }
}

export type ClientCadenceServicePeriodReplenishmentParams = {
  tenant: string;
  clientId: string;
  billingCycle: BillingCycleType;
  anchor: NormalizedBillingCycleAnchorSettings;
};

type ClientCadenceScheduleChangeParams = ClientCadenceServicePeriodReplenishmentParams;

type ClientCadenceObligationRegenerationPlan = {
  obligationId: string;
  assignmentId: string;
  scheduleKey: string;
  regenerationStart: ISO8601String;
  plan: IRecurringServicePeriodBackfillPlan;
};

type ClientCadenceRegenerationComputation = {
  /** Client-wide, reporting only (preview). Per-line boundaries drive generation. */
  billedBoundaryEnd: ISO8601String | null;
  obligationPlans: ClientCadenceObligationRegenerationPlan[];
  /** The schedule each line was planned on. */
  scheduleFor: ClientCadenceLineRules['scheduleFor'];
};

/**
 * Computes the regeneration plan for every client-cadence obligation of a client
 * against a new cadence, without persisting anything. Both the persisting
 * regeneration and the dry-run preview share this so the numbers a user is shown
 * are exactly what will be written.
 */
async function computeClientCadenceRegeneration(
  trx: Knex.Transaction,
  params: ClientCadenceScheduleChangeParams & {
    /** Which cycle each line bills on, when that is what changes (default: as stored). */
    cycleOverrides?: ReadonlyMap<string, BillingCycleType>;
    /** Only these lines. */
    contractLineIds?: ReadonlySet<string>;
  },
): Promise<ClientCadenceRegenerationComputation> {
  const lineRules = await loadClientCadenceLineRules(trx, {
    tenant: params.tenant,
    clientId: params.clientId,
    clientSchedule: { billingCycle: params.billingCycle, anchor: params.anchor },
    cycleOverrides: params.cycleOverrides,
  });
  const obligations = (await loadClientCadenceRecurringObligations(trx, params))
    .filter((row) => !params.contractLineIds || params.contractLineIds.has(row.client_contract_line_id));
  const materializedAt = new Date().toISOString();
  const sourceRunKey = `client-schedule-change:${params.clientId}:${materializedAt}`;

  const obligationPlans: ClientCadenceObligationRegenerationPlan[] = [];

  for (const obligation of obligations) {
    // Scoped to the line's contract: another contract's invoices must not
    // suppress this line's periods; its own contract's ledger still limits it.
    const billedBoundaryEnd = lineRules.billedBoundaryFor({
      contractLineId: obligation.client_contract_line_id,
      contractId: obligation.contract_id,
    });
    const lineSchedule = lineRules.scheduleFor(obligation.client_contract_line_id);
    const sourceRuleVersion = buildScheduleSourceRuleVersion(lineSchedule.billingCycle, lineSchedule.anchor);
    const assignmentStart =
      normalizeDateOnlyValue(obligation.start_date) ?? ensureUtcMidnightIsoDate(materializedAt);
    const lineStart = normalizeDateOnlyValue(obligation.line_start_date);
    const obligationStart = lineStart && compareIsoDateOnly(lineStart, assignmentStart) > 0
      ? lineStart
      : assignmentStart;
    const regenerationStart = resolveClientCadenceObligationStart({
      assignmentStart: obligationStart,
      billedBoundaryEnd,
      fallbackStart: materializedAt,
    });
    const assignmentEnd = normalizeDateOnlyValue(
      assignmentEndExclusive(normalizeDateOnlyValue(obligation.end_date)),
    );
    const lineEnd = normalizeDateOnlyValue(obligation.line_end_date);
    const obligationEnd = assignmentEnd && lineEnd
      ? (compareIsoDateOnly(lineEnd, assignmentEnd) < 0 ? lineEnd : assignmentEnd)
      : (lineEnd ?? assignmentEnd);

    if (obligationEnd && compareIsoDateOnly(obligationEnd, regenerationStart) <= 0) {
      continue;
    }

    const allExistingRecords = await loadExistingRecurringServicePeriodRecords(trx, {
      tenant: params.tenant,
      obligationId: obligation.client_contract_line_id,
    });

    // One schedule per recurring stream of the line (the line's own charge and,
    // for a cadence-mode prepaid block, the advance block fee).
    for (const { stream, family: lineChargeFamily, duePosition } of contractLineRecurringStreams(
      obligation,
      { issue_mode: obligation.prepaid_block_issue_mode ?? null },
    )) {
      const existingRecords = allExistingRecords.filter(
        (record) => streamForChargeFamily(record.sourceObligation.chargeFamily) === stream,
      );

      const materialized = materializeClientCadenceServicePeriods({
        asOf: regenerationStart,
        materializedAt,
        billingCycle: lineSchedule.billingCycle,
        sourceObligation: {
          tenant: params.tenant,
          obligationId: obligation.client_contract_line_id,
          chargeFamily: lineChargeFamily,
        },
        duePosition,
        sourceRuleVersion,
        sourceRunKey,
        anchorSettings: lineSchedule.anchor,
        historicalCycles: billedHistoryBefore(regenerationStart, billedBoundaryEnd),
        recordIdFactory: recurringServicePeriodRecordIdFactory,
      });

      const candidateRecords = clipRecurringCandidatesToObligationBounds(
        materialized.records,
        obligationStart,
        obligationEnd,
      );

      const plan = backfillRecurringServicePeriods({
        candidateRecords,
        existingRecords,
        candidateCoverageEnd: materialized.generationRangeEnd,
        backfilledAt: materializedAt,
        sourceRuleVersion,
        sourceRunKey,
        legacyBilledThroughEnd: billedBoundaryEnd,
        regenerationReasonCode: 'billing_schedule_changed',
        recordIdFactory: recurringServicePeriodRecordIdFactory,
      });

      obligationPlans.push({
        obligationId: obligation.client_contract_line_id,
        assignmentId: obligation.client_contract_id,
        scheduleKey: materialized.scheduleKey,
        regenerationStart,
        plan,
      });
    }

    // A line that no longer has the block stream (a cadence block switched back to consumption,
    // or its config removed) must not keep unbilled block periods that could still come due.
    // Billed and protected (edited/locked) rows are preserved by the shared plan.
    const vanishedBlockRecords = allExistingRecords.filter(
      (record) => streamForChargeFamily(record.sourceObligation.chargeFamily) === 'prepaid_block',
    );
    const hasBlockStream = contractLineRecurringStreams(
      obligation,
      { issue_mode: obligation.prepaid_block_issue_mode ?? null },
    ).some((entry) => entry.stream === 'prepaid_block');
    if (!hasBlockStream && vanishedBlockRecords.length > 0) {
      const plan = backfillRecurringServicePeriods({
        candidateRecords: [],
        existingRecords: vanishedBlockRecords,
        backfilledAt: materializedAt,
        sourceRuleVersion,
        sourceRunKey,
        regenerationReasonCode: 'billing_schedule_changed',
        recordIdFactory: recurringServicePeriodRecordIdFactory,
      });
      obligationPlans.push({
        obligationId: obligation.client_contract_line_id,
        assignmentId: obligation.client_contract_id,
        scheduleKey: vanishedBlockRecords[0].scheduleKey,
        regenerationStart,
        plan,
      });
    }
  }

  return {
    billedBoundaryEnd: lineRules.clientBilledBoundaryEnd,
    obligationPlans,
    scheduleFor: lineRules.scheduleFor,
  };
}

export async function replenishClientCadenceServicePeriods(
  trx: Knex.Transaction,
  params: ClientCadenceServicePeriodReplenishmentParams,
): Promise<void> {
  const { obligationPlans } = await computeClientCadenceRegeneration(trx, params);

  for (const { plan } of obligationPlans) {
    await persistRecurringServicePeriodRegeneration(trx, {
      tenant: params.tenant,
      recordsToSupersede: plan.supersededRecords,
      recordsToInsert: [
        ...plan.backfilledRecords,
        ...plan.realignedRecords,
      ],
    });
  }
}

export async function regenerateClientCadenceServicePeriodsForScheduleChange(
  trx: Knex.Transaction,
  params: ClientCadenceScheduleChangeParams,
): Promise<void> {
  await replenishClientCadenceServicePeriods(trx, params);
}

export type ClientCadenceChangePreview = {
  billingCycle: BillingCycleType;
  unbilledPeriodsToRegenerate: number;
  linesAffected: number;
  regenerationStart: ISO8601String | null;
  billedPeriodsInRange: boolean;
  affectedScheduleKeys: string[];
  lineValues: ClientCadenceLineValue[];
  requiresAcknowledgement: boolean;
};

type AffectedPeriod = { start: ISO8601String; end: ISO8601String };

export type ClientCadenceValueProjectionInput = {
  tenant: string;
  clientId: string;
  /** Each line's schedule before and after: the client's, on its billing profile's cycle. */
  currentScheduleFor(contractLineId: string): BillingSchedule;
  proposedScheduleFor(contractLineId: string): BillingSchedule;
  /** Changed coverage keyed by obligation, then by client contract assignment. */
  affectedPeriods: ReadonlyMap<string, ReadonlyMap<string, readonly AffectedPeriod[]>>;
  transitionRecords: IRecurringServicePeriodRecord[];
};

/** Dry-run the existing regeneration plan and attach the billing caller's read-only projection. */
export async function previewClientCadenceScheduleChange(
  trx: Knex.Transaction,
  params: ClientCadenceScheduleChangeParams,
  projectValues: (input: ClientCadenceValueProjectionInput) => Promise<ClientCadenceLineValue[]>,
): Promise<ClientCadenceChangePreview> {
  const { billedBoundaryEnd, obligationPlans, scheduleFor } = await computeClientCadenceRegeneration(trx, params);

  let unbilledPeriodsToRegenerate = 0;
  const affectedPeriods = new Map<string, Map<string, AffectedPeriod[]>>();
  let regenerationStart: ISO8601String | null = null;
  const affectedScheduleKeys = new Set<string>();
  const transitionRecords: IRecurringServicePeriodRecord[] = [];

  for (const obligationPlan of obligationPlans) {
    const insertedRecords = [
      ...obligationPlan.plan.backfilledRecords,
      ...obligationPlan.plan.realignedRecords,
    ];
    const inserts = insertedRecords.length;
    const lineSchedule = scheduleFor(obligationPlan.obligationId);
    for (const record of insertedRecords) {
      const { start, end } = record.servicePeriod;
      if (!isBillingPeriodOf(lineSchedule, start, end)
        || record.activityWindow
        || record.timingMetadata?.renewal_proration_start
        || record.timingMetadata?.renewal_proration_end) {
        transitionRecords.push(record);
      }
    }
    const changed = inserts + obligationPlan.plan.supersededRecords.length;

    if (changed > 0) {
      const assignments = affectedPeriods.get(obligationPlan.obligationId) ?? new Map<string, AffectedPeriod[]>();
      const periods = assignments.get(obligationPlan.assignmentId) ?? [];
      for (const record of [...insertedRecords, ...obligationPlan.plan.supersededRecords]) {
        periods.push({
          start: maxIsoDateOnly(record.activityWindow?.start ?? record.servicePeriod.start, obligationPlan.regenerationStart),
          end: record.activityWindow?.end ?? record.servicePeriod.end,
        });
      }
      assignments.set(obligationPlan.assignmentId, periods);
      affectedPeriods.set(obligationPlan.obligationId, assignments);
      affectedScheduleKeys.add(obligationPlan.scheduleKey);
    }
    unbilledPeriodsToRegenerate += inserts;

    if (
      regenerationStart === null
      || compareIsoDateOnly(obligationPlan.regenerationStart, regenerationStart) < 0
    ) {
      regenerationStart = obligationPlan.regenerationStart;
    }
  }

  const current = await getClientBillingCycleAnchor(trx, params.tenant, params.clientId);
  // Looked up apart from the plan's: which lines override the client's cycle
  // depends on the client cycle they are compared with.
  const currentOverrides = await loadLineCycleOverrides(trx, params.tenant, { clientIds: [params.clientId] });
  const lineValues = await projectValues({
    tenant: params.tenant,
    clientId: params.clientId,
    currentScheduleFor: (contractLineId) => withBillingCycle(current, currentOverrides.get(contractLineId)),
    proposedScheduleFor: scheduleFor,
    affectedPeriods,
    transitionRecords,
  });

  return {
    billingCycle: params.billingCycle,
    unbilledPeriodsToRegenerate,
    linesAffected: affectedPeriods.size,
    regenerationStart,
    billedPeriodsInRange: billedBoundaryEnd != null,
    affectedScheduleKeys: [...affectedScheduleKeys],
    lineValues,
    requiresAcknowledgement: lineValues.some((line) => line.requiresAcknowledgement),
  };
}

export type LineCadenceMovePreview = {
  /** Live lines that move to another cycle. */
  linesAffected: number;
  /** Those among them that charge a per-period rate, which does not scale with the cycle. */
  clientCadenceLineCount: number;
  exampleLinePeriodCents: number | null;
  /**
   * The lines whose first new period is cut short by service already billed,
   * and the earliest such period, [start, end). It still charges the full rate.
   */
  shortFirstPeriod: { lineCount: number; start: ISO8601String; end: ISO8601String } | null;
};

/**
 * Dry-run impact of moving single lines to other cycles (`cycleOverrides`)
 * while the client's own schedule stays as it is, or is replaced by
 * `clientSchedule` when the client is merged into another. Writes nothing.
 */
export async function previewLineCadenceMove(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    clientId: string;
    contractLineIds: ReadonlySet<string>;
    cycleOverrides: ReadonlyMap<string, BillingCycleType>;
    clientSchedule?: BillingSchedule;
  },
): Promise<LineCadenceMovePreview> {
  const clientSchedule = params.clientSchedule
    ?? await getClientBillingCycleAnchor(trx, params.tenant, params.clientId);
  const { obligationPlans } = await computeClientCadenceRegeneration(trx, { ...params, ...clientSchedule });

  const movedLineIds = new Set(obligationPlans.map((entry) => entry.obligationId));
  const shortPeriods = new Map<string, { start: ISO8601String; end: ISO8601String }>();
  for (const { obligationId, plan } of obligationPlans) {
    const [first] = [...plan.backfilledRecords, ...plan.realignedRecords]
      // An hourly or usage line charges what was worked, however long the period is.
      .filter((record) => !['hourly', 'usage'].includes(record.sourceObligation.chargeFamily))
      .map((record) => record.servicePeriod)
      .sort((left, right) => compareIsoDateOnly(left.start, right.start));
    const schedule = withBillingCycle(clientSchedule, params.cycleOverrides.get(obligationId));
    if (first && !isBillingPeriodOf(schedule, first.start, first.end)) shortPeriods.set(obligationId, first);
  }
  const [earliest] = [...shortPeriods.values()].sort((left, right) => compareIsoDateOnly(left.start, right.start));

  return {
    linesAffected: movedLineIds.size,
    ...await getClientCadenceRateImpact(trx, {
      tenant: params.tenant, clientId: params.clientId, contractLineIds: movedLineIds,
    }),
    shortFirstPeriod: earliest
      ? { lineCount: shortPeriods.size, start: earliest.start, end: earliest.end }
      : null,
  };
}

export async function retireFutureClientCadenceRowsForLine(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    contractLineId: string;
    retiredAt: string;
  },
): Promise<void> {
  const query = tenantDb(trx, params.tenant).table('recurring_service_periods')
    .where({
      obligation_id: params.contractLineId,
      cadence_owner: 'client',
    })
    .whereNotIn('lifecycle_state', ['archived', 'superseded', 'billed'])
    .whereRaw(NOT_AN_ENDED_CONTRACT_HOLD_SQL, [ENDED_CONTRACT_PERIOD_HELD, ENDED_CONTRACT_PERIOD_LEFT_UNBILLED]);
  // Only a real retirement is a billing mutation.
  if (!(await query.clone().first('record_id'))) return;
  await lockTenantBilling(trx, params.tenant);
  await query
    .update({
      lifecycle_state: 'superseded',
      updated_at: params.retiredAt,
    });
}

async function loadClientsWithClientCadenceObligations(
  trx: Knex.Transaction,
  tenant: string,
): Promise<string[]> {
  const db = tenantDb(trx, tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');
  const ids = await query
    .where('cc.is_active', true)
    .where((builder) =>
      builder.whereNull('ct.is_system_managed_default').orWhere('ct.is_system_managed_default', false),
    )
    .where('cl.cadence_owner', 'client')
    .whereNotNull('cl.billing_timing')
    .distinct('cc.client_id')
    .pluck('cc.client_id');

  return (ids as Array<string | null>).filter((id): id is string => Boolean(id));
}

export type RepairAllClientCadenceServicePeriodsSummary = {
  clientsScanned: number;
  clientsRepaired: number;
  schedulesRepaired: number;
  rowsBackfilled: number;
  rowsRealigned: number;
  rowsSuperseded: number;
};

/**
 * Re-materializes every client-cadence schedule in a tenant against each
 * client's current cadence, healing any ledger that drifted out of sync (for
 * example after a billing-cycle change that did not re-materialize). Billed
 * periods are preserved by the shared regeneration. Idempotent: a client whose
 * ledger already matches its cadence produces no changes.
 */
export async function repairAllClientCadenceServicePeriodsForTenant(
  trx: Knex.Transaction,
  params: { tenant: string },
): Promise<RepairAllClientCadenceServicePeriodsSummary> {
  const clientIds = await loadClientsWithClientCadenceObligations(trx, params.tenant);

  const summary: RepairAllClientCadenceServicePeriodsSummary = {
    clientsScanned: clientIds.length,
    clientsRepaired: 0,
    schedulesRepaired: 0,
    rowsBackfilled: 0,
    rowsRealigned: 0,
    rowsSuperseded: 0,
  };

  for (const clientId of clientIds) {
    const schedule = await getClientBillingCycleAnchor(trx, params.tenant, clientId);
    const { obligationPlans } = await computeClientCadenceRegeneration(trx, {
      tenant: params.tenant,
      clientId,
      billingCycle: schedule.billingCycle,
      anchor: schedule.anchor,
    });

    let clientChanged = false;
    for (const obligationPlan of obligationPlans) {
      const { plan } = obligationPlan;
      const changed =
        plan.backfilledRecords.length + plan.realignedRecords.length + plan.supersededRecords.length;
      if (changed === 0) {
        continue;
      }

      clientChanged = true;
      summary.schedulesRepaired += 1;
      summary.rowsBackfilled += plan.backfilledRecords.length;
      summary.rowsRealigned += plan.realignedRecords.length;
      summary.rowsSuperseded += plan.supersededRecords.length;

      await persistRecurringServicePeriodRegeneration(trx, {
        tenant: params.tenant,
        recordsToSupersede: plan.supersededRecords,
        recordsToInsert: [...plan.backfilledRecords, ...plan.realignedRecords],
      });
    }

    if (clientChanged) {
      summary.clientsRepaired += 1;
    }
  }

  return summary;
}
