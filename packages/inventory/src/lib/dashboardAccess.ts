import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { resolveReportClientScope, type ReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
import type { IUserWithRoles } from '@alga-psa/types';

/**
 * What one viewer may see on the inventory dashboard, resolved once per request before any query.
 *
 * `inventory:read` opens the page. Every section drawn from another record also needs the permission that
 * record's own screen requires, and client-owned rows are limited to the viewer's clients. A section the
 * viewer may not read is not queried at all.
 */
export interface DashboardAccess {
  can: {
    salesOrders: boolean;
    purchaseOrders: boolean;
    vendorBills: boolean;
    /** Quote and invoice lists. */
    billing: boolean;
    tickets: boolean;
    transfers: boolean;
    cycleCounts: boolean;
    /** The viewer's own calendar. */
    ownSchedule: boolean;
    /** Everyone's calendar. */
    allSchedules: boolean;
  };
  scope: ReportClientScope;
  /** For quotes and invoices, which a `billing` rule limits as well as a `client` rule. */
  billingScope: ReportClientScope;
}

export async function resolveDashboardAccess(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
): Promise<DashboardAccess> {
  const may = (resource: string, action = 'read') => hasPermission(user, resource, action, trx);
  const requestCache = new RequestLocalAuthorizationCache();
  return {
    can: {
      salesOrders: await may('sales_order'),
      purchaseOrders: await may('purchase_order'),
      vendorBills: await may('vendor_bill'),
      billing: await may('billing'),
      tickets: await may('ticket'),
      transfers: await may('stock_transfer'),
      cycleCounts: await may('cycle_count'),
      ownSchedule: await may('user_schedule'),
      allSchedules: await may('user_schedule', 'update'),
    },
    // Both throw when a scope cannot be resolved, so the dashboard fails closed.
    scope: await resolveReportClientScope(trx, {
      tenant,
      user,
      requestCache,
      dataResources: {
        sales_orders: ['client'],
        purchase_orders: ['client'],
        ticket_materials: ['client'],
        clients: ['client'],
        rma_cases: ['client'],
        stock_units: ['client'],
      },
    }),
    billingScope: await resolveReportClientScope(trx, {
      tenant,
      user,
      requestCache,
      resources: ['client', 'billing'],
      dataResources: {
        quotes: ['client', 'billing'],
        invoices: ['client', 'billing'],
      },
    }),
  };
}

/** Limit rows that name a client to the viewer's clients. Rows naming none are hidden. */
export function limitToClients(
  builder: Knex.QueryBuilder,
  scope: ReportClientScope,
  table: string,
  alias: string,
): void {
  scope.narrowAnchors(builder, [{ table, alias }]);
}

/**
 * As `limitToClients`, for a table where a row with no client is the MSP's own stock or paperwork and
 * stays visible.
 */
export function limitToClientsOrNone(
  builder: Knex.QueryBuilder,
  scope: ReportClientScope,
  table: string,
  alias: string,
  clientColumn = 'client_id',
): void {
  // Without this an unrestricted viewer would be left with only the "no client" half of the predicate.
  if (!scope.narrowed) return;
  builder.andWhere(function noClientOrInScope(this: Knex.QueryBuilder) {
    this.whereNull(`${alias}.${clientColumn}`).orWhere(function inScope(this: Knex.QueryBuilder) {
      scope.narrowAnchors(this, [{ table, alias }]);
    });
  });
}
