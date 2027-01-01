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
import { whereLiveRecurringContractLine } from './liveClientCadenceRecurringLine';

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
): Promise<HeldEndedContractPeriod[]> {
  const db = tenantDb(conn, tenant);
  const query = held(conn, tenant);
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

export type ReleaseHeldPeriodResult = 'released' | 'not_held' | 'inactive';

/**
 * Makes a held period due again, so that normal invoice generation bills it
 * once. Creates no invoice.
 */
export async function releaseHeldEndedContractPeriod(
  trx: Knex.Transaction,
  tenant: string,
  recordId: string,
): Promise<ReleaseHeldPeriodResult> {
  await lockTenantBilling(trx, tenant);
  const row = await held(trx, tenant).where('rsp.record_id', recordId).first('rsp.obligation_id');
  if (!row) return 'not_held';

  const db = tenantDb(trx, tenant);
  const live = db.table('contract_lines as cl');
  db.tenantJoin(live, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(live, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id');
  whereLiveRecurringContractLine(live, { excludeSystemManagedDefault: false });
  if (!(await live.where('cl.contract_line_id', row.obligation_id).first('cl.contract_line_id'))) {
    return 'inactive';
  }

  await db.table('recurring_service_periods').where({ record_id: recordId }).update({
    lifecycle_state: 'generated',
    reason_code: ENDED_CONTRACT_PERIOD_RELEASED,
    updated_at: new Date().toISOString(),
  });
  return 'released';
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
