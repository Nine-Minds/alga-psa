/**
 * The one rule for switching a contract line off (`is_active = false`), asked by
 * every path that can: removal and update through the API, and the server actions.
 *
 * `invoices` has no contract-line column. A line reaches an invoice through
 * `invoice_charge_details.config_id`: one of its service configurations, or the
 * line id itself for a prepaid block issued every billing period. Deleting a
 * draft deletes its details, so the line is free again.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES } from '@alga-psa/types';
import { dbDateObjectToDateOnly } from './dbDateOnly';

export type ContractLineDeactivationRefusal =
  | { reason: 'SHARED_BY_ASSIGNMENTS' }
  | { reason: 'INVOICED_THROUGH' | 'ACTIVE_BUCKET_USAGE' | 'UNBILLED_PERIODS'; date: string };

export const toDateOnly = (value: Date | string): string =>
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

/**
 * End date of the latest still-running period in which the line's OWN bucket pools were
 * used. Deleting the time that opened a period leaves its row behind with zero minutes.
 */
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
    .where('bu.minutes_used', '>', 0)
    .orderBy('bu.period_end', 'desc')
    .first({ period_end: 'bu.period_end' });
  return usage?.period_end ? toDateOnly(usage.period_end) : null;
}

/** Periods of these families carry no fee: they only bill the work that was reported in them. */
export const FEELESS_CHARGE_FAMILIES = ['hourly', 'usage'];

/**
 * The line's service periods that ended by `today` with a fee nobody invoiced.
 * Uninvoiced hourly and usage work of an inactive line is listed on Automatic Invoices.
 */
export function finishedUnbilledPeriods(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
  today: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table('recurring_service_periods')
    .where({ obligation_id: contractLineId })
    .whereIn('lifecycle_state', [...DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES])
    .whereNotIn('charge_family', FEELESS_CHARGE_FAMILIES)
    .whereNull('invoice_id')
    .where('service_period_end', '<=', today);
}

/** Active assignments of the line's contract to the client that owns it. */
async function countActiveAssignments(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<number> {
  const db = tenantDb(conn, tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id');
  const line = await query
    .where('cl.contract_line_id', contractLineId)
    .first({ contract_id: 'cl.contract_id', owner_client_id: 'c.owner_client_id' });
  if (!line) return 0;
  const row = await db.table('client_contracts')
    .where({
      contract_id: line.contract_id,
      is_active: true,
      ...(line.owner_client_id ? { client_id: line.owner_client_id } : {}),
    })
    .count<{ count: string | number }[]>('* as count')
    .first();
  return Number(row?.count ?? 0);
}

/**
 * Why the line may not be switched off now, or null when it may. The caller holds
 * the billing lock, so no invoice run can bill the line between check and write.
 */
export async function getContractLineDeactivationRefusal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
  options: {
    /** The caller gives up the fees of finished periods (see `discardFinishedUnbilledPeriods`). */
    discardUnbilledPeriods?: boolean;
  } = {},
): Promise<ContractLineDeactivationRefusal | null> {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  const activeAssignments = await countActiveAssignments(conn, tenant, contractLineId);
  if (activeAssignments > 1) {
    return { reason: 'SHARED_BY_ASSIGNMENTS' };
  }

  const invoicedThrough = await getLatestInvoicedServicePeriodEnd(conn, tenant, contractLineId);
  if (invoicedThrough && today < invoicedThrough) {
    return { reason: 'INVOICED_THROUGH', date: invoicedThrough };
  }

  const bucketPeriodEnd = await getActiveBucketUsagePeriodEnd(conn, tenant, contractLineId, now);
  if (bucketPeriodEnd) {
    return { reason: 'ACTIVE_BUCKET_USAGE', date: bucketPeriodEnd };
  }

  // Without an active assignment nothing can invoice the periods, so waiting for it is pointless.
  if (activeAssignments === 0 || options.discardUnbilledPeriods) return null;
  const unbilled = await finishedUnbilledPeriods(conn, tenant, contractLineId, today)
    .orderBy('service_period_end', 'desc')
    .first('service_period_end');
  return unbilled ? { reason: 'UNBILLED_PERIODS', date: toDateOnly(unbilled.service_period_end) } : null;
}

export function describeContractLineDeactivationRefusal(
  refusal: ContractLineDeactivationRefusal,
  verb: 'remove' | 'deactivate',
): string {
  const refused = `Cannot ${verb} this contract line`;
  switch (refusal.reason) {
    case 'SHARED_BY_ASSIGNMENTS':
      return `${refused}: its contract has more than one active assignment for this client.`;
    case 'INVOICED_THROUGH':
      return `${refused} before ${refusal.date}: it has been invoiced through that date. `
        + `If that invoice is still a draft, delete the draft first; otherwise ${verb} the line on or after ${refusal.date}.`;
    case 'ACTIVE_BUCKET_USAGE':
      return `${refused}: its bucket of hours has usage recorded for a period that ends on ${refusal.date}.`;
    case 'UNBILLED_PERIODS':
      return `${refused}: it has service periods that ended by ${refusal.date} and are not invoiced. Invoice them first.`;
  }
}
