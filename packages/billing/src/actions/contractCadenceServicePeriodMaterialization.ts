import { assignmentEndExclusive } from '@alga-psa/shared/billingClients/assignmentEndBoundary';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getConnection, tenantDb, withTransaction } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import {
  CONTRACT_CADENCE_REPLENISHMENT_JOB_NAME,
  type DuePosition,
  type IRecurringServicePeriodRecord,
  type ISO8601String,
  type RecurringChargeFamily,
} from '@alga-psa/types';
import { ensureUtcMidnightIsoDate } from '../lib/billing/billingCycleAnchors';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { normalizeCadenceBillingCycle } from '../lib/cadenceVocabulary';
import { materializeContractCadenceServicePeriods } from '@shared/billingClients/materializeContractCadenceServicePeriods';
import { whereLiveRecurringContractLine } from '@shared/billingClients/liveClientCadenceRecurringLine';
import { backfillRecurringServicePeriods } from '@shared/billingClients/backfillRecurringServicePeriods';
import {
  ENDED_CONTRACT_PERIOD_HELD,
  ENDED_CONTRACT_PERIOD_LEFT_UNBILLED,
  ENDED_CONTRACT_PERIOD_RELEASED,
  NOT_AN_ENDED_CONTRACT_HOLD_SQL,
} from '@alga-psa/shared/billingClients/endedContractHoldReasons';
import { holdPastEndedContractRecords } from '@alga-psa/shared/billingClients/endedContractHold';
import { clipRecurringCandidatesToObligationBounds } from '@shared/billingClients/clipRecurringCandidatesToObligationBounds';
import {
  buildRecurringServicePeriodCoverageIndex,
  findUncoveredRecurringServicePeriodCandidates,
  isRecurringServicePeriodCandidateCovered,
} from '@shared/billingClients/regenerateRecurringServicePeriods';
import {
  contractLineRecurringStreams,
  streamForChargeFamily,
  type LineRecurringStream,
} from '@alga-psa/shared/billingClients/contractLineTimingRule';

export { CONTRACT_CADENCE_REPLENISHMENT_JOB_NAME };

type ContractCadenceBillingCycle = 'monthly' | 'quarterly' | 'semi-annually' | 'annually';

const recurringServicePeriodRecordIdFactory = () => uuidv4();

type ContractCadenceObligationRow = {
  contract_line_id: string;
  contract_line_type: string | null;
  cadence_owner: string | null;
  billing_frequency: string | null;
  billing_timing: string | null;
  assignment_start_date: unknown;
  assignment_end_date: unknown;
  /** Authored line bounds, intersected with the assignment below. */
  line_start_date?: unknown;
  line_end_date?: unknown;
  /** contract_line_prepaid_blocks.issue_mode (null when the line has no block config). */
  prepaid_block_issue_mode?: string | null;
};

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
      // DB date columns can be hydrated as timezone-shifted midnight timestamps
      // (for example, 2026-03-08T05:00:00.000Z for America/New_York). Treat these
      // as date-only values and normalize to canonical UTC midnight.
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

function normalizeContractCadenceBillingCycle(value: string | null): ContractCadenceBillingCycle | null {
  return normalizeCadenceBillingCycle(value) as ContractCadenceBillingCycle | null;
}

async function loadExistingRecurringServicePeriodRecords(
  trx: Knex.Transaction,
  params: { tenant: string; contractLineId: string },
): Promise<IRecurringServicePeriodRecord[]> {
  const rows = await tenantDb(trx, params.tenant).table('recurring_service_periods')
    .where({
      tenant: params.tenant,
      obligation_id: params.contractLineId,
      cadence_owner: 'contract',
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
    // Invoicing and manual edits do not take the sweep's advisory lock. Recheck
    // protection on the write so a concurrent state change rolls back this line.
    const updated = await db.table('recurring_service_periods')
      .where({ record_id: record.recordId })
      // The one protected row a rebuild may replace: a held or released final
      // period of an ended contract that has since been extended through it.
      .where((builder) => builder
        .where((open) => open
          .where('lifecycle_state', 'generated')
          .whereNotIn('provenance_kind', ['user_edited', 'repair']))
        .orWhere((hold) => hold
          .whereIn('lifecycle_state', ['generated', 'edited', 'skipped'])
          .whereIn('reason_code', [ENDED_CONTRACT_PERIOD_HELD, ENDED_CONTRACT_PERIOD_RELEASED])))
      .whereNull('invoice_id')
      .whereNull('invoice_charge_id')
      .whereNull('invoice_charge_detail_id')
      .whereNull('invoice_linked_at')
      .update({
        lifecycle_state: record.lifecycleState,
        updated_at: record.updatedAt,
      });
    if (updated !== 1) {
      throw new Error(`Recurring service period ${record.recordId} changed during replenishment; retry after the current billing or editing operation completes.`);
    }
  }

  if (params.recordsToInsert.length > 0) {
    await db.table('recurring_service_periods').insert(
      params.recordsToInsert.map(serializeRecurringServicePeriodRecord),
    );
    await holdPastEndedContractRecords(trx, params.tenant, params.recordsToInsert);
  }
}

async function retireFutureContractCadenceRowsForLine(
  trx: Knex.Transaction,
  params: { tenant: string; contractLineId: string; retiredAt: string; chargeFamily?: RecurringChargeFamily },
): Promise<number> {
  const query = tenantDb(trx, params.tenant).table('recurring_service_periods')
    .where({
      tenant: params.tenant,
      obligation_id: params.contractLineId,
      cadence_owner: 'contract',
    })
    .whereNotIn('lifecycle_state', ['archived', 'superseded', 'billed'])
    .whereRaw(NOT_AN_ENDED_CONTRACT_HOLD_SQL, [ENDED_CONTRACT_PERIOD_HELD, ENDED_CONTRACT_PERIOD_LEFT_UNBILLED]);
  if (params.chargeFamily) {
    query.where('charge_family', params.chargeFamily);
  }
  // The sweep calls this for every line; only a real retirement is a billing mutation.
  if (!(await query.clone().first('record_id'))) return 0;
  await lockTenantBilling(trx, params.tenant);
  return query
    .update({
      lifecycle_state: 'superseded',
      updated_at: params.retiredAt,
    });
}

async function loadContractCadenceObligations(
  trx: Knex.Transaction,
  params: { tenant: string; contractId?: string; contractLineId?: string },
): Promise<ContractCadenceObligationRow[]> {
  const db = tenantDb(trx, params.tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'contract_line_prepaid_blocks as pb', 'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  // LEVERAGE: friction live-recurring-line-predicate — eligibility re-derived per reader; see whereLiveClientCadenceRecurringLine
  query
    .where('cc.is_active', true)
    .where('cl.is_active', true)
    .where((builder) =>
      builder.whereNull('ct.is_system_managed_default').orWhere('ct.is_system_managed_default', false),
    )
    .whereNotNull('cc.start_date')
    .select(
      'cl.contract_line_id',
      'cl.contract_line_type',
      'cl.cadence_owner',
      'cl.billing_frequency',
      'cl.billing_timing',
      'cc.start_date as assignment_start_date',
      'cc.end_date as assignment_end_date',
      'cl.start_date as line_start_date',
      'cl.end_date as line_end_date',
      'pb.issue_mode as prepaid_block_issue_mode',
    );

  if (params.contractId) {
    query.andWhere('cl.contract_id', params.contractId);
  }

  if (params.contractLineId) {
    query.andWhere('cl.contract_line_id', params.contractLineId);
  }

  const rows = await query;
  return rows as ContractCadenceObligationRow[];
}

export interface ContractCadenceObligationSyncResult {
  changed: boolean;
  periodsGenerated: number;
  periodsRealigned: number;
  periodsSuperseded: number;
  hitPeriodCap: boolean;
  /** True when the line's active coverage was already short of the run date. */
  wasExhaustedBeforeRun: boolean;
  /** Preserved-override/candidate mismatches surfaced instead of discarded. */
  overrideConflicts: number;
  furthestServicePeriodEnd: ISO8601String | null;
  expectedCoverageEnd: ISO8601String | null;
  meetsExpectedCoverage: boolean;
  /** Eligible candidates the active ledger still does not cover or protect. */
  unresolvedGapCount: number;
}

function emptyObligationSyncResult(changed: boolean): ContractCadenceObligationSyncResult {
  return {
    changed,
    periodsGenerated: 0,
    periodsRealigned: 0,
    periodsSuperseded: 0,
    hitPeriodCap: false,
    wasExhaustedBeforeRun: false,
    overrideConflicts: 0,
    furthestServicePeriodEnd: null,
    expectedCoverageEnd: null,
    meetsExpectedCoverage: false,
    unresolvedGapCount: 0,
  };
}

function resolveFurthestServicePeriodEnd(
  records: IRecurringServicePeriodRecord[],
): ISO8601String | null {
  let furthest: ISO8601String | null = null;
  for (const record of records) {
    if (!furthest || compareIsoDateOnly(record.servicePeriod.end, furthest) > 0) {
      furthest = record.servicePeriod.end;
    }
  }
  return furthest;
}

/**
 * Upper bound on the number of capped batches a single run will walk while
 * looking for the true resumption point. Guards against a pathological ledger
 * that never advances; at 200 periods per batch this is well past any real
 * assignment history.
 */
const MAX_CONTINUATION_SCAN_BATCHES = 500;

async function syncContractCadenceStream(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    obligation: ContractCadenceObligationRow;
    stream: LineRecurringStream;
    sourceRunPrefix: string;
    /**
     * Run date for the rolling coverage horizon. Defaults to the wall clock.
     * Generation still starts at the assignment/billed boundary so historical
     * gaps are recovered; this only moves the future target forward.
     */
    asOf?: ISO8601String;
  },
): Promise<ContractCadenceObligationSyncResult> {
  const materializedAt = new Date().toISOString();
  const assignmentStart = normalizeDateOnlyValue(params.obligation.assignment_start_date);
  if (!assignmentStart) {
    await retireFutureContractCadenceRowsForLine(trx, {
      tenant: params.tenant,
      contractLineId: params.obligation.contract_line_id,
      retiredAt: materializedAt,
    });
    return emptyObligationSyncResult(true);
  }

  const frequency = normalizeContractCadenceBillingCycle(params.obligation.billing_frequency);
  const cadenceOwner = params.obligation.cadence_owner;
  if (
    cadenceOwner !== 'contract'
    || !frequency
    || (params.obligation.billing_timing !== 'advance' && params.obligation.billing_timing !== 'arrears')
  ) {
    await retireFutureContractCadenceRowsForLine(trx, {
      tenant: params.tenant,
      contractLineId: params.obligation.contract_line_id,
      retiredAt: materializedAt,
    });
    return emptyObligationSyncResult(true);
  }

  const assignmentEnd = normalizeDateOnlyValue(
    assignmentEndExclusive(normalizeDateOnlyValue(params.obligation.assignment_end_date)),
  );
  // The authored line window narrows the assignment window. The cadence anchor
  // stays at the assignment start so period boundaries do not shift; clipping
  // trims coverage to the line bounds instead.
  const lineStart = normalizeDateOnlyValue(params.obligation.line_start_date);
  const lineEnd = normalizeDateOnlyValue(params.obligation.line_end_date);
  const obligationStart = lineStart && compareIsoDateOnly(lineStart, assignmentStart) > 0
    ? lineStart
    : assignmentStart;
  const obligationEnd = assignmentEnd && lineEnd
    ? (compareIsoDateOnly(lineEnd, assignmentEnd) < 0 ? lineEnd : assignmentEnd)
    : (lineEnd ?? assignmentEnd);
  if (obligationEnd && compareIsoDateOnly(obligationEnd, obligationStart) <= 0) {
    await retireFutureContractCadenceRowsForLine(trx, {
      tenant: params.tenant,
      contractLineId: params.obligation.contract_line_id,
      retiredAt: materializedAt,
    });
    return emptyObligationSyncResult(true);
  }

  const { family: lineChargeFamily, duePosition } = params.stream;
  const sourceRuleVersion = [
    'contract_cadence',
    `billing_cycle:${frequency}`,
    `anchor:${assignmentStart.slice(0, 10)}`,
    `due:${duePosition}`,
  ].join('|');
  const sourceRunKey = `${params.sourceRunPrefix}:${params.obligation.contract_line_id}:${materializedAt}`;
  // Each stream owns its own schedule; another stream's rows are neither
  // coverage nor supersede candidates here.
  const existingRecords = (await loadExistingRecurringServicePeriodRecords(trx, {
    tenant: params.tenant,
    contractLineId: params.obligation.contract_line_id,
  })).filter((record) => streamForChargeFamily(record.sourceObligation.chargeFamily) === params.stream.stream);
  const billedBoundaryEnd = existingRecords
    .filter((record) => record.lifecycleState === 'billed' || record.invoiceLinkage != null)
    .map((record) => record.servicePeriod.end)
    .sort((left, right) => compareIsoDateOnly(right, left))[0] ?? null;
  const regenerationStart = billedBoundaryEnd
    ? maxIsoDateOnly(obligationStart, billedBoundaryEnd)
    : obligationStart;

  // Generation begins at the historical boundary (so the first missing period is
  // recovered), but the rolling 180-day target is anchored to the run date so a
  // stale assignment start or billed boundary cannot pin the future horizon in
  // the past.
  const runDateOnly = (params.asOf ?? materializedAt).slice(0, 10);
  const coverageAnchorDate = maxIsoDateOnly(
    regenerationStart,
    `${runDateOnly}T00:00:00Z` as ISO8601String,
  );

  // Whether the bug had already bitten this line: active coverage stopped short
  // of the run date before this sweep. This is the recovery signal that
  // distinguishes "kept the horizon moving" from "recovered a silent gap".
  const furthestActiveBeforeRun = resolveFurthestServicePeriodEnd(
    existingRecords.filter(
      (record) => record.lifecycleState !== 'superseded' && record.lifecycleState !== 'archived',
    ),
  );
  const wasExhaustedBeforeRun =
    !furthestActiveBeforeRun || compareIsoDateOnly(furthestActiveBeforeRun, coverageAnchorDate) < 0;

  const materializeInputBase = {
    materializedAt,
    billingCycle: frequency,
    anchorDate: assignmentStart,
    coverageAnchorDate,
    sourceObligation: {
      tenant: params.tenant,
      obligationId: params.obligation.contract_line_id,
      chargeFamily: lineChargeFamily,
    },
    duePosition,
    sourceRuleVersion,
    sourceRunKey,
    recordIdFactory: recurringServicePeriodRecordIdFactory,
  };

  let materialized = materializeContractCadenceServicePeriods({
    ...materializeInputBase,
    asOf: regenerationStart,
  });

  // A capped generation stops before the rolling horizon. Re-running from the
  // historical boundary would regenerate the same initial batch forever, so walk
  // the already-covered batches forward to find the true resumption point: the
  // earliest candidate the active ledger does not cover (an interior gap), or
  // the end of the covered prefix (plain continuation). Scanning every covered
  // batch — not just the first — lets one run advance past arbitrarily many
  // fully-covered batches without skipping a gap. The retained boundary floor
  // keeps every already-covered row untouched.
  const horizonEnd = `${materialized.coverage.targetHorizonEnd}T00:00:00Z` as ISO8601String;
  let historicalBoundaryFloor = billedBoundaryEnd;

  if (materialized.hitPeriodCap) {
    const coverage = buildRecurringServicePeriodCoverageIndex(existingRecords);
    let continuationStart: ISO8601String = regenerationStart;

    for (let batchIndex = 0; batchIndex < MAX_CONTINUATION_SCAN_BATCHES; batchIndex += 1) {
      const missingCandidate = materialized.records.find(
        (candidate) => !isRecurringServicePeriodCandidateCovered(candidate, coverage),
      );
      const lastRecord = materialized.records[materialized.records.length - 1];

      if (missingCandidate) {
        continuationStart = missingCandidate.servicePeriod.start;
        break;
      }
      if (
        !lastRecord
        || !materialized.hitPeriodCap
        || compareIsoDateOnly(lastRecord.servicePeriod.end, horizonEnd) >= 0
      ) {
        continuationStart = lastRecord?.servicePeriod.end ?? regenerationStart;
        break;
      }
      if (compareIsoDateOnly(lastRecord.servicePeriod.end, continuationStart) <= 0) {
        // Safety: the generator stopped advancing; do not loop forever.
        continuationStart = lastRecord.servicePeriod.end;
        break;
      }
      continuationStart = lastRecord.servicePeriod.end;
      materialized = materializeContractCadenceServicePeriods({
        ...materializeInputBase,
        asOf: continuationStart,
      });
    }

    if (compareIsoDateOnly(continuationStart, regenerationStart) > 0) {
      historicalBoundaryFloor = continuationStart;
      if (compareIsoDateOnly(continuationStart, horizonEnd) < 0) {
        materialized = materializeContractCadenceServicePeriods({
          ...materializeInputBase,
          asOf: continuationStart,
        });
      } else {
        // The ledger already reaches the horizon: nothing left to generate.
        materialized = {
          ...materialized,
          records: [],
          hitPeriodCap: false,
        };
      }
    }
  }

  const candidateRecords = clipRecurringCandidatesToObligationBounds(
    materialized.records,
    obligationStart,
    obligationEnd,
  );

  const targetHorizonEnd = `${materialized.coverage.targetHorizonEnd}T00:00:00Z` as ISO8601String;
  const expectedCoverageEnd = obligationEnd
    && compareIsoDateOnly(obligationEnd, targetHorizonEnd) < 0
    ? obligationEnd
    : targetHorizonEnd;

  // Generation limits and assignment bounds mean different things. Beyond a
  // generated batch, valid rows remain untouched. Once generation has reached
  // the assignment end, mutable rows beyond that end must retire, even when the
  // final period was billed and clipping leaves no candidates at all.
  const generatedCoverageEnd = materialized.records.at(-1)?.servicePeriod.end
    ?? historicalBoundaryFloor
    ?? targetHorizonEnd;
  const assignmentCovered = obligationEnd != null
    && compareIsoDateOnly(obligationEnd, generatedCoverageEnd) <= 0;
  const candidateCoverageEnd = assignmentCovered ? undefined : generatedCoverageEnd;

  if (
    assignmentCovered && historicalBoundaryFloor
    && compareIsoDateOnly(historicalBoundaryFloor, obligationEnd) > 0
  ) {
    // Continuation may scan rows beyond a newly shortened assignment. Those
    // rows are not billed history; only the actual billed floor can protect them.
    historicalBoundaryFloor = billedBoundaryEnd
      ? maxIsoDateOnly(billedBoundaryEnd, obligationEnd)
      : obligationEnd;
  }

  const regenerationPlan = backfillRecurringServicePeriods({
    candidateRecords,
    existingRecords,
    candidateCoverageEnd,
    backfilledAt: materializedAt,
    sourceRuleVersion,
    sourceRunKey,
    legacyBilledThroughEnd: historicalBoundaryFloor,
    regenerationReasonCode: 'source_rule_changed',
    recordIdFactory: recurringServicePeriodRecordIdFactory,
  });

  await persistRecurringServicePeriodRegeneration(trx, {
    tenant: params.tenant,
    recordsToSupersede: regenerationPlan.supersededRecords,
    recordsToInsert: [
      ...regenerationPlan.backfilledRecords,
      ...regenerationPlan.realignedRecords,
    ],
  });

  const furthestServicePeriodEnd = resolveFurthestServicePeriodEnd(regenerationPlan.activeRecords);

  // Reaching the horizon is not enough: a capped or otherwise-truncated batch
  // can leave an interior quarter uncovered while still ending at the horizon.
  // Assess continuity with the same candidate/protection semantics the
  // regeneration and capped continuation use, so a gap that is suppressed only
  // by a protected override is not reported as missing while a genuinely absent
  // eligible period is.
  const unresolvedGapCount = findUncoveredRecurringServicePeriodCandidates(
    candidateRecords,
    regenerationPlan.activeRecords,
    regenerationPlan.historicalBoundaryEnd,
  ).length;

  const meetsExpectedCoverage = !materialized.hitPeriodCap
    && furthestServicePeriodEnd != null
    && compareIsoDateOnly(furthestServicePeriodEnd, expectedCoverageEnd) >= 0
    && unresolvedGapCount === 0;

  return {
    changed:
      regenerationPlan.backfilledRecords.length > 0
      || regenerationPlan.realignedRecords.length > 0
      || regenerationPlan.supersededRecords.length > 0,
    periodsGenerated: regenerationPlan.backfilledRecords.length,
    periodsRealigned: regenerationPlan.realignedRecords.length,
    periodsSuperseded: regenerationPlan.supersededRecords.length,
    hitPeriodCap: materialized.hitPeriodCap,
    wasExhaustedBeforeRun,
    overrideConflicts: regenerationPlan.conflicts.length,
    furthestServicePeriodEnd,
    expectedCoverageEnd,
    meetsExpectedCoverage,
    unresolvedGapCount,
  };
}

/**
 * Streams of a line come from contractLineRecurringStreams (the single source).
 * Each stream is synchronized independently; a stream the line no longer has
 * (a cadence block switched back to consumption) has its unbilled rows retired.
 */
async function syncContractCadenceObligation(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    obligation: ContractCadenceObligationRow;
    sourceRunPrefix: string;
    asOf?: ISO8601String;
  },
): Promise<ContractCadenceObligationSyncResult> {
  const streams = contractLineRecurringStreams(
    params.obligation,
    { issue_mode: params.obligation.prepaid_block_issue_mode ?? null },
  );
  const results: ContractCadenceObligationSyncResult[] = [];
  for (const stream of streams) {
    results.push(await syncContractCadenceStream(trx, { ...params, stream }));
  }

  if (!streams.some((entry) => entry.stream === 'prepaid_block')) {
    const retired = await retireFutureContractCadenceRowsForLine(trx, {
      tenant: params.tenant,
      contractLineId: params.obligation.contract_line_id,
      retiredAt: new Date().toISOString(),
      chargeFamily: 'prepaid_block',
    });
    if (retired > 0) {
      results.push({ ...emptyObligationSyncResult(true), periodsSuperseded: retired, meetsExpectedCoverage: true });
    }
  }

  return mergeObligationSyncResults(results);
}

function mergeObligationSyncResults(
  results: ContractCadenceObligationSyncResult[],
): ContractCadenceObligationSyncResult {
  const furthest = results
    .map((result) => result.furthestServicePeriodEnd)
    .filter((value): value is ISO8601String => value != null)
    .sort(compareIsoDateOnly)
    .at(-1) ?? null;
  const expected = results
    .map((result) => result.expectedCoverageEnd)
    .filter((value): value is ISO8601String => value != null)
    .sort(compareIsoDateOnly)
    .at(-1) ?? null;
  return {
    changed: results.some((result) => result.changed),
    periodsGenerated: results.reduce((sum, result) => sum + result.periodsGenerated, 0),
    periodsRealigned: results.reduce((sum, result) => sum + result.periodsRealigned, 0),
    periodsSuperseded: results.reduce((sum, result) => sum + result.periodsSuperseded, 0),
    hitPeriodCap: results.some((result) => result.hitPeriodCap),
    wasExhaustedBeforeRun: results.some((result) => result.wasExhaustedBeforeRun),
    overrideConflicts: results.reduce((sum, result) => sum + result.overrideConflicts, 0),
    furthestServicePeriodEnd: furthest,
    expectedCoverageEnd: expected,
    meetsExpectedCoverage: results.every((result) => result.meetsExpectedCoverage),
    unresolvedGapCount: results.reduce((sum, result) => sum + result.unresolvedGapCount, 0),
  };
}

async function loadEligibleContractCadenceObligationsForReplenishment(
  trx: Knex.Transaction,
  params: { tenant: string; asOf: ISO8601String },
): Promise<ContractCadenceObligationRow[]> {
  const db = tenantDb(trx, params.tenant);
  const asOfDate = params.asOf.slice(0, 10);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'contract_line_prepaid_blocks as pb', 'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  whereLiveRecurringContractLine(query, { excludeSystemManagedDefault: true }, { cc: 'cc', ct: 'ct', cl: 'cl' });
  const rows = await query
    .where('cl.cadence_owner', 'contract')
    .whereIn('cl.billing_timing', ['advance', 'arrears'])
    // Keep eligibility identical to CONTRACT_CADENCE_COVERAGE_AUDIT_SQL. An
    // unsupported frequency or timing is not a contract-cadence obligation, so
    // it must not enter the sweep: sync would otherwise fall through to
    // retireFutureContractCadenceRowsForLine and supersede its protected
    // locked/edited/skipped periods.
    .whereRaw(
      "lower(cl.billing_frequency) in ('monthly', 'quarterly', 'semi-annually', 'semiannually', 'annually', 'annual')",
    )
    .whereNotNull('cc.start_date')
    .andWhere('cc.start_date', '<=', asOfDate)
    .andWhere((builder) => builder.whereNull('cc.end_date').orWhere('cc.end_date', '>=', asOfDate))
    .select(
      'cl.contract_line_id',
      'cl.contract_line_type',
      'cl.cadence_owner',
      'cl.billing_frequency',
      'cl.billing_timing',
      'cc.start_date as assignment_start_date',
      'cc.end_date as assignment_end_date',
      'cl.start_date as line_start_date',
      'cl.end_date as line_end_date',
      'pb.issue_mode as prepaid_block_issue_mode',
    ) as ContractCadenceObligationRow[];

  // A contract assigned to more than one client produces duplicate line rows.
  // Sync each line once, deterministically choosing the earliest assignment so
  // a multi-profile/multi-assignment client cannot trigger duplicate passes.
  const deduped = new Map<string, ContractCadenceObligationRow>();
  for (const row of rows) {
    const existing = deduped.get(row.contract_line_id);
    if (!existing) {
      deduped.set(row.contract_line_id, row);
      continue;
    }
    const existingStart = normalizeDateOnlyValue(existing.assignment_start_date);
    const candidateStart = normalizeDateOnlyValue(row.assignment_start_date);
    if (candidateStart && (!existingStart || compareIsoDateOnly(candidateStart, existingStart) < 0)) {
      deduped.set(row.contract_line_id, row);
    }
  }

  return [...deduped.values()];
}

export interface ContractCadenceReplenishmentLineFailure {
  contractLineId: string;
  error: string;
}

export interface ContractCadenceReplenishmentSummary {
  tenant: string;
  /** Run date the coverage horizon was measured from (UTC). */
  asOf: ISO8601String;
  linesExamined: number;
  linesReplenished: number;
  periodsGenerated: number;
  periodsRealigned: number;
  periodsSuperseded: number;
  linesAtPeriodCap: number;
  linesAwaitingCoverage: number;
  /** Lines whose active coverage was already short of the run date. */
  linesExhaustedBeforeRun: number;
  /** Preserved-override/candidate mismatches surfaced instead of discarded. */
  overrideConflicts: number;
  /** Eligible candidates the active ledger still does not cover or protect. */
  unresolvedGapCount: number;
  failures: ContractCadenceReplenishmentLineFailure[];
}

/**
 * Nightly-capable, tenant-scoped sweep over eligible contract-cadence lines.
 *
 * Reuses the canonical synchronization path for every line (no forked
 * regeneration rules). Each line runs inside its own savepoint so one bad line
 * cannot roll back the tenant's other repairs; the caller owns the outer
 * transaction and the per-tenant advisory lock.
 *
 * Historical boundary policy (shared with authoring/repair):
 * - The catch-up floor is `max(assignmentStart, latest billed/invoice-linked
 *   service-period end)`. Candidates at or before that floor are treated as
 *   intentional history and skipped; a candidate that overlaps it is rejected.
 * - Locked, billed, edited, skipped, deferred, and user-edited/repair records
 *   are preserved in place; the sweep never recreates or overwrites them.
 * - Superseded and archived rows (for example the earlier client-cadence
 *   operator repair) stay excluded and are never revived.
 * - Candidates are clipped to assignment start/end, so ended assignments and
 *   assignment boundaries are respected.
 * A gap therefore is only auto-recovered when it sits after the billed floor
 * and inside the assignment window; anything before the floor is reported as
 * history rather than silently recreated.
 */
export async function replenishContractCadenceServicePeriodsForTenant(
  trx: Knex.Transaction,
  params: { tenant: string; sourceRunPrefix: string; asOf?: ISO8601String },
): Promise<ContractCadenceReplenishmentSummary> {
  const asOf = params.asOf ?? (new Date().toISOString() as ISO8601String);
  const obligations = await loadEligibleContractCadenceObligationsForReplenishment(trx, {
    tenant: params.tenant,
    asOf,
  });

  const summary: ContractCadenceReplenishmentSummary = {
    tenant: params.tenant,
    asOf,
    linesExamined: obligations.length,
    linesReplenished: 0,
    periodsGenerated: 0,
    periodsRealigned: 0,
    periodsSuperseded: 0,
    linesAtPeriodCap: 0,
    linesAwaitingCoverage: 0,
    linesExhaustedBeforeRun: 0,
    overrideConflicts: 0,
    unresolvedGapCount: 0,
    failures: [],
  };

  for (const obligation of obligations) {
    try {
      // Savepoint per line: a failure rolls back only this line's writes while
      // the outer per-tenant transaction (and advisory lock) survives.
      const result = await trx.transaction(async (lineTrx) =>
        syncContractCadenceObligation(lineTrx, {
          tenant: params.tenant,
          obligation,
          sourceRunPrefix: params.sourceRunPrefix,
          asOf,
        }),
      );

      if (result.changed) {
        summary.linesReplenished += 1;
      }
      summary.periodsGenerated += result.periodsGenerated;
      summary.periodsRealigned += result.periodsRealigned;
      summary.periodsSuperseded += result.periodsSuperseded;
      if (result.wasExhaustedBeforeRun) {
        summary.linesExhaustedBeforeRun += 1;
      }
      summary.overrideConflicts += result.overrideConflicts;
      summary.unresolvedGapCount += result.unresolvedGapCount;
      if (result.hitPeriodCap) {
        summary.linesAtPeriodCap += 1;
      }
      if (!result.meetsExpectedCoverage) {
        summary.linesAwaitingCoverage += 1;
      }
    } catch (error) {
      summary.failures.push({
        contractLineId: obligation.contract_line_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return summary;
}

export const CONTRACT_CADENCE_REPLENISHMENT_LOCK_SUFFIX = ':contract-cadence-replenishment';

/**
 * Wraps the tenant sweep in the transaction + advisory lock the nightly job
 * needs. The xact lock serialises concurrent application pods for the tenant
 * and is released at commit/rollback.
 */
export async function runContractCadenceReplenishmentForTenant(
  knex: Knex,
  params: { tenant: string; sourceRunPrefix: string; asOf?: ISO8601String },
): Promise<ContractCadenceReplenishmentSummary> {
  return withTransaction(knex, async (trx) => {
    await trx.raw('select pg_advisory_xact_lock(hashtextextended(? || ?, 0))', [
      params.tenant,
      CONTRACT_CADENCE_REPLENISHMENT_LOCK_SUFFIX,
    ]);
    return replenishContractCadenceServicePeriodsForTenant(trx, params);
  });
}

export const CONTRACT_CADENCE_REPLENISHMENT_TENANT_ENUMERATION =
  '__contract_cadence_replenishment_tenant_enumeration__';

export const CONTRACT_CADENCE_REPLENISHMENT_SOURCE_RUN_PREFIX =
  'nightly-contract-cadence-replenishment';

export type TenantConnectionResolver = (tenant: string | null) => Promise<Knex>;

export interface ContractCadenceReplenishmentSweepOptions {
  asOf?: ISO8601String;
  /**
   * Test seam: production resolves a pooled connection per tenant, while
   * DB-backed tests inject the active transaction so the sweep joins the
   * fixture's rollback scope.
   */
  resolveConnection?: TenantConnectionResolver;
  sourceRunPrefix?: string;
}

export interface ContractCadenceReplenishmentSweepResult {
  tenantsProcessed: number;
  tenantsFailed: number;
  summaries: ContractCadenceReplenishmentSummary[];
}

export function summarizeContractCadenceReplenishment(
  summary: ContractCadenceReplenishmentSummary,
): Record<string, unknown> {
  return {
    tenant: summary.tenant,
    asOf: summary.asOf,
    linesExamined: summary.linesExamined,
    linesReplenished: summary.linesReplenished,
    periodsGenerated: summary.periodsGenerated,
    periodsRealigned: summary.periodsRealigned,
    periodsSuperseded: summary.periodsSuperseded,
    linesExhaustedBeforeRun: summary.linesExhaustedBeforeRun,
    linesAtPeriodCap: summary.linesAtPeriodCap,
    remainingCoverageGaps: summary.linesAwaitingCoverage,
    remainingEligibleGaps: summary.unresolvedGapCount,
    overrideConflicts: summary.overrideConflicts,
    failedObligations: summary.failures.length,
    failures: summary.failures.slice(0, 20),
  };
}

/**
 * Nightly sweep over every non-suspended tenant. Each tenant runs in its own
 * transaction behind a per-tenant advisory lock; one tenant failing never stops
 * the rest, and failures are logged with the tenant and obligation scope so an
 * exhausted or broken schedule is discoverable rather than silently skipped.
 */
export async function replenishContractCadenceServicePeriodsSweep(
  options: ContractCadenceReplenishmentSweepOptions = {},
): Promise<ContractCadenceReplenishmentSweepResult> {
  const resolveConnection: TenantConnectionResolver =
    options.resolveConnection ?? ((tenant: string | null) => getConnection(tenant));
  const sourceRunPrefix =
    options.sourceRunPrefix ?? CONTRACT_CADENCE_REPLENISHMENT_SOURCE_RUN_PREFIX;

  const rootKnex = await resolveConnection(null);
  const tenants = await tenantDb(rootKnex, CONTRACT_CADENCE_REPLENISHMENT_TENANT_ENUMERATION)
    .unscoped(
      'tenants',
      'contract cadence replenishment scheduler enumerates all tenants to run per-tenant jobs',
    )
    .whereNull('suspended_at')
    .select('tenant');

  const result: ContractCadenceReplenishmentSweepResult = {
    tenantsProcessed: 0,
    tenantsFailed: 0,
    summaries: [],
  };

  for (const { tenant } of tenants) {
    try {
      const tenantKnex = await resolveConnection(tenant);
      const summary = await runContractCadenceReplenishmentForTenant(tenantKnex, {
        tenant,
        sourceRunPrefix,
        asOf: options.asOf,
      });
      result.tenantsProcessed += 1;
      result.summaries.push(summary);

      const payload = summarizeContractCadenceReplenishment(summary);
      if (
        summary.failures.length > 0 || summary.linesAwaitingCoverage > 0
        || summary.linesAtPeriodCap > 0 || summary.overrideConflicts > 0
      ) {
        logger.warn(
          'Contract-cadence service-period replenishment completed with unresolved coverage or failures',
          payload,
        );
      } else {
        logger.info('Contract-cadence service-period replenishment completed', payload);
      }
    } catch (error) {
      result.tenantsFailed += 1;
      logger.error(`Error replenishing contract-cadence service periods for tenant ${tenant}:`, error);
    }
  }

  return result;
}

export async function materializeContractCadenceServicePeriodsForContract(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    contractId: string;
    sourceRunPrefix: string;
  },
): Promise<void> {
  const obligations = await loadContractCadenceObligations(trx, {
    tenant: params.tenant,
    contractId: params.contractId,
  });

  for (const obligation of obligations) {
    await syncContractCadenceObligation(trx, {
      tenant: params.tenant,
      obligation,
      sourceRunPrefix: params.sourceRunPrefix,
    });
  }
}

export async function materializeContractCadenceServicePeriodsForContractLine(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    contractLineId: string;
    sourceRunPrefix: string;
  },
): Promise<void> {
  const obligations = await loadContractCadenceObligations(trx, {
    tenant: params.tenant,
    contractLineId: params.contractLineId,
  });

  if (obligations.length === 0) {
    await retireFutureContractCadenceRowsForLine(trx, {
      tenant: params.tenant,
      contractLineId: params.contractLineId,
      retiredAt: new Date().toISOString(),
    });
    return;
  }

  for (const obligation of obligations) {
    await syncContractCadenceObligation(trx, {
      tenant: params.tenant,
      obligation,
      sourceRunPrefix: params.sourceRunPrefix,
    });
  }
}
