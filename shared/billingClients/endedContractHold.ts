/**
 * The held final periods of ended contracts: listing them and recording a
 * person's decision. See `endedContractHoldReasons` for the states.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from './billingMutationLock';
import { toDateOnly } from './contractLineDeactivationGuard';
import {
  ENDED_CONTRACT_PERIOD_HELD,
  ENDED_CONTRACT_PERIOD_LEFT_UNBILLED,
  ENDED_CONTRACT_PERIOD_RELEASED,
} from './endedContractHoldReasons';

export interface HeldEndedContractPeriod {
  recordId: string;
  clientId: string;
  clientName: string;
  contractName: string;
  contractLineId: string;
  contractLineName: string;
  contractLineType: string | null;
  currencyCode: string | null;
  contractEndDate: string;
  /** Covered days, half-open. */
  periodStart: string;
  periodEnd: string;
  invoiceWindowStart: string;
  invoiceWindowEnd: string;
  /** False when the contract or line is switched off: releasing would bill nothing. */
  isLive: boolean;
}

const held = (trx: Knex, tenant: string) =>
  tenantDb(trx, tenant).table('recurring_service_periods as rsp')
    .where({ 'rsp.lifecycle_state': 'skipped', 'rsp.reason_code': ENDED_CONTRACT_PERIOD_HELD });

export async function listHeldEndedContractPeriods(
  conn: Knex,
  tenant: string,
  /** Only this record, resolved to the same client and contract as in the whole list. */
  recordId?: string,
): Promise<HeldEndedContractPeriod[]> {
  const db = tenantDb(conn, tenant);
  const query = held(conn, tenant);
  if (recordId !== undefined) query.where('rsp.record_id', recordId);
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id');
  db.tenantJoin(query, 'clients as c', 'c.client_id', 'cc.client_id');
  const rows: any[] = await query
    // The assignment that had ended when the period came due.
    .whereRaw('cc.end_date < rsp.invoice_window_start')
    .whereRaw('rsp.service_period_start <= cc.end_date')
    .orderBy([
      { column: 'c.client_name' },
      { column: 'ct.contract_name' },
      { column: 'rsp.service_period_start' },
      { column: 'rsp.record_id' },
      { column: 'cc.end_date', order: 'desc' },
    ])
    .select(
      'rsp.record_id',
      'rsp.service_period_start',
      'rsp.service_period_end',
      'rsp.activity_window_start',
      'rsp.activity_window_end',
      'rsp.invoice_window_start',
      'rsp.invoice_window_end',
      'c.client_id',
      'c.client_name',
      'c.default_currency_code',
      'ct.contract_name',
      'ct.currency_code',
      'ct.is_active as contract_is_active',
      'cl.contract_line_id',
      'cl.contract_line_name',
      'cl.contract_line_type',
      'cl.is_active as line_is_active',
      'cc.is_active as assignment_is_active',
      'cc.end_date as contract_end_date',
    );

  const byRecord = new Map<string, HeldEndedContractPeriod>();
  for (const row of rows) {
    if (byRecord.has(row.record_id)) continue;
    byRecord.set(row.record_id, {
      recordId: row.record_id,
      clientId: row.client_id,
      clientName: row.client_name,
      contractName: row.contract_name,
      contractLineId: row.contract_line_id,
      contractLineName: row.contract_line_name,
      contractLineType: row.contract_line_type ?? null,
      currencyCode: row.currency_code ?? row.default_currency_code ?? null,
      contractEndDate: toDateOnly(row.contract_end_date),
      periodStart: toDateOnly(row.activity_window_start ?? row.service_period_start),
      periodEnd: toDateOnly(row.activity_window_end ?? row.service_period_end),
      invoiceWindowStart: toDateOnly(row.invoice_window_start),
      invoiceWindowEnd: toDateOnly(row.invoice_window_end),
      isLive: Boolean(row.contract_is_active && row.line_is_active && row.assignment_is_active),
    });
  }
  return [...byRecord.values()];
}

/** Records that a held period will not be invoiced. */
export async function leaveHeldEndedContractPeriodUnbilled(
  trx: Knex.Transaction,
  tenant: string,
  recordId: string,
): Promise<'left_unbilled' | 'not_held'> {
  await lockTenantBilling(trx, tenant);
  const updated = await tenantDb(trx, tenant).table('recurring_service_periods')
    .where({ record_id: recordId, lifecycle_state: 'skipped', reason_code: ENDED_CONTRACT_PERIOD_HELD })
    .update({ reason_code: ENDED_CONTRACT_PERIOD_LEFT_UNBILLED, updated_at: new Date().toISOString() });
  return updated ? 'left_unbilled' : 'not_held';
}

/**
 * Holds those of the given period rows that were already owed when the hold was
 * installed. Call it, in the same transaction, wherever the system creates or
 * revives rows (repair, sync, backfill, reactivation). The rule is the
 * migration's: `client_contracts.arrears_hold_through` marks the assignments
 * that had ended at install, and only their windows up to that day are held.
 */
export async function holdPastEndedContractPeriods(
  trx: Knex.Transaction,
  tenant: string,
  recordIds: readonly string[],
): Promise<number> {
  if (recordIds.length === 0) return 0;
  const result = await trx.raw(
    `update recurring_service_periods as rsp
     set lifecycle_state = 'skipped', provenance_kind = 'repair', reason_code = ?, updated_at = ?
     where rsp.tenant = ? and rsp.record_id in (${recordIds.map(() => '?').join(', ')})
       and rsp.due_position = 'arrears'
       and rsp.lifecycle_state in ('generated', 'edited', 'locked')
       and rsp.invoice_id is null
       and rsp.invoice_charge_detail_id is null
       and rsp.reason_code is distinct from ?
       and exists (
         select 1
         from contract_lines cl
         join client_contracts cc on cc.tenant = cl.tenant and cc.contract_id = cl.contract_id
         where cl.tenant = ? and cl.tenant = rsp.tenant
           and cl.contract_line_id = rsp.obligation_id
           and cc.arrears_hold_through >= rsp.invoice_window_start
           and cc.end_date < rsp.invoice_window_start
           and rsp.service_period_start <= cc.end_date
           and (cl.end_date is null or rsp.service_period_start < cl.end_date)
           and not exists (
             select 1 from client_contracts current_cc
             where current_cc.tenant = cc.tenant
               and current_cc.contract_id = cc.contract_id
               and current_cc.client_id = cc.client_id
               and current_cc.is_active = true
               and current_cc.start_date < rsp.invoice_window_end
               and (current_cc.end_date is null or current_cc.end_date >= rsp.invoice_window_start)
           )
       )`,
    [ENDED_CONTRACT_PERIOD_HELD, new Date().toISOString(), tenant, ...recordIds,
      ENDED_CONTRACT_PERIOD_RELEASED, tenant],
  );
  return result.rowCount ?? 0;
}

/** {@link holdPastEndedContractPeriods} for freshly written records; most writes need no query. */
export async function holdPastEndedContractRecords(
  trx: Knex.Transaction,
  tenant: string,
  records: ReadonlyArray<{ recordId: string; duePosition: string; lifecycleState: string; provenance: { kind: string } }>,
): Promise<void> {
  await holdPastEndedContractPeriods(trx, tenant, records
    .filter((record) => record.duePosition === 'arrears'
      && ['generated', 'edited', 'locked'].includes(record.lifecycleState)
      // A person's own edit is a decision already.
      && record.provenance.kind !== 'user_edited')
    .map((record) => record.recordId));
}
