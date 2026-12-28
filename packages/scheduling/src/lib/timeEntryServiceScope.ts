import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Client-scoped service set for the time entry form.
 *
 * Two sources mark a service as "in scope" for a client:
 * - a drawable prepaid hour block (status active, not expired, balance left).
 *   A block whose burn scope is empty covers all labor, so every service is
 *   in scope (`coversAllLabor`);
 * - a billable hourly line on an active client contract (the same line shape
 *   the contract-line disambiguation rules accept).
 *
 * When both groups exist the service picker lists uncovered services under a
 * lower "Out of Scope" heading so the technician can see what the current
 * client actually covers without digging through contracts and hour blocks.
 *
 * Scope computation degrades to "everything unscoped" after logging so the
 * picker keeps working even when billing data cannot be read.
 */
export interface TimeEntryServiceScope {
  /** True when a drawable hour block carries no service scope (covers all labor). */
  coversAllLabor: boolean;
  /**
   * In-scope service ids (services covered by drawable hour blocks plus
   * services on billable hourly contract lines). Empty when nothing scopes the
   * catalog; irrelevant when `coversAllLabor` is true.
   */
  inScopeServiceIds: Set<string>;
  /**
   * Ordered default candidates: services covered by drawable hour blocks
   * first — FIFO purchase order, the same draw order the burn ledger uses —
   * then billable hourly contract-line services. Only hourly, active catalog
   * services are included.
   */
  orderedCandidateServiceIds: string[];
}

export interface TimeEntryServiceScopeFlags {
  inScopeServiceIds: string[];
  coversAllLabor: boolean;
}

export function toTimeEntryServiceScopeFlags(scope: TimeEntryServiceScope): TimeEntryServiceScopeFlags {
  return { inScopeServiceIds: Array.from(scope.inScopeServiceIds), coversAllLabor: scope.coversAllLabor };
}

const EMPTY_SCOPE: TimeEntryServiceScope = {
  coversAllLabor: false,
  inScopeServiceIds: new Set(),
  orderedCandidateServiceIds: [],
};

export interface FetchTimeEntryServiceScopeOptions {
  knex: Knex;
  tenant: string;
  clientId: string;
}

/** Calendar-day string (YYYY-MM-DD), matching the hour-block actions' date handling. */
function todayAsDateOnly(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export async function fetchTimeEntryServiceScope(
  options: FetchTimeEntryServiceScopeOptions
): Promise<TimeEntryServiceScope> {
  const { knex, tenant, clientId } = options;
  if (!clientId) return EMPTY_SCOPE;

  try {
    const db = tenantDb(knex, tenant) as any;
    const [blocks, lineIds] = await Promise.all([
      fetchDrawableBlockScope(db, clientId),
      fetchBillableHourlyLineServices(db, clientId),
    ]);

    const inScopeServiceIds = new Set<string>();
    const orderedCandidateServiceIds: string[] = [];
    const push = (serviceId: string): void => {
      if (!inScopeServiceIds.has(serviceId)) {
        inScopeServiceIds.add(serviceId);
        orderedCandidateServiceIds.push(serviceId);
      }
    };
    for (const serviceId of blocks.serviceIds) push(serviceId);
    for (const serviceId of lineIds) push(serviceId);

    return { coversAllLabor: blocks.coversAllLabor, inScopeServiceIds, orderedCandidateServiceIds };
  } catch (error) {
    console.warn('Unable to compute time entry service scope; leaving the service picker ungrouped:', error);
    return EMPTY_SCOPE;
  }
}

/**
 * Services covered by drawable hour blocks, FIFO (purchased_at then
 * created_at, the burn-ledger draw order). A drawable block with no scope
 * rows covers all labor and yields no ids — `coversAllLabor` is set instead.
 */
async function fetchDrawableBlockScope(
  db: any,
  clientId: string
): Promise<{ serviceIds: string[]; coversAllLabor: boolean }> {
  const today = todayAsDateOnly();
  const blocks = await db.table('hour_blocks')
    .where({ client_id: clientId, status: 'active' })
    .where('remaining_minutes', '>', 0)
    .where(function (this: any) {
      this.whereNull('expiration_date').orWhere('expiration_date', '>=', today);
    })
    .orderBy('purchased_at', 'asc')
    .orderBy('created_at', 'asc')
    .select('block_id');
  if (!blocks.length) return { serviceIds: [], coversAllLabor: false };

  const blockIds = blocks.map((block: { block_id: string }) => block.block_id);
  const scopesQuery = db.table('hour_block_service_scopes as hbss') as any;
  db.tenantJoin(scopesQuery, 'hour_blocks as hb', 'hbss.block_id', 'hb.block_id');
  db.tenantJoin(scopesQuery, 'service_catalog as sc', 'hbss.service_id', 'sc.service_id');
  const scopes = await scopesQuery
    .whereIn('hbss.block_id', blockIds)
    .where({
      'sc.item_kind': 'service',
      'sc.billing_method': 'hourly',
      'sc.is_active': true,
    })
    .orderBy('hb.purchased_at', 'asc')
    .orderBy('hb.created_at', 'asc')
    .select('hbss.block_id', 'hbss.service_id');

  const blockIdsWithScope = new Set<string>();
  const serviceIds: string[] = [];
  for (const row of scopes) {
    blockIdsWithScope.add(row.block_id);
    if (!serviceIds.includes(row.service_id)) serviceIds.push(row.service_id);
  }
  // A drawable block with no service rows covers all labor.
  const coversAllLabor = blockIds.some(
    (blockId: string) => !blockIdsWithScope.has(blockId)
  );
  return { serviceIds, coversAllLabor };
}

/**
 * Services on hourly contract lines of active client contracts, ordered by
 * contract start date (earliest first) then line creation. Hourly lines are
 * the billable time lines (`contract_line_type` 'Hourly'; compared
 * case-insensitively, the same defensive form the cadence audit uses).
 */
async function fetchBillableHourlyLineServices(db: any, clientId: string): Promise<string[]> {
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  db.tenantJoin(query, 'contract_lines as cl', 'c.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'contract_line_services as cls', 'cl.contract_line_id', 'cls.contract_line_id');
  db.tenantJoin(query, 'service_catalog as sc', 'cls.service_id', 'sc.service_id');

  const today = todayAsDateOnly();
  const rows = await query
    .where({
      'cc.client_id': clientId,
      'cc.is_active': true,
      'sc.item_kind': 'service',
      'sc.billing_method': 'hourly',
      'sc.is_active': true,
    })
    .where(function (this: any) {
      this.whereNull('cl.is_active').orWhere('cl.is_active', true);
    })
    .whereRaw("LOWER(cl.contract_line_type) = 'hourly'")
    .where('cc.start_date', '<=', today)
    .where(function (this: any) {
      this.whereNull('cc.end_date').orWhere('cc.end_date', '>=', today);
    })
    .where(function (this: any) {
      this.whereNull('c.is_system_managed_default').orWhere('c.is_system_managed_default', false);
    })
    .orderBy('cc.start_date', 'asc')
    .orderBy('cl.created_at', 'asc')
    .select('cls.service_id');

  const ids: string[] = [];
  for (const row of rows) {
    if (!ids.includes(row.service_id)) ids.push(row.service_id);
  }
  return ids;
}
