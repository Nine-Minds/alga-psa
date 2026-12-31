import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { blockOwnerAtDate } from './hourBlockService';

/** Current purchased balances shared by the portal card and service summary. */
export async function queryClientHourBlockBalances(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  today: string,
  includeExhausted = false,
): Promise<Record<string, any>[]> {
  const db = tenantDb(conn, tenant);
  const query = db.table('hour_blocks as hb');
  db.tenantJoin(query, 'service_catalog as sc', 'hb.service_id', 'sc.service_id', { type: 'left' });
  query.leftJoin('contract_lines as cl', function () {
    this.on('cl.tenant', '=', 'hb.tenant')
      .andOn('cl.contract_line_id', '=', blockOwnerAtDate(conn, tenant, today, 'contract_line_id'));
  });
  db.tenantJoin(query, 'contracts as ct', 'cl.contract_id', 'ct.contract_id', { type: 'left' });
  if (!includeExhausted) query.where('hb.remaining_minutes', '>', 0);
  return query
    .where({ 'hb.client_id': clientId, 'hb.status': 'active' })
    .select(
      'hb.block_id',
      'hb.total_minutes',
      'hb.remaining_minutes',
      'hb.expiration_date',
      'hb.valid_from',
      'hb.hourly_rate',
      'hb.status',
      'hb.currency_code',
      { service_name: 'sc.service_name' },
      { contract_name: 'ct.contract_name' },
    )
    .orderBy('hb.purchased_at', 'asc')
    .orderBy('hb.created_at', 'asc');
}
