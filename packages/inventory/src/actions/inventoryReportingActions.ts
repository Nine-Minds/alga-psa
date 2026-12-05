'use server';

import { Knex } from 'knex';
import { withTransaction, createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { resolveTenantTier } from '@alga-psa/licensing';
import { refuseWhenClientRestricted } from '@alga-psa/reporting/actions/report-actions/reportingActionErrors';
import { IPurchaseOrder, ISalesOrder, tierAtLeast } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { UNASSIGNED_LOCATION_ID } from '../lib/stockLocationDisplay';
import { resolveTenantCurrency } from '../lib/tenantCurrency';

/**
 * Read-only inventory reporting + dashboard widgets. See design doc §10 / §11.
 * All monetary values are integer cents.
 */

async function requireInvRead(user: any): Promise<void> {
  if (!(await hasPermission(user, 'inventory', 'read'))) {
    throw new Error('Permission denied: inventory read required');
  }
}

export type InventoryReportingActionError = ActionMessageError | ActionPermissionError;

function inventoryReportingActionErrorFrom(error: unknown): InventoryReportingActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }
    if (error.message === 'Invalid time value') {
      return actionError('Choose a valid report date range.', 'features/inventory:errors.reporting.invalidDateRange');
    }
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '22007' || dbError?.code === '22008' || dbError?.code === '22P02') {
    return actionError('Choose a valid report date range.', 'features/inventory:errors.reporting.invalidDateRange');
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected inventory records is no longer valid. Please refresh and try again.', 'features/inventory:errors.shared.inventoryRecordInvalid');
  }

  return null;
}

async function withInventoryReportingActionErrors<T>(work: () => Promise<T>): Promise<T | InventoryReportingActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = inventoryReportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

/**
 * Accounting awareness (F150): surface which Alga products are inventory-tracked,
 * i.e. the Alga-side equivalent of Xero's IsTrackedAsInventory / QBO's "Inventory"
 * item type. Read-only — Alga never dual-writes stock to the accounting system;
 * this report lets an MSP reconcile Alga's tracked SKUs against their books.
 */
export const getAccountingInventoryAlignment = withAuth(
  async (user, { tenant }): Promise<Array<{ service_id: string; service_name: string; sku: string | null; track_stock: boolean; is_serialized: boolean; average_cost: number | null }> | InventoryReportingActionError> => {
    return withInventoryReportingActionErrors(async () => {
      await requireInvRead(user);
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const scopedDb = tenantDb(trx, tenant);
        const query = scopedDb.table('product_inventory_settings as pis');
        scopedDb.tenantJoin(query, 'service_catalog as sc', 'pis.service_id', 'sc.service_id');
        return query
          .where({ 'pis.track_stock': true })
          .select('pis.service_id', 'sc.service_name', 'sc.sku', 'pis.track_stock', 'pis.is_serialized', 'pis.average_cost')
          .orderBy('sc.service_name', 'asc');
      });
    });
  },
);

export interface InventoryValueLocationRow {
  location_id: string;
  location_name: string;
  total_value: number;
}

export interface InventoryValueReport {
  by_location: InventoryValueLocationRow[];
  grand_total: number;
  currency_code: string;
}

/**
 * Σ(quantity_on_hand × cost) per location plus a grand total.
 * cost = product_inventory_settings.average_cost for non-serialized products;
 * for serialized products it is the sum of each in_stock unit's unit_cost.
 */
export const inventoryValueReport = withAuth(async (user, { tenant }): Promise<InventoryValueReport | InventoryReportingActionError> => {
  return withInventoryReportingActionErrors(async () => {
    await requireInvRead(user);
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);
    const currency_code = await resolveTenantCurrency(trx, tenant);
    const valueByLocation = new Map<string, number>();

    // Non-serialized: on-hand × average_cost from stock_levels joined to settings.
    const nonSerializedQuery = scopedDb.table('stock_levels as sl');
    scopedDb.tenantJoin(nonSerializedQuery, 'product_inventory_settings as pis', 'sl.service_id', 'pis.service_id');
    const nonSerialized = await nonSerializedQuery
      .where('pis.is_serialized', false)
      .andWhere('sl.quantity_on_hand', '>', 0)
      .select<{ location_id: string; value: string }[]>(
        'sl.location_id as location_id',
        trx.raw('SUM(sl.quantity_on_hand * COALESCE(pis.average_cost, 0)) as value'),
      )
      .groupBy('sl.location_id');
    for (const r of nonSerialized) {
      valueByLocation.set(r.location_id, (valueByLocation.get(r.location_id) ?? 0) + Number(r.value ?? 0));
    }

    // Serialized: sum of in_stock units' unit_cost at each location. A unit with
    // no location is still stock the business owns and paid for, so it is
    // reported under an unassigned row rather than dropped from the valuation.
    const serialized = await scopedDb.table('stock_units')
      .where({ status: 'in_stock' })
      .select<{ location_id: string | null; value: string }[]>(
        'location_id',
        trx.raw('SUM(COALESCE(unit_cost, 0)) as value'),
      )
      .groupBy('location_id');
    for (const r of serialized) {
      const key = r.location_id ?? UNASSIGNED_LOCATION_ID;
      valueByLocation.set(key, (valueByLocation.get(key) ?? 0) + Number(r.value ?? 0));
    }

    const locations = await scopedDb.table('stock_locations')
      .select<{ location_id: string; name: string }[]>('location_id', 'name');
    const nameById = new Map(locations.map((l) => [l.location_id, l.name]));

    const by_location: InventoryValueLocationRow[] = [...valueByLocation.entries()]
      .map(([location_id, total_value]) => ({
        location_id,
        location_name: nameById.get(location_id) ?? location_id,
        total_value: Math.round(total_value),
      }))
      .sort((a, b) => a.location_name.localeCompare(b.location_name));

    const grand_total = by_location.reduce((sum, r) => sum + r.total_value, 0);
    return { by_location, grand_total, currency_code };
    });
  });
});

export interface InventoryValueDetailRow {
  service_id: string;
  service_name: string | null;
  sku: string | null;
  location_id: string;
  location_name: string;
  is_serialized: boolean;
  quantity: number;
  /** Per-unit cost basis in cents; null for serialized rows, whose units each carry their own cost. */
  unit_cost: number | null;
  value_cents: number;
  currency_code: string;
}

export interface InventoryValueCurrencyTotal {
  currency_code: string;
  quantity: number;
  value_cents: number;
}

export interface InventoryValueDetailReport {
  rows: InventoryValueDetailRow[];
  /** One total per currency; values in different currencies are never added together. */
  totals: InventoryValueCurrencyTotal[];
}

// LEVERAGE: pattern report-access-guard — one of three copies (arAgingReportActions.ts in @alga-psa/billing,
// slaBreachReportActions.ts in @alga-psa/sla); hub card 7f92a0e2's per-report permission definitions absorb all three.
/**
 * One access rule for the inventory value report: internal users holding BOTH
 * `reports:read` and `inventory:read`. The tier floor matches its sibling
 * inventory reports, so the hub entry, the page and the action agree.
 */
async function assertCanReadInventoryValueReport(user: any, tenant: string): Promise<void> {
  if (user.user_type !== 'internal') {
    throw new Error('Permission denied: this report is for internal users only');
  }
  if (!(await hasPermission(user, 'reports', 'read'))) {
    throw new Error('Permission denied: Cannot read reports');
  }
  await requireInvRead(user);
  if (!tierAtLeast(await resolveTenantTier(tenant), 'solo')) {
    throw new Error('Permission denied: inventory reporting is not available on this plan');
  }
}

/**
 * Stock on hand valued at cost, by product and location (F-INV1).
 *
 * Non-serialized products are on-hand quantity × the product's average cost;
 * serialized products are the sum of each in-stock unit's own cost, because a
 * serial's cost is a fact about that unit and averaging it away loses the
 * expensive one. Units filed at no location are reported, not dropped.
 *
 * Totals are per currency, and each row carries the currency its cost is
 * actually denominated in: `product_inventory_settings.cost_currency` for a
 * moving average (receive.ts refuses a receipt in any other currency and then
 * writes the average in that one; landed cost and reorder read it the same way),
 * `stock_units.cost_currency` for a serial. Stamping the tenant currency on a
 * EUR-cost product would print a euro figure with a dollar sign and add it to
 * the dollar total — a number that is true in no currency.
 */
export const inventoryValueDetailReport = withAuth(
  async (user, { tenant }): Promise<InventoryValueDetailReport | InventoryReportingActionError> => {
    return withInventoryReportingActionErrors(async () => {
      const { knex: db } = await createTenantKnex();
      await assertCanReadInventoryValueReport(user, tenant);
      // Tenant-wide stock has no per-client row to narrow to, so a client-restricted
      // reader is refused rather than shown everyone's inventory.
      const refused = await refuseWhenClientRestricted(db, tenant, user, 'inventory.value');
      if (refused) return refused;

      return withTransaction(db, async (trx: Knex.Transaction) => {
        const scopedDb = tenantDb(trx, tenant);
        const tenantCurrency = await resolveTenantCurrency(trx, tenant);

        const locations = await scopedDb.table('stock_locations')
          .select<{ location_id: string; name: string }[]>('location_id', 'name');
        const nameById = new Map(locations.map((l) => [l.location_id, l.name]));

        const nonSerializedQuery = scopedDb.table('stock_levels as sl');
        scopedDb.tenantJoin(nonSerializedQuery, 'product_inventory_settings as pis', 'sl.service_id', 'pis.service_id');
        scopedDb.tenantJoin(nonSerializedQuery, 'service_catalog as sc', 'sl.service_id', 'sc.service_id');
        const nonSerialized = await nonSerializedQuery
          .where('pis.is_serialized', false)
          .andWhere('sl.quantity_on_hand', '>', 0)
          .select<Array<{
            service_id: string;
            service_name: string | null;
            sku: string | null;
            location_id: string;
            cost_currency: string | null;
            quantity: string;
            unit_cost: string | null;
            value: string;
          }>>(
            'sl.service_id',
            'sc.service_name',
            'sc.sku',
            'sl.location_id',
            'pis.cost_currency',
            trx.raw('SUM(sl.quantity_on_hand) as quantity'),
            trx.raw('MAX(COALESCE(pis.average_cost, 0)) as unit_cost'),
            trx.raw('SUM(sl.quantity_on_hand * COALESCE(pis.average_cost, 0)) as value'),
          )
          .groupBy('sl.service_id', 'sc.service_name', 'sc.sku', 'sl.location_id', 'pis.cost_currency');

        const serializedQuery = scopedDb.table('stock_units as su');
        scopedDb.tenantJoin(serializedQuery, 'service_catalog as sc', 'su.service_id', 'sc.service_id');
        const serialized = await serializedQuery
          .where('su.status', 'in_stock')
          .select<Array<{
            service_id: string;
            service_name: string | null;
            sku: string | null;
            location_id: string | null;
            cost_currency: string | null;
            quantity: string;
            value: string;
          }>>(
            'su.service_id',
            'sc.service_name',
            'sc.sku',
            'su.location_id',
            'su.cost_currency',
            trx.raw('COUNT(*) as quantity'),
            trx.raw('SUM(COALESCE(su.unit_cost, 0)) as value'),
          )
          .groupBy('su.service_id', 'sc.service_name', 'sc.sku', 'su.location_id', 'su.cost_currency');

        const locationName = (locationId: string): string =>
          locationId === UNASSIGNED_LOCATION_ID ? UNASSIGNED_LOCATION_ID : (nameById.get(locationId) ?? locationId);

        const rows: InventoryValueDetailRow[] = [
          ...nonSerialized.map((row): InventoryValueDetailRow => ({
            service_id: row.service_id,
            service_name: row.service_name ?? null,
            sku: row.sku ?? null,
            location_id: row.location_id,
            location_name: locationName(row.location_id),
            is_serialized: false,
            quantity: Number(row.quantity ?? 0),
            unit_cost: Number(row.unit_cost ?? 0),
            value_cents: Math.round(Number(row.value ?? 0)),
            // The average cost is denominated in the product's cost currency,
            // not the tenant's.
            currency_code: row.cost_currency || tenantCurrency,
          })),
          ...serialized.map((row): InventoryValueDetailRow => {
            const locationId = row.location_id ?? UNASSIGNED_LOCATION_ID;
            return {
              service_id: row.service_id,
              service_name: row.service_name ?? null,
              sku: row.sku ?? null,
              location_id: locationId,
              location_name: locationName(locationId),
              is_serialized: true,
              quantity: Number(row.quantity ?? 0),
              unit_cost: null,
              value_cents: Math.round(Number(row.value ?? 0)),
              currency_code: row.cost_currency || tenantCurrency,
            };
          }),
        ].sort(
          (a, b) =>
            (a.service_name ?? '').localeCompare(b.service_name ?? '') ||
            a.location_name.localeCompare(b.location_name),
        );

        const totalsByCurrency = new Map<string, InventoryValueCurrencyTotal>();
        for (const row of rows) {
          const total = totalsByCurrency.get(row.currency_code) ?? {
            currency_code: row.currency_code,
            quantity: 0,
            value_cents: 0,
          };
          total.quantity += row.quantity;
          total.value_cents += row.value_cents;
          totalsByCurrency.set(row.currency_code, total);
        }

        return {
          rows,
          totals: [...totalsByCurrency.values()].sort((a, b) => a.currency_code.localeCompare(b.currency_code)),
        };
      });
    });
  },
);

export interface MarginReportRow {
  service_id: string;
  service_name: string | null;
  sku: string | null;
  qty_sold: number;
  revenue_cents: number;
  cogs_cents: number;
  margin_cents: number;
  /** Percentage points, e.g. 42.5 for 42.5%; null when revenue is zero. */
  margin_pct: number | null;
}

export interface MarginReport {
  rows: MarginReportRow[];
  total_revenue_cents: number;
  total_cogs_cents: number;
  total_margin_cents: number;
  total_margin_pct: number | null;
  currency_code: string;
}

function normalizeReportBoundary(value: string | Date | undefined, endExclusive: boolean): string | Date | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (endExclusive && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const date = new Date(`${trimmed}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString();
  }
  return trimmed;
}

/**
 * Margin from sales-driven consume movements over an optional date window.
 * revenue = sold quantity × sales_order_lines.unit_price (joined via source_doc_id),
 * cogs = Σ(cogs_cost) on the consume movement, margin = revenue − cogs.
 */
export const marginReport = withAuth(
  async (user, { tenant }, filter?: { from?: string | Date; to?: string | Date }): Promise<MarginReport | InventoryReportingActionError> => {
    return withInventoryReportingActionErrors(async () => {
      await requireInvRead(user);
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const from = normalizeReportBoundary(filter?.from, false);
      const toExclusive = normalizeReportBoundary(filter?.to, true);
      // LATERAL joins are inexpressible through tenantJoin's column-pair API; the raw
      // SQL already carries the tenant distribution-key equality (sol.tenant = sm.tenant).
      const q = scopedDb.table('stock_movements as sm')
        .joinRaw(
          `LEFT JOIN LATERAL (
            SELECT sol.unit_price
            FROM sales_order_lines sol
            WHERE sol.tenant = sm.tenant
              AND sol.so_id = sm.source_doc_id
              AND sol.service_id = sm.service_id
            ORDER BY sol.created_at ASC, sol.so_line_id ASC
            LIMIT 1
          ) sol ON true`,
        );
      scopedDb.tenantJoin(q, 'service_catalog as sc', 'sm.service_id', 'sc.service_id', { type: 'left' });
      q.where({ 'sm.movement_type': 'consume', 'sm.source_doc_type': 'sales_order' });
      if (from) q.andWhere('sm.created_at', '>=', from);
      if (toExclusive) q.andWhere('sm.created_at', '<', toExclusive);

      const grouped = await q
        .select<{ service_id: string; service_name: string | null; sku: string | null; qty_sold: string; revenue_cents: string; cogs_cents: string }[]>(
          'sm.service_id as service_id',
          'sc.service_name as service_name',
          'sc.sku as sku',
          trx.raw('SUM(sm.quantity) as qty_sold'),
          trx.raw('SUM(sm.quantity * COALESCE(sol.unit_price, 0)) as revenue_cents'),
          trx.raw('SUM(COALESCE(sm.cogs_cost, 0)) as cogs_cents'),
        )
        .groupBy('sm.service_id', 'sc.service_name', 'sc.sku')
        .orderBy('sc.service_name', 'asc');

      const rows: MarginReportRow[] = grouped.map((r) => {
        const revenue = Math.round(Number(r.revenue_cents ?? 0));
        const cogs = Math.round(Number(r.cogs_cents ?? 0));
        const margin = revenue - cogs;
        return {
          service_id: r.service_id,
          service_name: r.service_name ?? null,
          sku: r.sku ?? null,
          qty_sold: Number(r.qty_sold ?? 0),
          revenue_cents: revenue,
          cogs_cents: cogs,
          margin_cents: margin,
          margin_pct: revenue === 0 ? null : (margin / revenue) * 100,
        };
      });

      const total_revenue_cents = rows.reduce((s, r) => s + r.revenue_cents, 0);
      const total_cogs_cents = rows.reduce((s, r) => s + r.cogs_cents, 0);
      const total_margin_cents = total_revenue_cents - total_cogs_cents;
      const currency_code = await resolveTenantCurrency(trx, tenant);
      return {
        rows,
        total_revenue_cents,
        total_cogs_cents,
        total_margin_cents,
        total_margin_pct: total_revenue_cents === 0 ? null : (total_margin_cents / total_revenue_cents) * 100,
        currency_code,
      };
      });
    });
  },
);

export interface ExpiringWarrantyRow {
  unit_id: string;
  service_id: string;
  service_name: string | null;
  serial_number: string;
  mac_address: string | null;
  status: string;
  location_id: string | null;
  client_id: string | null;
  asset_id: string | null;
  warranty_expires_at: string | Date;
  warranty_term: string | null;
}

/**
 * Serialized units whose warranty expires within `withinDays` from now
 * (deployed or in stock). Already-retired units are excluded.
 */
export const expiringWarrantyReport = withAuth(
  async (user, { tenant }, withinDays: number): Promise<ExpiringWarrantyRow[] | InventoryReportingActionError> => {
    return withInventoryReportingActionErrors(async () => {
      await requireInvRead(user);
      const days = Number.isFinite(withinDays) ? Math.max(0, Math.floor(withinDays)) : 0;
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const query = scopedDb.table('stock_units as su');
      scopedDb.tenantJoin(query, 'service_catalog as sc', 'su.service_id', 'sc.service_id', { type: 'left' });
      const rows = await query
        .whereNotNull('su.warranty_expires_at')
        .whereNot('su.status', 'retired')
        .andWhereRaw("su.warranty_expires_at <= (now() + (? || ' days')::interval)", [days])
        .select<ExpiringWarrantyRow[]>(
          'su.unit_id as unit_id',
          'su.service_id as service_id',
          'sc.service_name as service_name',
          'su.serial_number as serial_number',
          'su.mac_address as mac_address',
          'su.status as status',
          'su.location_id as location_id',
          'su.client_id as client_id',
          'su.asset_id as asset_id',
          'su.warranty_expires_at as warranty_expires_at',
          'su.warranty_term as warranty_term',
        )
        .orderBy('su.warranty_expires_at', 'asc');
      return rows;
      });
    });
  },
);

const OPEN_PO_STATUSES = ['draft', 'open', 'partially_received'] as const;
const OPEN_SO_STATUSES = ['draft', 'confirmed', 'partially_fulfilled', 'fulfilled', 'invoiced'] as const;

export interface OpenPosWidget {
  count: number;
  purchase_orders: IPurchaseOrder[];
}

/** Non-terminal purchase orders (not received/cancelled): count + list. */
export const openPosWidget = withAuth(async (user, { tenant }): Promise<OpenPosWidget | InventoryReportingActionError> => {
  return withInventoryReportingActionErrors(async () => {
    await requireInvRead(user);
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);
    const purchase_orders = (await scopedDb.table('purchase_orders')
      .whereIn('status', OPEN_PO_STATUSES as unknown as string[])
      .orderBy('order_date', 'desc')) as IPurchaseOrder[];
    return { count: purchase_orders.length, purchase_orders };
    });
  });
});

export interface OpenSosWidget {
  count: number;
  sales_orders: ISalesOrder[];
}

/** Non-terminal sales orders (not closed/cancelled): count + list. */
export const openSosWidget = withAuth(async (user, { tenant }): Promise<OpenSosWidget | InventoryReportingActionError> => {
  return withInventoryReportingActionErrors(async () => {
    await requireInvRead(user);
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);
    const sales_orders = (await scopedDb.table('sales_orders')
      .whereIn('status', OPEN_SO_STATUSES as unknown as string[])
      .orderBy('order_date', 'desc')) as ISalesOrder[];
    return { count: sales_orders.length, sales_orders };
    });
  });
});

/** One write-off/adjustment event for the owner's review (Sam review P2). */
export interface WriteOffRow {
  movement_id: string;
  created_at: string;
  movement_type: 'adjust' | 'retire';
  service_name: string | null;
  location_name: string | null;
  serial_number: string | null;
  /** Signed: negative = stock written off/out, positive = found/added. */
  quantity_delta: number;
  /** Signed, same sign as quantity_delta; best-known cost basis (movement, unit, then average). */
  value_cents: number;
  reason: string | null;
  performed_by: string | null;
  performed_by_name: string | null;
  /** Set when the adjustment came from an approved cycle count. */
  count_session_id: string | null;
}

export interface WriteOffByUser {
  user_id: string | null;
  name: string | null;
  events: number;
  losses_cents: number;
  gains_cents: number;
  net_cents: number;
}

export interface WriteOffReportData {
  from: string;
  to: string;
  currency_code: string;
  rows: WriteOffRow[];
  /** True when more events exist than the row cap; totals below still cover the FULL range. */
  truncated: boolean;
  by_user: WriteOffByUser[];
  total_losses_cents: number;
  total_gains_cents: number;
  net_cents: number;
}

const WRITE_OFF_ROW_CAP = 500;
const COUNT_SESSION_REASON_PREFIX = 'cycle_count: session ';

/**
 * Owner's audit-the-auditor report: every manual adjustment, retirement, and count
 * correction in a period, with who did it, why, and the dollars — plus per-user
 * totals so the person holding the approve button is himself reviewable.
 * Signs follow stock: negative = inventory written down.
 */
export const writeOffReport = withAuth(
  async (
    user,
    { tenant },
    opts?: { from?: string | null; to?: string | null },
  ): Promise<WriteOffReportData | InventoryReportingActionError> => {
    return withInventoryReportingActionErrors(async () => {
      await requireInvRead(user);
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const currency_code = await resolveTenantCurrency(trx, tenant);
      const to = opts?.to ? new Date(opts.to) : new Date();
      const from = opts?.from ? new Date(opts.from) : new Date(to.getTime() - 90 * 86_400_000);
      // End of the 'to' day, so a date-only input includes that whole day.
      const toEnd = new Date(to.getTime() + 86_399_999);

      // Signed delta: adjust honors its to/from direction; retire is always stock-out.
      const deltaExpr = `CASE
        WHEN sm.movement_type = 'retire' THEN -sm.quantity
        WHEN sm.to_location_id IS NOT NULL THEN sm.quantity
        ELSE -sm.quantity
      END`;
      const costExpr = 'COALESCE(sm.unit_cost, su.unit_cost, pis.average_cost, 0)';

      const base = () => {
        const q = scopedDb.table('stock_movements as sm');
        scopedDb.tenantJoin(q, 'stock_units as su', 'su.unit_id', 'sm.unit_id', { type: 'left' });
        scopedDb.tenantJoin(q, 'product_inventory_settings as pis', 'pis.service_id', 'sm.service_id', { type: 'left' });
        return q
          .whereIn('sm.movement_type', ['adjust', 'retire'])
          .whereBetween('sm.created_at', [from.toISOString(), toEnd.toISOString()]);
      };

      const rowsQuery = base();
      scopedDb.tenantJoin(rowsQuery, 'service_catalog as sc', 'sc.service_id', 'sm.service_id', { type: 'left' });
      // A movement references at most one of from/to location; two joins + COALESCE
      // replace a single join on COALESCE(from, to), which tenantJoin cannot express.
      scopedDb.tenantJoin(rowsQuery, 'stock_locations as floc', 'floc.location_id', 'sm.from_location_id', { type: 'left' });
      scopedDb.tenantJoin(rowsQuery, 'stock_locations as tloc', 'tloc.location_id', 'sm.to_location_id', { type: 'left' });
      scopedDb.tenantJoin(rowsQuery, 'users as u', 'u.user_id', 'sm.performed_by', { type: 'left' });
      const rowsRaw = await rowsQuery
        .orderBy('sm.created_at', 'desc')
        .limit(WRITE_OFF_ROW_CAP + 1)
        .select<any[]>(
          'sm.movement_id',
          'sm.created_at',
          'sm.movement_type',
          'sm.reason',
          'sm.performed_by',
          'sc.service_name',
          trx.raw('COALESCE(floc.name, tloc.name) as location_name'),
          'su.serial_number',
          trx.raw(`${deltaExpr} as quantity_delta`),
          trx.raw(`(${deltaExpr}) * ${costExpr} as value_cents`),
          trx.raw(
            "COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.username) as performed_by_name",
          ),
        );

      const truncated = rowsRaw.length > WRITE_OFF_ROW_CAP;
      const rows: WriteOffRow[] = rowsRaw.slice(0, WRITE_OFF_ROW_CAP).map((r) => ({
        movement_id: r.movement_id,
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        movement_type: r.movement_type,
        service_name: r.service_name ?? null,
        location_name: r.location_name ?? null,
        serial_number: r.serial_number ?? null,
        quantity_delta: Number(r.quantity_delta),
        value_cents: Math.round(Number(r.value_cents)),
        reason: r.reason ?? null,
        performed_by: r.performed_by ?? null,
        performed_by_name: r.performed_by_name ?? null,
        count_session_id: r.reason?.startsWith(COUNT_SESSION_REASON_PREFIX)
          ? r.reason.slice(COUNT_SESSION_REASON_PREFIX.length)
          : null,
      }));

      // Totals aggregate over the FULL range (not the display cap) — a capped list must
      // never quietly understate the money.
      const aggQuery = base();
      scopedDb.tenantJoin(aggQuery, 'users as u', 'u.user_id', 'sm.performed_by', { type: 'left' });
      const agg = await aggQuery
        .groupBy('sm.performed_by', 'u.first_name', 'u.last_name', 'u.username')
        .select<any[]>(
          'sm.performed_by',
          trx.raw(
            "COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.username) as name",
          ),
          trx.raw('COUNT(*) as events'),
          trx.raw(`COALESCE(SUM(CASE WHEN (${deltaExpr}) < 0 THEN (${deltaExpr}) * ${costExpr} ELSE 0 END), 0) as losses_cents`),
          trx.raw(`COALESCE(SUM(CASE WHEN (${deltaExpr}) > 0 THEN (${deltaExpr}) * ${costExpr} ELSE 0 END), 0) as gains_cents`),
        );
      const by_user: WriteOffByUser[] = agg
        .map((a) => ({
          user_id: a.performed_by ?? null,
          name: a.name ?? null,
          events: Number(a.events),
          losses_cents: Math.round(Number(a.losses_cents)),
          gains_cents: Math.round(Number(a.gains_cents)),
          net_cents: Math.round(Number(a.losses_cents)) + Math.round(Number(a.gains_cents)),
        }))
        .sort((a, b) => a.losses_cents - b.losses_cents);

      const total_losses_cents = by_user.reduce((s, u) => s + u.losses_cents, 0);
      const total_gains_cents = by_user.reduce((s, u) => s + u.gains_cents, 0);
      return {
        from: from.toISOString(),
        to: toEnd.toISOString(),
        currency_code,
        rows,
        truncated,
        by_user,
        total_losses_cents,
        total_gains_cents,
        net_cents: total_losses_cents + total_gains_cents,
      };
      });
    });
  },
);
