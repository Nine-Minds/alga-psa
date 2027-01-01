/**
 * Makes a skipped service period due again. The one implementation behind both
 * the service-periods tab and the held-period review list.
 *
 * A held or left-unbilled final period of an ended contract gets the same rules
 * on either route: `correct_history`, and a contract and line that are switched
 * on. Its new revision is marked released, so that it is still rebuilt if the
 * contract is extended. Creates no invoice.
 */
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { IRecurringServicePeriodRecord, RecurringChargeFamily } from '@alga-psa/types';
import {
  ENDED_CONTRACT_PERIOD_HELD,
  ENDED_CONTRACT_PERIOD_LEFT_UNBILLED,
  ENDED_CONTRACT_PERIOD_RELEASED,
} from '@alga-psa/shared/billingClients/endedContractHoldReasons';
import { whereLiveRecurringContractLine } from '@alga-psa/shared/billingClients/liveClientCadenceRecurringLine';
import { restoreSkippedRecurringServicePeriod } from '@alga-psa/shared/billingClients/skipOrDeferRecurringServicePeriod';
import { lockTenantBilling } from './billingMutationLock';

export type DbRecordRow = {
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

export function normalizeDateOnlyValue(value: unknown): string | null {
  const normalizedTimestamp = normalizeTimestampValue(value);
  return normalizedTimestamp ? normalizedTimestamp.slice(0, 10) : null;
}

export function mapRecurringServicePeriodRowToRecord(row: DbRecordRow): IRecurringServicePeriodRecord {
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

export function serializeRecurringServicePeriodRecord(record: IRecurringServicePeriodRecord) {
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

export type RestoreSkippedServicePeriodResult =
  | { status: 'not_found' | 'not_skipped' | 'not_held' | 'denied' | 'inactive' }
  | {
      status: 'restored';
      supersededRecord: IRecurringServicePeriodRecord;
      restoredRecord: IRecurringServicePeriodRecord;
    };

export async function restoreSkippedServicePeriod(
  trx: Knex.Transaction,
  tenant: string,
  recordId: string,
  options: {
    may: { ordinary: boolean; endedContract: boolean };
    /** The review list releases held rows and nothing else. */
    onlyHeld?: boolean;
  },
): Promise<RestoreSkippedServicePeriodResult> {
  await lockTenantBilling(trx, tenant);
  const db = tenantDb(trx, tenant);
  const row = await db.table('recurring_service_periods')
    .where({ record_id: recordId })
    .first('*') as DbRecordRow | undefined;
  if (!row) return { status: 'not_found' };

  const record = mapRecurringServicePeriodRowToRecord(row);
  const reason: string | null = row.reason_code ?? null;
  const endedContract = reason === ENDED_CONTRACT_PERIOD_HELD || reason === ENDED_CONTRACT_PERIOD_LEFT_UNBILLED;
  if (options.onlyHeld && reason !== ENDED_CONTRACT_PERIOD_HELD) return { status: 'not_held' };
  if (!(endedContract ? options.may.endedContract : options.may.ordinary)) return { status: 'denied' };
  if (record.lifecycleState !== 'skipped') return { status: 'not_skipped' };

  if (endedContract) {
    const live = db.table('contract_lines as cl');
    db.tenantJoin(live, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
    db.tenantJoin(live, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id');
    whereLiveRecurringContractLine(live, { excludeSystemManagedDefault: false });
    if (!(await live.where('cl.contract_line_id', row.obligation_id).first('cl.contract_line_id'))) {
      return { status: 'inactive' };
    }
  }

  const restoredAt = new Date().toISOString();
  const { supersededRecord, restoredRecord: restored } = restoreSkippedRecurringServicePeriod({
    record,
    restoredAt,
    sourceRuleVersion: record.provenance.sourceRuleVersion,
    sourceRunKey: `operator-restore:${record.recordId}:${restoredAt}`,
    recordIdFactory: () => uuidv4(),
  });
  const restoredRecord: IRecurringServicePeriodRecord = endedContract
    ? {
        ...restored,
        provenance: {
          kind: 'repair',
          reasonCode: ENDED_CONTRACT_PERIOD_RELEASED,
          sourceRuleVersion: record.provenance.sourceRuleVersion,
          sourceRunKey: `operator-restore:${record.recordId}:${restoredAt}`,
          supersedesRecordId: record.recordId,
        },
      }
    : restored;

  await db.table('recurring_service_periods')
    .where({ record_id: supersededRecord.recordId })
    .update({ lifecycle_state: supersededRecord.lifecycleState, updated_at: supersededRecord.updatedAt });
  await db.table('recurring_service_periods')
    .insert(serializeRecurringServicePeriodRecord(restoredRecord));
  return { status: 'restored', supersededRecord, restoredRecord };
}
