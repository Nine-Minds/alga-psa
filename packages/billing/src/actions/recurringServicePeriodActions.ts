'use server';

import {
  resolveEffectiveBillingTiming,
  contractLineRecurringStreams,
  contractLineOwnStream,
  type LineRecurringStream,
} from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  repairArrearsOnlyLineSchedulesForTenant,
  type ArrearsOnlyLineRepairSummary,
} from './arrearsOnlyLineRepair';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { v4 as uuidv4 } from 'uuid';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type {
  BillingCycleType,
  IRecurringServicePeriodGovernanceRequirement,
  IRecurringServicePeriodInvoiceLinkage,
  IRecurringServicePeriodRecord,
  ISO8601String,
  RecurringChargeFamily,
} from '@alga-psa/types';
import { ensureUtcMidnightIsoDate } from '../lib/billing/billingCycleAnchors';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { probeRecurringBillableActivity } from '../lib/billing/recurringBillableActivityProbe';
import { normalizeCadenceBillingCycle } from '../lib/cadenceVocabulary';
import { evaluateRecurringServicePeriodMutationPermission } from '@alga-psa/shared/billingClients/recurringServicePeriodMutations';
import {
  restoreSkippedRecurringServicePeriod,
  skipOrDeferRecurringServicePeriod,
} from '@alga-psa/shared/billingClients/skipOrDeferRecurringServicePeriod';
import {
  getRecurringServicePeriodDisplayState,
} from '@alga-psa/shared/billingClients/recurringServicePeriodDisplayState';
import {
  getRecurringServicePeriodGovernanceRequirement,
  listRecurringServicePeriodGovernanceRequirements,
} from '@alga-psa/shared/billingClients/recurringServicePeriodGovernance';
import {
  type IRecurringServicePeriodRegenerationPlan,
  regenerateRecurringServicePeriods,
} from '@alga-psa/shared/billingClients/regenerateRecurringServicePeriods';
import {
  parseRecurringServicePeriodScheduleKey,
  type ParsedRecurringServicePeriodScheduleKey,
} from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import { getClientBillingCycleAnchor } from '@shared/billingClients/billingSchedule';
import { backfillRecurringServicePeriods } from '@shared/billingClients/backfillRecurringServicePeriods';
import { materializeClientCadenceServicePeriods } from '@shared/billingClients/materializeClientCadenceServicePeriods';
import { materializeContractCadenceServicePeriods } from '@shared/billingClients/materializeContractCadenceServicePeriods';
import {
  getTenantLocalToday,
  repairAllClientCadenceServicePeriodsForTenant,
  type RepairAllClientCadenceServicePeriodsSummary,
} from '@alga-psa/shared/billingClients';

import {
  billedHistoryBefore,
  loadClientCadenceLineRules,
  resolveClientCadenceObligationStart,
} from '@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration';
import { assignmentEndExclusive } from '@alga-psa/shared/billingClients/assignmentEndBoundary';
import { clipRecurringCandidatesToObligationBounds } from '@alga-psa/shared/billingClients/clipRecurringCandidatesToObligationBounds';

const RECURRING_SERVICE_PERIOD_PERMISSION_RESOURCE = 'billing.recurring_service_periods';
const recurringServicePeriodRecordIdFactory = () => uuidv4();
type SupportedContractCadenceBillingCycle = 'monthly' | 'quarterly' | 'semi-annually' | 'annually';

type DbRecordRow = {
  record_id: string;
  tenant: string;
  schedule_key: string;
  period_key: string;
  revision: number | string;
  obligation_id: string;
  charge_family: RecurringChargeFamily;
  cadence_owner: IRecurringServicePeriodRecord['cadenceOwner'];
  due_position: IRecurringServicePeriodRecord['duePosition'];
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

type ObligationContextRow = {
  client_id: string | null;
  client_name: string | null;
  contract_id: string | null;
  contract_name: string | null;
  contract_line_id: string | null;
  contract_line_name: string | null;
  is_system_managed_default: boolean;
};

type LiveScheduleContextRow = ObligationContextRow & {
  contract_line_type: string | null;
  cadence_owner: 'client' | 'contract' | null;
  billing_frequency: string | null;
  billing_timing: 'advance' | 'arrears' | null;
  assignment_start_date: unknown;
  assignment_end_date: unknown;
  /** contract_line_prepaid_blocks.issue_mode (null when the line has no block config). */
  prepaid_block_issue_mode: string | null;
};

/**
 * The line stream a schedule belongs to. Schedule keys carry the due position,
 * and a line's streams never share one (an arrears-only Hourly line's block fee
 * is the only advance stream), so the due position selects the stream.
 */
function streamForSchedule(
  context: LiveScheduleContextRow,
  duePosition: string,
): LineRecurringStream | null {
  return contractLineRecurringStreams(
    context,
    { issue_mode: context.prepaid_block_issue_mode },
  ).find((entry) => entry.duePosition === duePosition) ?? null;
}

export interface RecurringServicePeriodManagementRow {
  record: IRecurringServicePeriodRecord;
  displayState: ReturnType<typeof getRecurringServicePeriodDisplayState>;
  governance: IRecurringServicePeriodGovernanceRequirement[];
  clientId: string | null;
  clientName: string | null;
  contractId: string | null;
  contractName: string | null;
  contractLineId: string | null;
  contractLineName: string | null;
}

export interface RecurringServicePeriodManagementSummary {
  totalRows: number;
  exceptionRows: number;
  generatedRows: number;
  editedRows: number;
  skippedRows: number;
  lockedRows: number;
  billedRows: number;
  supersededRows: number;
  archivedRows: number;
}

export interface RecurringServicePeriodManagementView {
  scheduleKey: string;
  obligationId: string;
  cadenceOwner: IRecurringServicePeriodRecord['cadenceOwner'];
  duePosition: IRecurringServicePeriodRecord['duePosition'];
  chargeFamily: RecurringChargeFamily;
  clientId: string | null;
  clientName: string | null;
  contractId: string | null;
  contractName: string | null;
  contractLineId: string | null;
  contractLineName: string | null;
  status: 'ready' | 'repair_required';
  /** Whether the caller has `billing.recurring_service_periods:manage_future` (present on ready views). */
  canManageFuture?: boolean;
  /** Tenant's current local calendar date (`YYYY-MM-DD`, present on ready views) for ended-period checks. */
  tenantToday?: ISO8601String;
  summary: RecurringServicePeriodManagementSummary;
  rows: RecurringServicePeriodManagementRow[];
}

export interface SkipRecurringServicePeriodResult {
  supersededRecord: IRecurringServicePeriodRecord;
  skippedRecord: IRecurringServicePeriodRecord;
}

export interface RestoreRecurringServicePeriodResult {
  supersededRecord: IRecurringServicePeriodRecord;
  restoredRecord: IRecurringServicePeriodRecord;
}

export interface RepairRecurringServicePeriodMaterializationResult {
  scheduleKey: string;
  repairedAt: string;
  historicalBoundaryEnd: string | null;
  skippedHistoricalCandidates: number;
  backfilledRows: number;
  realignedRows: number;
  supersededRows: number;
  activeRows: number;
}

export interface RecurringServicePeriodScheduleSummary {
  scheduleKey: string;
  cadenceOwner: IRecurringServicePeriodRecord['cadenceOwner'];
  duePosition: IRecurringServicePeriodRecord['duePosition'];
  obligationId: string;
  clientName: string | null;
  contractName: string | null;
  contractLineName: string | null;
  latestInvoiceWindowEnd: string | null;
}

export interface PreviewRecurringServicePeriodRegenerationInput {
  existingRecords: IRecurringServicePeriodRecord[];
  candidateRecords: IRecurringServicePeriodRecord[];
  regeneratedAt: string;
  sourceRuleVersion: string;
  sourceRunKey: string;
}

export interface PreviewRecurringServicePeriodInvoiceLinkageRepairInput {
  record: IRecurringServicePeriodRecord;
  invoiceLinkage: IRecurringServicePeriodInvoiceLinkage;
  repairedAt: string;
  sourceRuleVersion: string;
  sourceRunKey?: string | null;
}

function isExceptionRow(record: IRecurringServicePeriodRecord) {
  return record.lifecycleState === 'edited'
    || record.lifecycleState === 'skipped'
    || record.lifecycleState === 'locked';
}

function normalizeTimestampValue(value: unknown): string | null {
  if (value == null) {
    return null;
  }

  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  try {
    return new Date(value as string | number).toISOString();
  } catch (_error) {
    return null;
  }
}

function normalizeDateOnlyValue(value: unknown): string | null {
  const normalizedTimestamp = normalizeTimestampValue(value);
  return normalizedTimestamp ? normalizedTimestamp.slice(0, 10) : null;
}

function normalizeUtcMidnightDateValue(value: unknown): ISO8601String | null {
  if (value == null) {
    return null;
  }

  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return `${value}T00:00:00Z` as ISO8601String;
    }

    try {
      return ensureUtcMidnightIsoDate(value);
    } catch (_error) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) {
        return `${parsed.toISOString().slice(0, 10)}T00:00:00Z` as ISO8601String;
      }
      throw _error;
    }
  }

  if (value instanceof Date) {
    return `${value.toISOString().slice(0, 10)}T00:00:00Z` as ISO8601String;
  }

  const parsed = new Date(String(value));
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.toISOString().slice(0, 10)}T00:00:00Z` as ISO8601String;
  }

  return ensureUtcMidnightIsoDate(String(value));
}

function mapRecurringServicePeriodRowToRecord(row: DbRecordRow): IRecurringServicePeriodRecord {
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

function buildManagementSummary(
  rows: RecurringServicePeriodManagementRow[],
): RecurringServicePeriodManagementSummary {
  return rows.reduce<RecurringServicePeriodManagementSummary>(
    (summary, row) => {
      summary.totalRows += 1;
      if (isExceptionRow(row.record)) {
        summary.exceptionRows += 1;
      }

      switch (row.record.lifecycleState) {
        case 'generated':
          summary.generatedRows += 1;
          break;
        case 'edited':
          summary.editedRows += 1;
          break;
        case 'skipped':
          summary.skippedRows += 1;
          break;
        case 'locked':
          summary.lockedRows += 1;
          break;
        case 'billed':
          summary.billedRows += 1;
          break;
        case 'superseded':
          summary.supersededRows += 1;
          break;
        case 'archived':
          summary.archivedRows += 1;
          break;
      }

      return summary;
    },
    {
      totalRows: 0,
      exceptionRows: 0,
      generatedRows: 0,
      editedRows: 0,
      skippedRows: 0,
      lockedRows: 0,
      billedRows: 0,
      supersededRows: 0,
      archivedRows: 0,
    },
  );
}

function buildEmptyManagementSummary(): RecurringServicePeriodManagementSummary {
  return {
    totalRows: 0,
    exceptionRows: 0,
    generatedRows: 0,
    editedRows: 0,
    skippedRows: 0,
    lockedRows: 0,
    billedRows: 0,
    supersededRows: 0,
    archivedRows: 0,
  };
}

function canonicalizeScheduleKeyInput(scheduleKey: string): string {
  const trimmed = scheduleKey.trim();
  return parseRecurringServicePeriodScheduleKey(trimmed)?.scheduleKey ?? trimmed;
}

function compareIsoDateOnly(left: ISO8601String, right: ISO8601String) {
  return left.slice(0, 10).localeCompare(right.slice(0, 10));
}

function maxIsoDateOnly(left: ISO8601String, right: ISO8601String) {
  return compareIsoDateOnly(left, right) >= 0 ? left : right;
}

function normalizeContractCadenceBillingCycle(value: string | null): SupportedContractCadenceBillingCycle | null {
  return normalizeCadenceBillingCycle(value) as SupportedContractCadenceBillingCycle | null;
}

function buildScheduleSourceRuleVersion(
  billingCycle: BillingCycleType,
  anchor: Awaited<ReturnType<typeof getClientBillingCycleAnchor>>['anchor'],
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

async function loadObligationContext(input: {
  trx: any;
  tenant: string;
  obligationId: string;
}): Promise<ObligationContextRow> {
  const { trx, tenant, obligationId } = input;

  const db = tenantDb(trx, tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id');

  const row = await query
    .where('cl.contract_line_id', obligationId)
    .first(
      'c.client_id as client_id',
      'c.client_name as client_name',
      'ct.contract_id as contract_id',
      'ct.contract_name as contract_name',
      'cl.contract_line_id as contract_line_id',
      'cl.contract_line_name as contract_line_name',
      'ct.is_system_managed_default as is_system_managed_default',
    ) as ObligationContextRow | undefined;

  return {
    client_id: row?.client_id ?? null,
    client_name: row?.client_name ?? null,
    contract_id: row?.contract_id ?? null,
    contract_name: row?.contract_name ?? null,
    contract_line_id: row?.contract_line_id ?? null,
    contract_line_name: row?.contract_line_name ?? null,
    is_system_managed_default: row?.is_system_managed_default === true,
  };
}

async function loadLiveScheduleContext(input: {
  trx: any;
  tenant: string;
  obligationId: string;
}): Promise<LiveScheduleContextRow> {
  const { trx, tenant, obligationId } = input;

  const db = tenantDb(trx, tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id');
  db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id', {
    type: 'left',
    on(join) {
      join.andOn('cc.is_active', '=', trx.raw('?', [true]));
    },
  });
  db.tenantJoin(query, 'contract_line_prepaid_blocks as pb', 'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });

  const row = await query
    .where('cl.contract_line_id', obligationId)
    .first(
      'c.client_id as client_id',
      'c.client_name as client_name',
      'ct.contract_id as contract_id',
      'ct.contract_name as contract_name',
      'cl.contract_line_id as contract_line_id',
      'cl.contract_line_name as contract_line_name',
      'ct.is_system_managed_default as is_system_managed_default',
      'cl.contract_line_type as contract_line_type',
      'cl.cadence_owner as cadence_owner',
      'cl.billing_frequency as billing_frequency',
      'cl.billing_timing as billing_timing',
      'cc.start_date as assignment_start_date',
      'cc.end_date as assignment_end_date',
      'pb.issue_mode as prepaid_block_issue_mode',
    ) as LiveScheduleContextRow | undefined;

  return {
    client_id: row?.client_id ?? null,
    client_name: row?.client_name ?? null,
    contract_id: row?.contract_id ?? null,
    contract_name: row?.contract_name ?? null,
    contract_line_id: row?.contract_line_id ?? null,
    contract_line_name: row?.contract_line_name ?? null,
    is_system_managed_default: row?.is_system_managed_default === true,
    contract_line_type: row?.contract_line_type ?? null,
    cadence_owner: row?.cadence_owner ?? null,
    billing_frequency: row?.billing_frequency ?? null,
    billing_timing: row?.billing_timing
      ? resolveEffectiveBillingTiming(row.contract_line_type, row.billing_timing)
      : null,
    assignment_start_date: row?.assignment_start_date ?? null,
    assignment_end_date: row?.assignment_end_date ?? null,
    prepaid_block_issue_mode: row?.prepaid_block_issue_mode ?? null,
  };
}

async function loadScheduleRows(input: {
  trx: any;
  tenant: string;
  scheduleKey: string;
}): Promise<DbRecordRow[]> {
  const { trx, tenant, scheduleKey } = input;

  return tenantDb(trx, tenant).table('recurring_service_periods')
    .where({ schedule_key: scheduleKey })
    .select([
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
    ])
    .orderBy('service_period_start', 'asc')
    .orderBy('revision', 'asc') as unknown as Promise<DbRecordRow[]>;
}

async function persistRecurringServicePeriodRepair(
  trx: any,
  params: {
    tenant: string;
    recordsToSupersede: IRecurringServicePeriodRecord[];
    recordsToInsert: IRecurringServicePeriodRecord[];
  },
) {
  if (params.recordsToSupersede.length === 0 && params.recordsToInsert.length === 0) return;
  await lockTenantBilling(trx, params.tenant);
  for (const record of params.recordsToSupersede) {
    await tenantDb(trx, params.tenant).table('recurring_service_periods')
      .where({ record_id: record.recordId })
      .update({
        lifecycle_state: record.lifecycleState,
        updated_at: record.updatedAt,
      });
  }

  if (params.recordsToInsert.length > 0) {
    await tenantDb(trx, params.tenant).table('recurring_service_periods').insert(
      params.recordsToInsert.map(serializeRecurringServicePeriodRecord),
    );
  }
}

async function repairScheduleMaterialization(input: {
  trx: any;
  tenant: string;
  schedule: ParsedRecurringServicePeriodScheduleKey;
  context: LiveScheduleContextRow;
  existingRecords: IRecurringServicePeriodRecord[];
}): Promise<RepairRecurringServicePeriodMaterializationResult> {
  const { trx, tenant, schedule, context, existingRecords } = input;
  const repairedAt = new Date().toISOString();
  const scheduleStream = streamForSchedule(context, schedule.duePosition);
  const chargeFamily = (scheduleStream ?? contractLineOwnStream(context)).family;

  if (!context.contract_line_id) {
    throw new Error(`Recurring obligation ${schedule.obligationId} no longer exists.`);
  }

  if (schedule.cadenceOwner === 'contract') {
    const assignmentStart =
      normalizeUtcMidnightDateValue(context.assignment_start_date)
      ?? ensureUtcMidnightIsoDate(repairedAt);
    const assignmentEnd = normalizeUtcMidnightDateValue(
      assignmentEndExclusive(normalizeUtcMidnightDateValue(context.assignment_end_date)),
    );
    const billingCycle = normalizeContractCadenceBillingCycle(context.billing_frequency);
    if (!billingCycle || !context.billing_timing || !scheduleStream) {
      throw new Error('The live contract line no longer matches the requested recurring schedule.');
    }

    if (assignmentEnd && compareIsoDateOnly(assignmentEnd, assignmentStart) <= 0) {
      return {
        scheduleKey: schedule.scheduleKey,
        repairedAt,
        historicalBoundaryEnd: null,
        skippedHistoricalCandidates: 0,
        backfilledRows: 0,
        realignedRows: 0,
        supersededRows: 0,
        activeRows: 0,
      };
    }

    const sourceRuleVersion = [
      'contract_cadence',
      `billing_cycle:${billingCycle}`,
      `anchor:${assignmentStart.slice(0, 10)}`,
      `due:${schedule.duePosition}`,
    ].join('|');
    const sourceRunKey = `operator-repair:${schedule.scheduleKey}:${repairedAt}`;
    const billedBoundaryEnd = existingRecords
      .filter((record) => record.lifecycleState === 'billed' || record.invoiceLinkage != null)
      .map((record) => record.servicePeriod.end)
      .sort((left, right) => compareIsoDateOnly(right, left))[0] ?? null;
    const regenerationStart = billedBoundaryEnd
      ? maxIsoDateOnly(assignmentStart, billedBoundaryEnd)
      : assignmentStart;

    const materialized = materializeContractCadenceServicePeriods({
      asOf: regenerationStart,
      materializedAt: repairedAt,
      billingCycle,
      anchorDate: assignmentStart,
      sourceObligation: {
        tenant,
        obligationId: context.contract_line_id,
        chargeFamily,
      },
      duePosition: schedule.duePosition,
      sourceRuleVersion,
      sourceRunKey,
      recordIdFactory: recurringServicePeriodRecordIdFactory,
    });
    const candidateRecords = clipRecurringCandidatesToObligationBounds(
      materialized.records,
      assignmentStart,
      assignmentEnd,
    );

    const repairPlan = backfillRecurringServicePeriods({
      candidateRecords,
      existingRecords,
      backfilledAt: repairedAt,
      sourceRuleVersion,
      sourceRunKey,
      legacyBilledThroughEnd: billedBoundaryEnd,
      regenerationReasonCode: 'source_rule_changed',
      recordIdFactory: recurringServicePeriodRecordIdFactory,
    });

    await persistRecurringServicePeriodRepair(trx, {
      tenant,
      recordsToSupersede: repairPlan.supersededRecords,
      recordsToInsert: [
        ...repairPlan.backfilledRecords,
        ...repairPlan.realignedRecords,
      ],
    });

    return {
      scheduleKey: schedule.scheduleKey,
      repairedAt,
      historicalBoundaryEnd: repairPlan.historicalBoundaryEnd,
      skippedHistoricalCandidates: repairPlan.skippedHistoricalCandidates.length,
      backfilledRows: repairPlan.backfilledRecords.length,
      realignedRows: repairPlan.realignedRecords.length,
      supersededRows: repairPlan.supersededRecords.length,
      activeRows: repairPlan.activeRecords.length,
    };
  }

  if (!context.client_id) {
    throw new Error('The client cadence source for this schedule could not be resolved.');
  }

  if (!context.billing_timing || !scheduleStream) {
    throw new Error('The live client-cadence obligation no longer matches the requested schedule timing.');
  }

  const lineRules = await loadClientCadenceLineRules(trx, {
    tenant,
    clientId: context.client_id,
    clientSchedule: await getClientBillingCycleAnchor(trx, tenant, context.client_id),
  });
  const billingSchedule = lineRules.scheduleFor(context.contract_line_id);
  // The line's CONTRACT boundary: a line added to an already-billed contract
  // starts after that contract's ledger, while another contract's invoices do
  // not suppress a new contract's first period (same rule as regeneration and
  // gap discovery).
  const billedBoundaryEnd = context.contract_id
    ? lineRules.billedBoundaryFor({
        contractLineId: context.contract_line_id,
        contractId: context.contract_id,
      })
    : null;
  const obligationStart =
    normalizeUtcMidnightDateValue(context.assignment_start_date)
    ?? ensureUtcMidnightIsoDate(repairedAt);
  // Resolve from current tenant data even when the caller followed a stale gap.
  const regenerationStart = resolveClientCadenceObligationStart({
    assignmentStart: obligationStart,
    billedBoundaryEnd,
    fallbackStart: repairedAt,
  });
  const obligationEnd = normalizeUtcMidnightDateValue(
    assignmentEndExclusive(normalizeUtcMidnightDateValue(context.assignment_end_date)),
  );

  if (obligationEnd && compareIsoDateOnly(obligationEnd, regenerationStart) <= 0) {
    return {
      scheduleKey: schedule.scheduleKey,
      repairedAt,
      historicalBoundaryEnd: billedBoundaryEnd,
      skippedHistoricalCandidates: 0,
      backfilledRows: 0,
      realignedRows: 0,
      supersededRows: 0,
      activeRows: existingRecords.length,
    };
  }

  const sourceRuleVersion = buildScheduleSourceRuleVersion(
    billingSchedule.billingCycle,
    billingSchedule.anchor,
  );
  const sourceRunKey = `operator-repair:${schedule.scheduleKey}:${repairedAt}`;
  const materialized = materializeClientCadenceServicePeriods({
    asOf: regenerationStart,
    materializedAt: repairedAt,
    billingCycle: billingSchedule.billingCycle,
    sourceObligation: {
      tenant,
      obligationId: context.contract_line_id,
      chargeFamily,
    },
    duePosition: schedule.duePosition,
    sourceRuleVersion,
    sourceRunKey,
    anchorSettings: billingSchedule.anchor,
    historicalCycles: billedHistoryBefore(regenerationStart, billedBoundaryEnd),
    recordIdFactory: recurringServicePeriodRecordIdFactory,
  });
  const candidateRecords = clipRecurringCandidatesToObligationBounds(
    materialized.records,
    obligationStart,
    obligationEnd,
  );
  const repairPlan = backfillRecurringServicePeriods({
    candidateRecords,
    existingRecords,
    candidateCoverageEnd: materialized.generationRangeEnd,
    backfilledAt: repairedAt,
    sourceRuleVersion,
    sourceRunKey,
    legacyBilledThroughEnd: billedBoundaryEnd,
    regenerationReasonCode: 'billing_schedule_changed',
    recordIdFactory: recurringServicePeriodRecordIdFactory,
  });

  await persistRecurringServicePeriodRepair(trx, {
    tenant,
    recordsToSupersede: repairPlan.supersededRecords,
    recordsToInsert: [
      ...repairPlan.backfilledRecords,
      ...repairPlan.realignedRecords,
    ],
  });

  return {
    scheduleKey: schedule.scheduleKey,
    repairedAt,
    historicalBoundaryEnd: repairPlan.historicalBoundaryEnd,
    skippedHistoricalCandidates: repairPlan.skippedHistoricalCandidates.length,
    backfilledRows: repairPlan.backfilledRecords.length,
    realignedRows: repairPlan.realignedRecords.length,
    supersededRows: repairPlan.supersededRecords.length,
    activeRows: repairPlan.activeRecords.length,
  };
}

function previewRecurringServicePeriodInvoiceLinkageRepairResult(
  input: PreviewRecurringServicePeriodInvoiceLinkageRepairInput,
) {
  const governance = getRecurringServicePeriodGovernanceRequirement(
    input.record,
    'invoice_linkage_repair',
  );

  if (!governance.allowed) {
    throw new Error(governance.reason);
  }

  return {
    ...input.record,
    lifecycleState: 'billed' as const,
    invoiceLinkage: input.invoiceLinkage,
    provenance: {
      kind: 'repair' as const,
      sourceRuleVersion: input.sourceRuleVersion,
      reasonCode: 'invoice_linkage_repair' as const,
      sourceRunKey: input.sourceRunKey ?? null,
      supersedesRecordId: input.record.recordId,
    },
    updatedAt: input.repairedAt,
  };
}

async function requireRecurringServicePeriodPermission(
  user: unknown,
  action: 'view' | 'manage_future' | 'regenerate' | 'correct_history',
  message: string,
): Promise<ActionPermissionError | null> {
  if (!await hasPermission(user as any, RECURRING_SERVICE_PERIOD_PERMISSION_RESOURCE, action)) {
    return permissionError(message);
  }

  return null;
}

export const getRecurringServicePeriodManagementView = withAuth(async (
  user,
  { tenant },
  scheduleKey: string,
): Promise<RecurringServicePeriodManagementView | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'view',
    'Permission denied: Cannot view recurring service periods',
  );
  if (denied) {
    return denied;
  }

  // Legacy 6-segment keys (bookmarked deep links) are canonicalized at the input boundary.
  const normalizedScheduleKey = canonicalizeScheduleKeyInput(scheduleKey);
  if (!normalizedScheduleKey) {
    return permissionError('A schedule key is required to inspect recurring service periods.', 'msp/billing:errors.recurringServicePeriod.scheduleKeyRequiredInspect');
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: any) => {
    const baseRows = await loadScheduleRows({
      trx,
      tenant,
      scheduleKey: normalizedScheduleKey,
    });

    if (baseRows.length === 0) {
      const parsedScheduleKey = parseRecurringServicePeriodScheduleKey(normalizedScheduleKey);
      if (!parsedScheduleKey) {
        throw new Error(`No recurring service periods found for schedule ${normalizedScheduleKey}.`);
      }
      if (parsedScheduleKey.tenant !== tenant) {
        throw new Error(`Schedule ${normalizedScheduleKey} does not belong to tenant ${tenant}.`);
      }

      const context = await loadLiveScheduleContext({
        trx,
        tenant,
        obligationId: parsedScheduleKey.obligationId,
      });
      if (context.is_system_managed_default) {
        throw new Error(
          'System-managed default contracts are attribution-only and cannot be managed in recurring service period admin tools.',
        );
      }
      if (!context.contract_line_id) {
        throw new Error(`No recurring service periods found for schedule ${normalizedScheduleKey}.`);
      }

      return {
        scheduleKey: normalizedScheduleKey,
        obligationId: parsedScheduleKey.obligationId,
        cadenceOwner: parsedScheduleKey.cadenceOwner,
        duePosition: parsedScheduleKey.duePosition,
        chargeFamily: (streamForSchedule(context, parsedScheduleKey.duePosition) ?? contractLineOwnStream(context)).family,
        clientId: context.client_id,
        clientName: context.client_name,
        contractId: context.contract_id,
        contractName: context.contract_name,
        contractLineId: context.contract_line_id,
        contractLineName: context.contract_line_name,
        status: 'repair_required',
        summary: buildEmptyManagementSummary(),
        rows: [],
      } satisfies RecurringServicePeriodManagementView;
    }

    const firstRow = baseRows[0]!;
    const context = await loadObligationContext({
      trx,
      tenant,
      obligationId: firstRow.obligation_id,
    });
    if (context.is_system_managed_default) {
      throw new Error(
        'System-managed default contracts are attribution-only and cannot be managed in recurring service period admin tools.',
      );
    }

    const rows = baseRows.map((row: DbRecordRow) => {
      const record = mapRecurringServicePeriodRowToRecord(row);
      return {
        record,
        displayState: getRecurringServicePeriodDisplayState(record),
        governance: listRecurringServicePeriodGovernanceRequirements(record),
        clientId: context.client_id,
        clientName: context.client_name,
        contractId: context.contract_id,
        contractName: context.contract_name,
        contractLineId: context.contract_line_id,
        contractLineName: context.contract_line_name,
      } satisfies RecurringServicePeriodManagementRow;
    });

    const canManageFuture = await hasPermission(
      user as any,
      RECURRING_SERVICE_PERIOD_PERMISSION_RESOURCE,
      'manage_future',
      trx,
    );
    const tenantToday = await getTenantLocalToday(trx, tenant);

    return {
      scheduleKey: normalizedScheduleKey,
      obligationId: firstRow.obligation_id,
      cadenceOwner: firstRow.cadence_owner,
      duePosition: firstRow.due_position,
      chargeFamily: firstRow.charge_family,
      clientId: context.client_id,
      clientName: context.client_name,
      contractId: context.contract_id,
      contractName: context.contract_name,
      contractLineId: context.contract_line_id,
      contractLineName: context.contract_line_name,
      status: 'ready',
      canManageFuture,
      tenantToday,
      summary: buildManagementSummary(rows),
      rows,
    } satisfies RecurringServicePeriodManagementView;
  });
});

export const repairMissingRecurringServicePeriods = withAuth(async (
  user,
  { tenant },
  scheduleKey: string,
): Promise<RepairRecurringServicePeriodMaterializationResult | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'regenerate',
    'Permission denied: Cannot repair recurring service periods',
  );
  if (denied) {
    return denied;
  }

  // Legacy 6-segment keys (bookmarked deep links) are canonicalized at the input boundary.
  const normalizedScheduleKey = canonicalizeScheduleKeyInput(scheduleKey);
  if (!normalizedScheduleKey) {
    return permissionError('A schedule key is required to repair recurring service periods.', 'msp/billing:errors.recurringServicePeriod.scheduleKeyRequiredRepair');
  }

  const parsedScheduleKey = parseRecurringServicePeriodScheduleKey(normalizedScheduleKey);
  if (!parsedScheduleKey) {
    throw new Error(`Schedule key ${normalizedScheduleKey} is not a supported recurring service-period schedule.`);
  }
  if (parsedScheduleKey.tenant !== tenant) {
    throw new Error(`Schedule ${normalizedScheduleKey} does not belong to tenant ${tenant}.`);
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: any) => {
    const context = await loadLiveScheduleContext({
      trx,
      tenant,
      obligationId: parsedScheduleKey.obligationId,
    });
    if (context.is_system_managed_default) {
      throw new Error(
        'System-managed default contracts are attribution-only and cannot be repaired in recurring service period admin tools.',
      );
    }

    const existingRecords = (await loadScheduleRows({
      trx,
      tenant,
      scheduleKey: normalizedScheduleKey,
    })).map(mapRecurringServicePeriodRowToRecord);

    return repairScheduleMaterialization({
      trx,
      tenant,
      schedule: parsedScheduleKey,
      context,
      existingRecords,
    });
  });
});

export const listRecurringServicePeriodScheduleSummaries = withAuth(async (
  user,
  { tenant },
  limit: number = 50,
): Promise<RecurringServicePeriodScheduleSummary[] | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'view',
    'Permission denied: Cannot view recurring service periods',
  );
  if (denied) {
    return denied;
  }

  const normalizedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 200) : 50;
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, tenant);
    const query = db.table('recurring_service_periods as rsp');
    db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id', { type: 'left' });
    db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id', { type: 'left' });
    db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id', { type: 'left' });

    const rows = await query
      .whereNotIn('rsp.lifecycle_state', ['superseded', 'archived'])
      .where((builder: any) =>
        builder.whereNull('ct.is_system_managed_default').orWhere('ct.is_system_managed_default', false),
      )
      .whereNotNull('c.client_name')
      .whereNotNull('ct.contract_name')
      .whereNotNull('cl.contract_line_name')
      .groupBy([
        'rsp.schedule_key',
        'rsp.cadence_owner',
        'rsp.due_position',
        'rsp.obligation_id',
        'c.client_name',
        'ct.contract_name',
        'cl.contract_line_name',
      ])
      .select(
        'rsp.schedule_key',
        'rsp.cadence_owner',
        'rsp.due_position',
        'rsp.obligation_id',
        'c.client_name',
        'ct.contract_name',
        'cl.contract_line_name',
      )
      .max('rsp.invoice_window_end as latest_invoice_window_end')
      .orderBy('latest_invoice_window_end', 'desc')
      .limit(normalizedLimit);

    return rows.map((row: any) => ({
      scheduleKey: row.schedule_key,
      cadenceOwner: row.cadence_owner,
      duePosition: row.due_position,
      obligationId: row.obligation_id,
      clientName: row.client_name ?? null,
      contractName: row.contract_name ?? null,
      contractLineName: row.contract_line_name ?? null,
      latestInvoiceWindowEnd: normalizeDateOnlyValue(row.latest_invoice_window_end),
    }));
  });
});

export const previewRecurringServicePeriodRegeneration = withAuth(async (
  user,
  _ctx,
  input: PreviewRecurringServicePeriodRegenerationInput,
): Promise<IRecurringServicePeriodRegenerationPlan | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'regenerate',
    'Permission denied: Cannot regenerate recurring service periods',
  );
  if (denied) {
    return denied;
  }

  return regenerateRecurringServicePeriods(input);
});

export const previewRecurringServicePeriodInvoiceLinkageRepair = withAuth(async (
  user,
  _ctx,
  input: PreviewRecurringServicePeriodInvoiceLinkageRepairInput,
): Promise<IRecurringServicePeriodRecord | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'correct_history',
    'Permission denied: Cannot repair recurring service period history',
  );
  if (denied) {
    return denied;
  }

  return previewRecurringServicePeriodInvoiceLinkageRepairResult(input);
});

export const skipRecurringServicePeriod = withAuth(async (
  user,
  { tenant },
  recordId: string,
  note?: string,
): Promise<SkipRecurringServicePeriodResult | ActionMessageError | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'manage_future',
    'Permission denied: Cannot manage recurring service periods',
  );
  if (denied) {
    return denied;
  }

  const normalizedRecordId = typeof recordId === 'string' ? recordId.trim() : '';
  if (!normalizedRecordId) {
    return actionError('A service period record ID is required to skip a period.');
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: any) => {
    await lockTenantBilling(trx, tenant);

    const row = await tenantDb(trx, tenant)
      .table('recurring_service_periods')
      .where({ record_id: normalizedRecordId })
      .first([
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
      ]) as DbRecordRow | undefined;

    if (!row) {
      return actionError('Recurring service period not found.');
    }

    const record = mapRecurringServicePeriodRowToRecord(row);
    const permission = evaluateRecurringServicePeriodMutationPermission(record, 'skip');
    if (!permission.allowed) {
      return actionError(permission.reason);
    }
    if (record.lifecycleState === 'skipped') {
      return actionError('This service period is already skipped.');
    }

    const chargeFamily = record.sourceObligation.chargeFamily;
    if (chargeFamily !== 'hourly' && chargeFamily !== 'usage') {
      return actionError(
        'Only hourly and usage-based service periods can be skipped as empty.',
        'msp/invoicing:automaticInvoices.skip.errors.unsupportedChargeFamily',
      );
    }

    const activityStart = (record.activityWindow?.start ?? record.servicePeriod.start) as ISO8601String;
    const activityEndExclusive = (record.activityWindow?.end ?? record.servicePeriod.end) as ISO8601String;
    const tenantToday = await getTenantLocalToday(trx, tenant);
    if (compareIsoDateOnly(activityEndExclusive, tenantToday) > 0) {
      return actionError(
        'This service period has not ended yet and cannot be skipped until after the period ends.',
        'msp/invoicing:automaticInvoices.skip.errors.periodNotEnded',
      );
    }

    const context = await loadObligationContext({
      trx,
      tenant,
      obligationId: record.sourceObligation.obligationId,
    });
    if (!context.client_id) {
      return actionError(
        'The client for this service period could not be resolved, so billable activity cannot be verified.',
        'msp/invoicing:automaticInvoices.skip.errors.clientUnresolved',
      );
    }

    const probeResult = await probeRecurringBillableActivity(
      trx,
      tenant,
      [
        {
          targetKey: record.recordId,
          clientId: context.client_id,
          contractLineId: record.sourceObligation.obligationId,
          probeHourly: true,
          probeUsage: true,
          servicePeriodStart: activityStart,
          servicePeriodEndExclusive: activityEndExclusive,
        },
      ],
      { checkUnapprovedHourlyTime: true },
    );
    const outcome = probeResult.get(record.recordId);
    if (outcome === 'billable_activity') {
      return actionError(
        'This service period now has approved billable activity and cannot be skipped. Refresh and review the period before invoicing.',
        'msp/invoicing:automaticInvoices.skip.errors.hasBillableActivity',
      );
    }
    if (outcome === 'unapproved_billable_time') {
      return actionError(
        'This service period has unapproved billable time and cannot be skipped. Approve or review the pending time entries first.',
        'msp/invoicing:automaticInvoices.skip.errors.hasUnapprovedBillableTime',
      );
    }
    if (outcome === 'usage_records_missing') {
      return actionError(
        'This usage service period has unreported services and cannot be skipped as empty. Record usage (or an explicit zero-usage entry) for this period instead.',
        'msp/invoicing:automaticInvoices.skip.errors.usageRecordsMissing',
      );
    }
    if (outcome === 'attribution_excluded') {
      return actionError(
        'This usage service period has unassigned usage shared across multiple contract lines and cannot be skipped. Resolve contract-line attribution for those usage records instead.',
        'msp/invoicing:automaticInvoices.skip.errors.usageAttributionExcluded',
      );
    }
    if (outcome === 'already_invoiced') {
      return actionError(
        'This usage service period already has invoiced usage records and cannot be skipped. Refresh and review the period.',
        'msp/invoicing:automaticInvoices.skip.errors.usageAlreadyInvoiced',
      );
    }
    if (outcome !== 'no_billable_activity') {
      return actionError(
        'Billable activity for this service period could not be verified, so it cannot be skipped. Refresh and try again.',
        'msp/invoicing:automaticInvoices.skip.errors.failed',
      );
    }

    const editedAt = new Date().toISOString();
    const { supersededRecord, editedRecord } = skipOrDeferRecurringServicePeriod({
      record,
      operation: 'skip',
      editedAt,
      sourceRuleVersion: record.provenance.sourceRuleVersion,
      sourceRunKey: `operator-skip:${record.recordId}:${editedAt}`,
      recordIdFactory: recurringServicePeriodRecordIdFactory,
    });

    const trimmedNote = typeof note === 'string' ? note.trim() : '';
    const skippedRecord: IRecurringServicePeriodRecord = trimmedNote
      ? {
          ...editedRecord,
          timingMetadata: {
            ...(editedRecord.timingMetadata ?? {}),
            skipNote: trimmedNote,
          },
        }
      : editedRecord;

    await persistRecurringServicePeriodRepair(trx, {
      tenant,
      recordsToSupersede: [supersededRecord],
      recordsToInsert: [skippedRecord],
    });

    return {
      supersededRecord,
      skippedRecord,
    };
  });
});

export const restoreRecurringServicePeriod = withAuth(async (
  user,
  { tenant },
  recordId: string,
): Promise<RestoreRecurringServicePeriodResult | ActionMessageError | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'manage_future',
    'Permission denied: Cannot manage recurring service periods',
  );
  if (denied) {
    return denied;
  }

  const normalizedRecordId = typeof recordId === 'string' ? recordId.trim() : '';
  if (!normalizedRecordId) {
    return actionError('A service period record ID is required to restore a period.');
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: any) => {
    await lockTenantBilling(trx, tenant);

    const row = await tenantDb(trx, tenant)
      .table('recurring_service_periods')
      .where({ record_id: normalizedRecordId })
      .first([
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
      ]) as DbRecordRow | undefined;

    if (!row) {
      return actionError('Recurring service period not found.');
    }

    const record = mapRecurringServicePeriodRowToRecord(row);
    if (record.lifecycleState !== 'skipped') {
      return actionError('Only skipped service periods can be restored.');
    }

    const restoredAt = new Date().toISOString();
    const { supersededRecord, restoredRecord } = restoreSkippedRecurringServicePeriod({
      record,
      restoredAt,
      sourceRuleVersion: record.provenance.sourceRuleVersion,
      sourceRunKey: `operator-restore:${record.recordId}:${restoredAt}`,
      recordIdFactory: recurringServicePeriodRecordIdFactory,
    });

    await persistRecurringServicePeriodRepair(trx, {
      tenant,
      recordsToSupersede: [supersededRecord],
      recordsToInsert: [restoredRecord],
    });

    return {
      supersededRecord,
      restoredRecord,
    };
  });
});

/**
 * Heals every drifted client-cadence schedule in the tenant in one pass, so a
 * customer with stale ledgers from a past cadence change does not have to repair
 * each schedule by hand. Reuses the same regeneration as the per-schedule repair,
 * so billed periods are preserved and a clean tenant is a no-op.
 */
export const repairAllRecurringServicePeriodsForTenant = withAuth(async (
  user,
  { tenant },
): Promise<(RepairAllClientCadenceServicePeriodsSummary & { arrearsOnlyLines: ArrearsOnlyLineRepairSummary }) | ActionPermissionError> => {
  const denied = await requireRecurringServicePeriodPermission(
    user,
    'regenerate',
    'Permission denied: Cannot repair recurring service periods',
  );
  if (denied) {
    return denied;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: any) => {
    // Hourly/Usage lines saved as "advance" are repaired first so the client-cadence
    // pass below sees their arrears schedule.
    const arrearsOnlyLines = await repairArrearsOnlyLineSchedulesForTenant(trx, { tenant });
    const summary = await repairAllClientCadenceServicePeriodsForTenant(trx, { tenant });
    return { ...summary, arrearsOnlyLines };
  });
});
