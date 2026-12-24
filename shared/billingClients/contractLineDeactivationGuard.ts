/**
 * The one rule for taking a contract line off a client (`is_active = false`),
 * shared by `DELETE /api/v1/client-contract-lines/{id}` and the
 * `removeClientContractLine` server action.
 *
 * `invoices` has no contract-line column. A line reaches an invoice through
 * `invoice_charge_details.config_id`: one of its service configurations, or the
 * line id itself for a prepaid block issued every billing period. Deleting a
 * draft deletes its details, so the line is free again.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { dbDateObjectToDateOnly } from './dbDateOnly';

export type ContractLineDeactivationRefusal =
  | { reason: 'SHARED_BY_ASSIGNMENTS' }
  | { reason: 'INVOICED_THROUGH' | 'ACTIVE_BUCKET_USAGE'; date: string };

const toDateOnly = (value: Date | string): string =>
  value instanceof Date ? dbDateObjectToDateOnly(value) : value.slice(0, 10);

/** Latest service period end (YYYY-MM-DD) invoiced for the line, on an invoice of any status. */
export async function getLatestInvoicedServicePeriodEnd(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<string | null> {
  const db = tenantDb(conn, tenant);
  const configIds: string[] = await db.table('contract_line_service_configuration')
    .where({ contract_line_id: contractLineId })
    .pluck('config_id');
  const detail = await db.table('invoice_charge_details')
    .whereIn('config_id', [contractLineId, ...configIds])
    .whereNotNull('service_period_end')
    .orderBy('service_period_end', 'desc')
    .first('service_period_end');
  return detail?.service_period_end ? toDateOnly(detail.service_period_end) : null;
}

/** End date of the latest still-running usage period of the line's OWN bucket pools. */
export async function getActiveBucketUsagePeriodEnd(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
  now: Date,
): Promise<string | null> {
  const db = tenantDb(conn, tenant);
  const query = db.table('bucket_usage as bu');
  // Through the pool: bucket_usage.contract_line_id is a denormalized copy.
  db.tenantJoin(query, 'contract_line_buckets as clb', 'bu.bucket_id', 'clb.bucket_id');
  const usage = await query
    .where('clb.contract_line_id', contractLineId)
    .where('bu.period_end', '>', now)
    .orderBy('bu.period_end', 'desc')
    .first({ period_end: 'bu.period_end' });
  return usage?.period_end ? toDateOnly(usage.period_end) : null;
}

export async function countActiveAssignmentsForContractOwner(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractId: string,
  ownerClientId: string | null,
): Promise<number> {
  const row = await tenantDb(conn, tenant).table('client_contracts')
    .where({
      contract_id: contractId,
      is_active: true,
      ...(ownerClientId ? { client_id: ownerClientId } : {}),
    })
    .count<{ count: string | number }[]>('* as count')
    .first();
  return Number(row?.count ?? 0);
}

/**
 * Why the line may not be deactivated now, or null when it may. The caller holds
 * the billing lock, so no invoice run can bill the line between check and write.
 */
export async function getContractLineDeactivationRefusal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  params: {
    contractLineId: string;
    contractId: string;
    ownerClientId: string | null;
    /** YYYY-MM-DD */
    today: string;
    now: Date;
  },
): Promise<ContractLineDeactivationRefusal | null> {
  const { contractLineId, contractId, ownerClientId, today, now } = params;

  if (await countActiveAssignmentsForContractOwner(conn, tenant, contractId, ownerClientId) > 1) {
    return { reason: 'SHARED_BY_ASSIGNMENTS' };
  }

  const invoicedThrough = await getLatestInvoicedServicePeriodEnd(conn, tenant, contractLineId);
  if (invoicedThrough && today < invoicedThrough) {
    return { reason: 'INVOICED_THROUGH', date: invoicedThrough };
  }

  const bucketPeriodEnd = await getActiveBucketUsagePeriodEnd(conn, tenant, contractLineId, now);
  return bucketPeriodEnd ? { reason: 'ACTIVE_BUCKET_USAGE', date: bucketPeriodEnd } : null;
}
