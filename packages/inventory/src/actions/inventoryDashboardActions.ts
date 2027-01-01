'use server';

import { Knex } from 'knex';
import { withTransaction, createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { resolveEffectiveTimeZone } from '@alga-psa/db';
import { toCalendarDateStringInTimeZone } from '@alga-psa/core';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  permissionError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  queryBillCreep,
  queryCountApprovals,
  queryDeadStock,
  queryDeployments,
  queryGhostWeek,
  queryOverdueLoaners,
  queryOverdueAdvanceVendorReturns,
  queryInboundTransfers,
  queryInvoicedWeek,
  queryOpenVendorBills,
  queryQuotePipeline,
  queryQuotePriceCreep,
  queryRmaReceivables,
  querySalesOrderPipeline,
  querySalesOrderPriceCreep,
  queryUnbilled,
  queryValueWowDeltaByCurrency,
  queryVanJobsToday,
  queryVanTechNames,
  queryWarrantyExpiring,
  type DeadStock,
  type DeploymentRow,
  type MoneyByCurrency,
  type Pipeline,
  type RmaReceivables,
  type UnbilledSoRow,
  totalMoneyByCurrency,
} from '../lib/dashboardQueries';
import { ghostTicketNarrowing } from '../lib/ghostUsageScope';
import { limitToClientsOrNone, resolveDashboardAccess } from '../lib/dashboardAccess';
import { resolveTenantCurrency } from '../lib/tenantCurrency';
import {
  createRmaReadNarrowing,
  filterReadableRmaCases,
  readDeadUnitsOwed,
  resolveRmaReadScope,
} from '../lib/rma/rmaReadAccess';
import { overdueVendorReturnAttention } from '../lib/overdueVendorReturnAttention';

/**
 * Consolidated data feed for the Inventory dashboard ("money before lunch").
 * One transaction. All monetary values are integer cents.
 *
 * `inventory:read` opens the dashboard; each section drawn from another record also
 * needs that record's read permission, and client-owned rows are limited to the
 * viewer's clients (lib/dashboardAccess.ts). A section the viewer may not read is
 * `null` and was never queried; an empty section they may read is not null.
 * Totals are summed from emitted data only.
 * Composition + derivations: docs/plans/2026-07-06-inventory-dashboard-ui-plan.md
 * (widget catalogue in design §8 / PRD §9).
 *
 * Attention rows are STRUCTURED (kind + params), never pre-rendered English —
 * the client composes the copy through i18n. Adding a row source means adding
 * a kind here and its templates in features/inventory locales.
 */

export type AttentionBand = 'red' | 'amber' | 'info';
export type AttentionCategory = 'money' | 'fulfillment' | 'field' | 'ops';

export type AttentionKind =
  | 'unbilled_so'
  | 'unbilled_dropship'
  | 'cutover'
  | 'van_shortage'
  | 'overdue_loaner'
  | 'ghost_tech'
  | 'rma_vendor'
  | 'rma_client'
  | 'rma_vendor_return'
  | 'price_creep_so'
  | 'price_creep_quotes'
  | 'price_creep_bill'
  | 'bills_overdue'
  | 'count_approval'
  | 'stock_low'
  | 'stock_out'
  | 'po_partial'
  | 'warranty'
  | 'dead_stock';

export type AttentionActionKey =
  | 'invoice'
  | 'viewSo'
  | 'trackTransfer'
  | 'recall'
  | 'review'
  | 'chase'
  | 'openStaging'
  | 'requote'
  | 'reviewBill'
  | 'approve'
  | 'reorder'
  | 'createPo'
  | 'receive'
  | 'shipReplacement'
  | 'view';

export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  band: AttentionBand;
  category: AttentionCategory;
  /** Linked entity leading the row (client / vendor / tech / van / SO# / location). */
  name: string | null;
  /** Where the name links to; null renders the name as plain text. */
  href: string | null;
  /** Kind-specific interpolation values for the title/meta templates. */
  params: Record<string, string | number>;
  amount_cents: number | null;
  age_days: number | null;
  action: { key: AttentionActionKey; href: string; primary?: boolean };
}

export interface ReceivingPo {
  po_id: string;
  po_number: string;
  vendor_name: string | null;
  status: string;
  ordered: number;
  received: number;
  total_value: number;
  outstanding_value: number;
  expected_date: string | null;
}

export interface InventoryDashboardData {
  /** Tenant default billing currency (ISO 4217) for money formatting. */
  currency_code: string;
  header: {
    branch_count: number;
    van_count: number;
    tech_count: number;
    attention_count: number;
    urgent_count: number;
    /** D5 — Σ red-band row dollars + unbilled total (unbilled rows counted once). */
    in_play_cents: number;
  };
  /** Null when the viewer may see neither sales orders nor tickets. */
  unbilled: {
    total: number;
    top_so: UnbilledSoRow | null;
    /** Sales order rows; null when sales orders are withheld. */
    other_so: { count: number; amount: number } | null;
    dropship: { so_count: number; amount: number } | null;
    /** Null when tickets are withheld. */
    ghost: { count: number; amount: number | null } | null;
  } | null;
  /** Null when there is neither a margin figure nor a price creep notice to show. */
  margin_mtd: (MarginFigures | NoMarginFigures) & {
    price_creep: {
      at_risk: number;
      /** Null when quotes are withheld. */
      quote_count: number | null;
      /** Null when sales orders are withheld. */
      so_numbers: string[] | null;
    } | null;
  } | null;
  rma_receivables: RmaReceivables;
  attention: AttentionItem[];
  deployments: DeploymentRow[] | null;
  /** Each stage is null when its source is withheld. */
  pipeline: {
    quotes: Pipeline['quotes'] | null;
    booked: Pipeline['booked'] | null;
    fulfilling: Pipeline['fulfilling'] | null;
    invoiced_week: number | null;
  } | null;
  receiving_today: {
    count: number;
    amount: number;
    more_week: number;
    pos: Array<{ po_id: string; po_number: string; vendor_name: string | null; amount: number; hot: boolean }>;
    /** Feeder PO landing with ≤1 day of slack before a cutover. */
    flag: { po_number: string; client_name: string | null; client_id: string | null; slack_days: number } | null;
  } | null;
  ghost_week: {
    count: number;
    est_total: number | null;
    techs: Array<{ name: string; count: number; est: number | null }>;
  } | null;
  footer: {
    /**
     * The value fields and dead stock are tenant-wide stock value, so they are withheld (null) from
     * client-restricted viewers, as the Inventory Value report is.
     * Legacy total; use value_by_currency for display so non-2-decimal currencies keep their scale.
     */
    value: number | null;
    value_by_currency: MoneyByCurrency[] | null;
    /** Legacy total; use wow_delta_by_currency for display. */
    wow_delta: number | null;
    wow_delta_by_currency: MoneyByCurrency[] | null;
    on_hand_units: number;
    serialized_units: number;
    dead_stock: DeadStock | null;
    week: { received: number; deployed: number; transfers: number; rmas: number };
  };
}

interface MarginFigures {
  revenue: number;
  cogs: number;
  margin: number;
  margin_pct: number;
  /** Same MTD window shifted one month back; null when last month had no revenue. */
  prev_month_pct: number | null;
}

/** Margin figures withheld: no sales order access, or a client-restricted viewer (as the Margin report). */
type NoMarginFigures = { [K in keyof MarginFigures]: null };

const OPEN_PO_STATUSES = ['draft', 'open', 'partially_received'];

export type InventoryDashboardActionError = ActionPermissionError;

function etaLabel(expected: Date | string | null | undefined): string | null {
  if (!expected) return null;
  const d = new Date(expected);
  if (Number.isNaN(d.getTime())) return null;
  const today = new Date();
  const days = Math.round((d.getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / 86_400_000);
  if (days < 0) return `${Math.abs(days)}d overdue`;
  if (days === 0) return 'ETA today';
  if (days === 1) return 'ETA tomorrow';
  return `ETA ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

const ROUTES = {
  salesOrders: '/msp/inventory/sales-orders',
  salesOrdersInvoiceable: '/msp/inventory/sales-orders?attention=invoiceable',
  purchaseOrders: '/msp/inventory/purchase-orders',
  purchaseOrdersPartial: '/msp/inventory/purchase-orders?status=partially_received',
  rma: '/msp/inventory/rma',
  rmaVendorCredits: '/msp/inventory/rma?status=sent_to_vendor',
  rmaDeadUnitsOwed: '/msp/inventory/rma?status=dead_unit_owed',
  loaners: '/msp/inventory/loaners',
  transfers: '/msp/inventory/transfers',
  ghostUsage: '/msp/inventory/ghost-usage',
  vendorBills: '/msp/inventory/vendor-bills',
  counts: '/msp/inventory/counts',
  units: '/msp/inventory/units',
  stock: '/msp/inventory/stock',
  stockAttention: '/msp/inventory/stock?attention=1',
  quotes: '/msp/billing?tab=quotes',
  client: (id: string) => `/msp/clients/${id}`,
} as const;

function mergeMoneyBuckets(rows: Array<{ currency_code: string | null; amount: unknown }>, fallbackCurrency: string): MoneyByCurrency[] {
  const byCurrency = new Map<string, number>();
  for (const row of rows) {
    const currency = row.currency_code?.trim() || fallbackCurrency;
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + Math.round(Number(row.amount ?? 0)));
  }
  return [...byCurrency.entries()]
    .map(([currency_code, amount]) => ({ currency_code, amount }))
    .filter((row) => row.amount !== 0)
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.currency_code.localeCompare(b.currency_code));
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export const getInventoryDashboardData = withAuth(async (user, { tenant }): Promise<InventoryDashboardData | InventoryDashboardActionError> => {
  if (!(await hasPermission(user, 'inventory', 'read'))) {
    return permissionError('Permission denied: inventory read required', 'features/inventory:errors.permissions.inventoryRead');
  }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const { can, scope } = await resolveDashboardAccess(trx, tenant, user);
    // Tenant-wide stock value has no per-client rows to narrow to.
    const seesStockValue = !scope.narrowed;

    /* ---- locations / header counts ---- */
    const locations = await trx('stock_locations')
      .where({ tenant, is_active: true })
      .select<{ location_id: string; name: string; location_type: string; assigned_user_id: string | null }[]>(
        'location_id',
        'name',
        'location_type',
        'assigned_user_id',
      );
    const vans = locations.filter((l) => l.location_type === 'van');
    const branch_count = locations.length - vans.length;

    const techRow = await trx('users')
      .where({ tenant, user_type: 'internal', is_inactive: false })
      .count<{ c: string }>('* as c')
      .first();
    const tech_count = Number(techRow?.c ?? 0);

    /* ---- tenant default billing currency (money formatting) ---- */
    const currency_code = await resolveTenantCurrency(trx, tenant);

    /* ---- on-hand value + units (footer) ----
       Same stock as the Inventory Value report, so units filed at no location count here too. */
    let footerValueByCurrency: MoneyByCurrency[] | null = null;
    if (seesStockValue) {
      const settingsCurrency = trx.raw("COALESCE(NULLIF(pis.cost_currency, ''), ?) as currency_code", [currency_code]);
      const nonSerValueRows = await trx('stock_levels as sl')
        .join('product_inventory_settings as pis', function () {
          this.on('sl.service_id', '=', 'pis.service_id').andOn('sl.tenant', '=', 'pis.tenant');
        })
        .where({ 'sl.tenant': tenant, 'pis.is_serialized': false })
        .andWhere('sl.quantity_on_hand', '>', 0)
        .groupBy('currency_code')
        .select<{ currency_code: string | null; value: string }[]>(
          settingsCurrency,
          trx.raw('COALESCE(SUM(sl.quantity_on_hand * COALESCE(pis.average_cost, 0)),0) as value'),
        );
      const unitCurrency = trx.raw("COALESCE(NULLIF(su.cost_currency, ''), NULLIF(pis.cost_currency, ''), ?) as currency_code", [currency_code]);
      const serValueRows = await trx('stock_units as su')
        .leftJoin('product_inventory_settings as pis', function () {
          this.on('su.service_id', '=', 'pis.service_id').andOn('su.tenant', '=', 'pis.tenant');
        })
        .where({ 'su.tenant': tenant, 'su.status': 'in_stock' })
        .groupBy('currency_code')
        .select<{ currency_code: string | null; value: string }[]>(
          unitCurrency,
          trx.raw('COALESCE(SUM(COALESCE(su.unit_cost,0)),0) as value'),
        );
      footerValueByCurrency = mergeMoneyBuckets(
        [
          ...nonSerValueRows.map((row) => ({ currency_code: row.currency_code, amount: row.value })),
          ...serValueRows.map((row) => ({ currency_code: row.currency_code, amount: row.value })),
        ],
        currency_code,
      );
    }

    const onHandRow = await trx('stock_levels').where({ tenant }).sum<{ s: string }>('quantity_on_hand as s').first();
    const serCountRow = await trx('stock_units').where({ tenant, status: 'in_stock' }).count<{ c: string }>('* as c').first();

    /* ---- open POs (receiving) ---- */
    const poRows: any[] = !can.purchaseOrders ? [] : await trx('purchase_orders as po')
      .leftJoin('vendors as v', function () {
        this.on('po.vendor_id', '=', 'v.vendor_id').andOn('po.tenant', '=', 'v.tenant');
      })
      .leftJoin('purchase_order_lines as l', function () {
        this.on('po.po_id', '=', 'l.po_id').andOn('po.tenant', '=', 'l.tenant');
      })
      .where({ 'po.tenant': tenant })
      .whereIn('po.status', OPEN_PO_STATUSES)
      .modify((q) => limitToClientsOrNone(q, scope, 'purchase_orders', 'po', 'drop_ship_client_id'))
      .groupBy('po.po_id', 'po.po_number', 'po.status', 'po.expected_date', 'po.order_date', 'v.vendor_name')
      .orderBy('po.order_date', 'desc')
      .select<any[]>(
        'po.po_id as po_id',
        'po.po_number as po_number',
        'po.status as status',
        'po.expected_date as expected_date',
        'v.vendor_name as vendor_name',
        trx.raw('COALESCE(SUM(l.quantity_ordered),0) as ordered'),
        trx.raw('COALESCE(SUM(l.quantity_received),0) as received'),
        trx.raw('COALESCE(SUM(l.quantity_ordered * l.unit_cost),0) as total_value'),
        trx.raw('COALESCE(SUM((l.quantity_ordered - l.quantity_received) * l.unit_cost),0) as outstanding_value'),
      );
    const openPos: ReceivingPo[] = poRows.map((r) => ({
      po_id: r.po_id,
      po_number: r.po_number,
      vendor_name: r.vendor_name ?? null,
      status: r.status,
      ordered: Number(r.ordered),
      received: Number(r.received),
      total_value: Number(r.total_value),
      outstanding_value: Number(r.outstanding_value),
      expected_date: r.expected_date ? new Date(r.expected_date).toISOString() : null,
    }));

    /* ---- margin MTD + previous MTD ---- */
    // Consume movements carry the SO id (not the line id) in source_doc_id, so the line
    // price is resolved by (so_id, service_id). LATERAL … LIMIT 1 prevents fan-out when
    // an SO repeats a service across lines (the movement can't tell them apart anyway).
    const marginQuery = (fromExpr: string, toExpr: string | null) => {
      let q = trx('stock_movements as sm')
        .joinRaw(
          `LEFT JOIN LATERAL (
            SELECT l.unit_price FROM sales_order_lines l
            WHERE l.tenant = sm.tenant AND l.so_id = sm.source_doc_id AND l.service_id = sm.service_id
            ORDER BY l.created_at ASC LIMIT 1
          ) sol ON true`,
        )
        .where({ 'sm.tenant': tenant, 'sm.movement_type': 'consume', 'sm.source_doc_type': 'sales_order' })
        .andWhereRaw(`sm.created_at >= ${fromExpr}`);
      if (toExpr) q = q.andWhereRaw(`sm.created_at < ${toExpr}`);
      return q
        .select<{ revenue: string; cogs: string }[]>(
          trx.raw('COALESCE(SUM(sm.quantity * COALESCE(sol.unit_price,0)),0) as revenue'),
          trx.raw('COALESCE(SUM(COALESCE(sm.cogs_cost,0)),0) as cogs'),
        )
        .first();
    };
    const marginFigures = async (): Promise<MarginFigures> => {
      const marginRow = await marginQuery("date_trunc('month', now())", null);
      // "vs last mo" compares like-for-like: the same month-to-date window, one month back.
      const prevMarginRow = await marginQuery("date_trunc('month', now()) - interval '1 month'", "now() - interval '1 month'");
      const revenue = Math.round(Number(marginRow?.revenue ?? 0));
      const cogs = Math.round(Number(marginRow?.cogs ?? 0));
      const margin = revenue - cogs;
      const prevRevenue = Math.round(Number(prevMarginRow?.revenue ?? 0));
      return {
        revenue,
        cogs,
        margin,
        margin_pct: revenue > 0 ? (margin / revenue) * 100 : 0,
        prev_month_pct:
          prevRevenue > 0 ? ((prevRevenue - Math.round(Number(prevMarginRow?.cogs ?? 0))) / prevRevenue) * 100 : null,
      };
    };
    // Withheld from client-restricted viewers, as the Margin report is.
    const margin = can.salesOrders && !scope.narrowed ? await marginFigures() : null;

    /* ---- week activity (footer) ---- */
    const wk = await trx('stock_movements')
      .where({ tenant })
      .andWhereRaw("created_at >= now() - interval '7 days'")
      .select<{ received: string; deployed: string; transfers: string }[]>(
        trx.raw("COALESCE(SUM(quantity) FILTER (WHERE movement_type='receipt'),0) as received"),
        trx.raw("COALESCE(SUM(quantity) FILTER (WHERE movement_type='consume'),0) as deployed"),
        trx.raw("COUNT(*) FILTER (WHERE movement_type='transfer_out') as transfers"),
      )
      .first();

    /* ---- RMA read scope: every RMA row and RMA-derived number below is limited to readable cases ---- */
    // The RMA rule is applied along with the dashboard's client scope, never instead of it.
    const rmaReadScope = await resolveRmaReadScope(user);
    const rmaNarrowing = await createRmaReadNarrowing(trx, tenant, user, rmaReadScope);
    const narrowRmaCases = (query: Knex.QueryBuilder): void => {
      rmaNarrowing.apply(query);
    };
    const readableRmaCases = <T extends Parameters<typeof filterReadableRmaCases>[3][number]>(rows: T[]) =>
      filterReadableRmaCases(trx, tenant, user, rows, rmaReadScope);

    const rmaWkQuery = trx('rma_cases as r')
      .leftJoin('clients as c', function () {
        this.on('r.client_id', '=', 'c.client_id').andOn('r.tenant', '=', 'c.tenant');
      })
      .where({ 'r.tenant': tenant })
      .modify((q) => limitToClientsOrNone(q, scope, 'rma_cases', 'r'))
      .andWhereRaw("r.opened_at >= now() - interval '7 days'")
      .select<any[]>('r.asset_id as asset_id', 'r.client_id as client_id', 'r.returned_unit_id as returned_unit_id');
    narrowRmaCases(rmaWkQuery);
    const rmaWkRows = await readableRmaCases<any>(await rmaWkQuery);

    /* ---- D1–D9 derivations ---- */
    // A withheld source is not queried. Client-owned sources are narrowed in SQL by the queries themselves.
    // The ghost funnel takes the same ticket predicate as the Ghost Usage report it leads to; without it
    // the tile would count tickets the report does not list.
    const ghost_week = can.tickets
      ? await queryGhostWeek(trx, tenant, scope, await ghostTicketNarrowing(trx, tenant, user, scope))
      : null;
    const unbilled = can.salesOrders ? await queryUnbilled(trx, tenant, scope) : null;
    const soCreep = can.salesOrders ? await querySalesOrderPriceCreep(trx, tenant, scope) : null;
    const quoteCreep = can.billing ? await queryQuotePriceCreep(trx, tenant, scope) : null;
    const creepAtRisk = (soCreep ?? []).reduce((s, r) => s + r.at_risk, 0) + (quoteCreep?.at_risk ?? 0);
    const price_creep = creepAtRisk > 0
      ? {
          at_risk: creepAtRisk,
          quote_count: quoteCreep ? quoteCreep.count : null,
          so_numbers: soCreep ? soCreep.slice(0, 2).map((s) => s.so_number) : null,
        }
      : null;
    const rma_receivables = await queryRmaReceivables(trx, tenant, scope, narrowRmaCases, readableRmaCases);
    const effectiveTimeZone = await resolveEffectiveTimeZone(trx, tenant, user.user_id);
    const today = toCalendarDateStringInTimeZone(new Date(), effectiveTimeZone);
    const overdueVendorReturnRows = rmaReadScope.allowed
      ? await queryOverdueAdvanceVendorReturns(trx, tenant, scope, today, narrowRmaCases)
      : [];
    const readableOverdueVendorReturns = await readableRmaCases(overdueVendorReturnRows);
    // Feeders, backorders and at-risk status all come from purchase orders.
    const deployments = can.salesOrders
      ? await queryDeployments(trx, tenant, scope, { includeFeeders: can.purchaseOrders })
      : null;
    const quotePipeline = can.billing ? await queryQuotePipeline(trx, tenant, scope) : null;
    const soPipeline = can.salesOrders
      ? await querySalesOrderPipeline(trx, tenant, scope, { includeBlocked: can.purchaseOrders })
      : null;
    const invoicedWeek = can.billing ? await queryInvoicedWeek(trx, tenant, scope) : null;
    const deadStock = seesStockValue ? await queryDeadStock(trx, tenant, currency_code) : null;
    const wowDeltaByCurrency = seesStockValue ? await queryValueWowDeltaByCurrency(trx, tenant, currency_code) : null;
    const overdueLoaners = await queryOverdueLoaners(trx, tenant, scope);
    const countApprovals = can.cycleCounts ? await queryCountApprovals(trx, tenant) : [];
    const billCreep = can.vendorBills ? await queryBillCreep(trx, tenant, scope) : [];
    const warranty = await queryWarrantyExpiring(trx, tenant, scope);

    /* ---- low / out of stock (existing signal, now split van vs branch) ---- */
    const lowRows = await trx('stock_levels as sl')
      .join('product_inventory_settings as pis', function () {
        this.on('sl.service_id', '=', 'pis.service_id').andOn('sl.tenant', '=', 'pis.tenant');
      })
      .join('service_catalog as sc', function () {
        this.on('sl.service_id', '=', 'sc.service_id').andOn('sl.tenant', '=', 'sc.tenant');
      })
      .leftJoin('stock_locations as loc', function () {
        this.on('sl.location_id', '=', 'loc.location_id').andOn('sl.tenant', '=', 'loc.tenant');
      })
      .where({ 'sl.tenant': tenant, 'pis.track_stock': true })
      .whereRaw('COALESCE(sl.reorder_point, pis.reorder_point) IS NOT NULL')
      .whereRaw('(sl.quantity_on_hand - sl.reserved_quantity - sl.held_quantity) <= COALESCE(sl.reorder_point, pis.reorder_point)')
      .select<any[]>(
        'sc.service_name as service_name',
        'loc.name as location_name',
        'loc.location_type as location_type',
        trx.raw('(sl.quantity_on_hand - sl.reserved_quantity - sl.held_quantity) as available'),
        trx.raw('COALESCE(sl.reorder_point, pis.reorder_point) as reorder_point'),
        'sl.service_id as service_id',
        'sl.location_id as location_id',
      )
      .orderByRaw('(sl.quantity_on_hand - sl.reserved_quantity - sl.held_quantity) asc');
    const vanShortages = lowRows.filter((r) => r.location_type === 'van');
    const branchShortages = lowRows.filter((r) => r.location_type !== 'van');
    const shortVans = vans.filter((v) => vanShortages.some((s) => s.location_id === v.location_id));
    const scheduleVans = shortVans.filter(
      (v) => can.allSchedules || (can.ownSchedule && v.assigned_user_id === user.user_id),
    );
    const scheduleVisible = new Set(scheduleVans.map((v) => v.location_id));
    const techNames = await queryVanTechNames(trx, tenant, shortVans);
    const jobsToday = await queryVanJobsToday(trx, tenant, scheduleVans);
    const inboundTransfers = can.transfers ? await queryInboundTransfers(trx, tenant, shortVans) : null;

    /* ---- dead units owed to clients (advance replacement) ---- */
    // Stock-unit track only; advance-track vendor return deadlines have their own attention signal above.
    const deadOwedRows = await readDeadUnitsOwed(trx, tenant, user);

    /* ---- open vendor bills aging (widget demoted to a stream row) ---- */
    const billRows = can.vendorBills ? await queryOpenVendorBills(trx, tenant, scope) : [];
    const nowMs = Date.now();
    let overdueBillCount = 0;
    let overdueBillTotal = 0;
    let oldestOverdueDays = 0;
    for (const b of billRows) {
      if (b.due_date && new Date(b.due_date).getTime() < nowMs) {
        overdueBillCount += 1;
        overdueBillTotal += Number(b.total_amount ?? 0);
        oldestOverdueDays = Math.max(oldestOverdueDays, Math.floor((nowMs - new Date(b.due_date).getTime()) / 86_400_000));
      }
    }

    /* ---- attention stream assembly ---- */
    const attention: AttentionItem[] = [];

    // Unbilled shipments — every from-stock SO with goods out ahead of the invoice.
    for (const so of unbilled?.from_stock.rows ?? []) {
      attention.push({
        id: `so-${so.so_id}`,
        kind: 'unbilled_so',
        band: 'red',
        category: 'money',
        name: so.client_name ?? so.so_number,
        href: so.client_id ? ROUTES.client(so.client_id) : ROUTES.salesOrders,
        params: {
          so_number: so.so_number,
          line_count: so.line_count,
          fully_shipped: so.fully_shipped ? 1 : 0,
          ...(so.shipped_days_ago != null ? { shipped_days_ago: so.shipped_days_ago } : {}),
        },
        amount_cents: so.amount,
        age_days: so.shipped_days_ago,
        action: { key: 'invoice', href: ROUTES.salesOrdersInvoiceable, primary: true },
      });
    }
    if (unbilled && unbilled.dropship.so_count > 0) {
      attention.push({
        id: 'unbilled-dropship',
        kind: 'unbilled_dropship',
        band: 'red',
        category: 'money',
        name: null,
        href: null,
        params: { so_count: unbilled.dropship.so_count },
        amount_cents: unbilled.dropship.amount,
        age_days: null,
        action: { key: 'invoice', href: ROUTES.salesOrdersInvoiceable, primary: true },
      });
    }

    // Cutovers (D1) — at-risk are red, staging amber; ready stays out of the stream.
    for (const dep of deployments ?? []) {
      if (dep.status === 'ready') continue;
      attention.push({
        id: `cutover-${dep.so_id}`,
        kind: 'cutover',
        band: dep.status === 'at_risk' ? 'red' : 'amber',
        category: 'fulfillment',
        name: dep.client_name ?? dep.so_number,
        href: dep.client_id ? ROUTES.client(dep.client_id) : ROUTES.salesOrders,
        params: {
          so_number: dep.so_number,
          ship_date: dep.ship_date,
          days_out: dep.days_out,
          ordered: dep.ordered,
          staged: dep.staged,
          done: dep.done,
          ...(dep.backordered != null ? { backordered: dep.backordered } : {}),
          readiness_pct: dep.readiness_pct,
          at_risk: dep.status === 'at_risk' ? 1 : 0,
          ...(dep.feeder
            ? {
                po_number: dep.feeder.po_number,
                ...(dep.feeder.eta ? { feeder_eta: dep.feeder.eta } : {}),
                ...(dep.feeder.slack_days != null ? { slack_days: dep.feeder.slack_days } : {}),
              }
            : {}),
        },
        amount_cents: null,
        age_days: dep.days_out,
        action:
          dep.status === 'at_risk'
            ? { key: 'viewSo', href: ROUTES.salesOrders }
            : { key: 'openStaging', href: ROUTES.salesOrders },
      });
    }

    // Van shortages (D8) — red when the van is dry and the tech has jobs today.
    for (const s of vanShortages) {
      const avail = Number(s.available);
      // Null when the tech's schedule is withheld: the row stays amber, so its colour reveals nothing.
      const jobs = scheduleVisible.has(s.location_id) ? (jobsToday.get(s.location_id) ?? 0) : null;
      const inbound = inboundTransfers?.get(s.location_id) ?? null;
      const tech = techNames.get(s.location_id) ?? null;
      attention.push({
        id: `van-${s.service_id}-${s.location_id}`,
        kind: 'van_shortage',
        band: avail <= 0 && jobs != null && jobs > 0 ? 'red' : 'amber',
        category: 'field',
        name: tech ? `${s.location_name} · ${tech}` : (s.location_name ?? null),
        href: ROUTES.stockAttention,
        params: {
          service_name: s.service_name,
          available: avail,
          reorder_point: Number(s.reorder_point),
          ...(jobs != null ? { jobs_today: jobs } : {}),
          in_transit: inbound ? 1 : 0,
          ...(inbound?.from_name ? { transfer_from: inbound.from_name } : {}),
          ...(inbound ? { dispatched_at: inbound.dispatched_at } : {}),
        },
        amount_cents: null,
        age_days: null,
        action: inbound ? { key: 'trackTransfer', href: ROUTES.transfers } : { key: 'reorder', href: ROUTES.stockAttention },
      });
    }

    // Overdue loaners (D6) — chargeable metal sitting at a client past its date.
    for (const l of overdueLoaners) {
      attention.push({
        id: `loaner-${l.unit_id}`,
        kind: 'overdue_loaner',
        band: 'red',
        category: 'money',
        name: l.client_name,
        href: l.client_id ? ROUTES.client(l.client_id) : ROUTES.loaners,
        params: {
          service_name: l.service_name ?? '',
          due_at: l.due_at,
          overdue_days: l.overdue_days,
          ...(l.serial_number ? { serial_number: l.serial_number } : {}),
          ...(l.contact_name ? { contact_name: l.contact_name } : {}),
        },
        amount_cents: l.unit_cost,
        age_days: l.overdue_days,
        action: { key: 'recall', href: ROUTES.loaners },
      });
    }

    // Ghost usage (D3) — the top tech this week gets a row; the tile has the rest.
    const topGhostTech = ghost_week?.techs[0];
    if (topGhostTech) {
      attention.push({
        id: 'ghost-top-tech',
        kind: 'ghost_tech',
        band: 'amber',
        category: 'money',
        name: topGhostTech.name,
        href: ROUTES.ghostUsage,
        params: { count: topGhostTech.count },
        amount_cents: topGhostTech.est,
        age_days: null,
        action: { key: 'review', href: ROUTES.ghostUsage },
      });
    }

    // Vendor-owed RMAs — nothing owed sits quiet; oldest first.
    for (const r of [...rma_receivables.rows]) {
      attention.push({
        id: `rma-vendor-${r.rma_id}`,
        kind: 'rma_vendor',
        band: 'amber',
        category: 'money',
        name: r.vendor_name,
        href: ROUTES.rmaVendorCredits,
        params: {
          ...(r.rma_reference ? { rma_reference: r.rma_reference } : {}),
          ...(r.service_name ? { service_name: r.service_name } : {}),
          ...(r.age_days != null ? { age_days: r.age_days } : {}),
        },
        amount_cents: r.amount,
        age_days: r.age_days,
        action: { key: 'chase', href: ROUTES.rmaVendorCredits },
      });
    }

    // Advance-track warranty returns are obligations to the vendor, separate from stock/client dead-unit debts.
    attention.push(...overdueVendorReturnAttention(readableOverdueVendorReturns));

    // Dead units owed to clients (advance replacement clock).
    for (const r of deadOwedRows) {
      const daysRemaining = r.dead_unit_due_date ? Math.ceil((new Date(r.dead_unit_due_date).getTime() - nowMs) / 86_400_000) : null;
      const urgent = daysRemaining != null && daysRemaining <= 2;
      attention.push({
        id: `rma-client-${r.rma_id}`,
        kind: 'rma_client',
        band: urgent ? 'red' : 'amber',
        category: 'fulfillment',
        name: r.client_name ?? null,
        href: r.client_id ? ROUTES.client(r.client_id) : ROUTES.rma,
        params: {
          ...(r.rma_reference ? { rma_reference: r.rma_reference } : {}),
          ...(r.service_name ? { service_name: r.service_name } : {}),
          ...(daysRemaining != null ? { days_remaining: daysRemaining } : {}),
        },
        amount_cents: null,
        age_days: daysRemaining != null && daysRemaining < 0 ? Math.abs(daysRemaining) : null,
        action: { key: 'shipReplacement', href: ROUTES.rmaDeadUnitsOwed },
      });
    }

    // Price creep (D2) — signed SOs first (cap 3), then one rolled-up quotes row.
    for (const so of soCreep?.slice(0, 3) ?? []) {
      attention.push({
        id: `creep-so-${so.so_id}`,
        kind: 'price_creep_so',
        band: 'amber',
        category: 'money',
        name: so.so_number,
        href: ROUTES.salesOrders,
        params: { so_number: so.so_number },
        amount_cents: so.at_risk,
        age_days: null,
        action: { key: 'requote', href: ROUTES.salesOrders },
      });
    }
    if (quoteCreep && quoteCreep.count > 0) {
      attention.push({
        id: 'creep-quotes',
        kind: 'price_creep_quotes',
        band: 'amber',
        category: 'money',
        name: null,
        href: null,
        params: { count: quoteCreep.count, numbers: quoteCreep.numbers.join(' · ') },
        amount_cents: quoteCreep.at_risk,
        age_days: null,
        action: { key: 'requote', href: ROUTES.quotes },
      });
    }

    // Vendor-bill price creep (F090 rollup) + overdue bills (widget demoted here).
    for (const b of billCreep.slice(0, 3)) {
      attention.push({
        id: `creep-bill-${b.bill_id}`,
        kind: 'price_creep_bill',
        band: 'amber',
        category: 'money',
        name: b.vendor_name,
        href: ROUTES.vendorBills,
        params: { ...(b.bill_number ? { bill_number: b.bill_number } : {}) },
        amount_cents: b.variance,
        age_days: null,
        action: { key: 'reviewBill', href: ROUTES.vendorBills },
      });
    }
    if (overdueBillCount > 0) {
      attention.push({
        id: 'bills-overdue',
        kind: 'bills_overdue',
        band: 'amber',
        category: 'money',
        name: null,
        href: null,
        params: { count: overdueBillCount },
        amount_cents: overdueBillTotal,
        age_days: oldestOverdueDays,
        action: { key: 'reviewBill', href: ROUTES.vendorBills },
      });
    }

    // Count sessions waiting on the four-eyes approver.
    for (const c of countApprovals) {
      attention.push({
        id: `count-${c.session_id}`,
        kind: 'count_approval',
        band: 'amber',
        category: 'ops',
        name: c.location_name,
        href: ROUTES.counts,
        params: { ...(c.counted_by_name ? { counted_by: c.counted_by_name } : {}) },
        amount_cents: c.variance,
        age_days: null,
        action: { key: 'approve', href: ROUTES.counts },
      });
    }

    // Branch low/out of stock (vans handled above).
    for (const s of branchShortages) {
      const avail = Number(s.available);
      const out = avail <= 0;
      attention.push({
        id: `low-${s.service_id}-${s.location_id}`,
        kind: out ? 'stock_out' : 'stock_low',
        band: out ? 'red' : 'amber',
        category: 'ops',
        name: s.location_name ?? null,
        href: ROUTES.stockAttention,
        params: { service_name: s.service_name, available: avail, reorder_point: Number(s.reorder_point) },
        amount_cents: null,
        age_days: null,
        action: { key: 'reorder', href: ROUTES.stockAttention, primary: out },
      });
    }

    // Partially received POs.
    for (const po of openPos.filter((p) => p.status === 'partially_received')) {
      attention.push({
        id: `po-${po.po_id}`,
        kind: 'po_partial',
        band: 'amber',
        category: 'ops',
        name: po.po_number,
        href: ROUTES.purchaseOrdersPartial,
        params: {
          po_number: po.po_number,
          vendor_name: po.vendor_name ?? '',
          received: po.received,
          ordered: po.ordered,
        },
        amount_cents: null,
        age_days: null,
        action: { key: 'receive', href: ROUTES.purchaseOrdersPartial },
      });
    }

    // Warranty horizon (aggregate) + dead stock — the "keep an eye on" tier.
    if (warranty.count > 0) {
      attention.push({
        id: 'warranties',
        kind: 'warranty',
        band: 'info',
        category: 'field',
        name: null,
        href: null,
        params: {
          count: warranty.count,
          client_count: warranty.clients.length,
          clients: warranty.clients.map((c) => `${c.client_name} ${c.count}`).join(' · '),
        },
        amount_cents: null,
        age_days: null,
        action: { key: 'view', href: ROUTES.units },
      });
    }
    if (deadStock) {
      attention.push({
        id: `dead-stock-${deadStock.location_id}`,
        kind: 'dead_stock',
        band: 'info',
        category: 'ops',
        name: deadStock.location_name,
        href: ROUTES.stock,
        params: { location_count: deadStock.location_count },
        amount_cents: deadStock.amount,
        age_days: 90,
        action: { key: 'review', href: ROUTES.stock },
      });
    }

    // Rank: red → amber → info, then by dollar impact (rows without dollars last).
    const bandRank: Record<AttentionBand, number> = { red: 0, amber: 1, info: 2 };
    attention.sort(
      (a, b) => bandRank[a.band] - bandRank[b.band] || (b.amount_cents ?? -1) - (a.amount_cents ?? -1),
    );

    /* ---- header stats (D5) ---- */
    // in_play = unbilled total + red-band dollars; unbilled rows are already inside
    // the unbilled total, so they're excluded from the row sum (no double count).
    const redRowDollars = attention
      .filter((a) => a.band === 'red' && a.kind !== 'unbilled_so' && a.kind !== 'unbilled_dropship')
      .reduce((s, a) => s + (a.amount_cents ?? 0), 0);
    const urgent_count = attention.filter((a) => a.band === 'red').length;

    /* ---- receiving today (rail) ---- */
    const now = new Date();
    const withEta = openPos.filter((p) => p.expected_date != null);
    const todayPos = withEta.filter((p) => sameLocalDay(new Date(p.expected_date!), now));
    const weekAhead = withEta.filter((p) => {
      const d = new Date(p.expected_date!);
      return !sameLocalDay(d, now) && d.getTime() > now.getTime() && d.getTime() <= now.getTime() + 7 * 86_400_000;
    });
    const hotFeeders = new Set(
      (deployments ?? [])
        .filter((d) => d.feeder && d.feeder.slack_days != null && d.feeder.slack_days <= 1)
        .map((d) => d.feeder!.po_id),
    );
    const receivingList = [...todayPos, ...weekAhead]
      .slice(0, 3)
      .map((p) => ({
        po_id: p.po_id,
        po_number: p.po_number,
        vendor_name: p.vendor_name,
        amount: p.outstanding_value,
        hot: hotFeeders.has(p.po_id),
      }));
    const flagDep = deployments?.find(
      (d) => d.feeder && d.feeder.slack_days != null && d.feeder.slack_days <= 1 && d.feeder.eta != null,
    );

    const unbilledTotal =
      (unbilled ? unbilled.from_stock.amount + unbilled.dropship.amount : 0) + (ghost_week?.est_total ?? 0);

    return {
      currency_code,
      header: {
        branch_count,
        van_count: vans.length,
        tech_count,
        attention_count: attention.length,
        urgent_count,
        in_play_cents: unbilledTotal + redRowDollars,
      },
      unbilled: unbilled || ghost_week
        ? {
            total: unbilledTotal,
            top_so: unbilled?.from_stock.rows[0] ?? null,
            other_so: unbilled
              ? {
                  count: Math.max(0, unbilled.from_stock.rows.length - 1),
                  amount: unbilled.from_stock.rows.slice(1).reduce((s, r) => s + r.amount, 0),
                }
              : null,
            dropship: unbilled?.dropship ?? null,
            ghost: ghost_week ? { count: ghost_week.count, amount: ghost_week.est_total } : null,
          }
        : null,
      margin_mtd: margin || price_creep
        ? {
            ...(margin ?? { revenue: null, cogs: null, margin: null, margin_pct: null, prev_month_pct: null }),
            price_creep,
          }
        : null,
      rma_receivables,
      attention,
      deployments,
      pipeline: quotePipeline || soPipeline
        ? {
            quotes: quotePipeline,
            booked: soPipeline?.booked ?? null,
            fulfilling: soPipeline?.fulfilling ?? null,
            invoiced_week: invoicedWeek,
          }
        : null,
      receiving_today: can.purchaseOrders
        ? {
            count: todayPos.length,
            amount: todayPos.reduce((s, p) => s + p.outstanding_value, 0),
            more_week: weekAhead.length,
            pos: receivingList,
            flag: flagDep
              ? {
                  po_number: flagDep.feeder!.po_number,
                  client_name: flagDep.client_name,
                  client_id: flagDep.client_id,
                  slack_days: flagDep.feeder!.slack_days!,
                }
              : null,
          }
        : null,
      ghost_week: ghost_week
        ? { count: ghost_week.count, est_total: ghost_week.est_total, techs: ghost_week.techs }
        : null,
      footer: {
        value: footerValueByCurrency ? totalMoneyByCurrency(footerValueByCurrency) : null,
        value_by_currency: footerValueByCurrency,
        wow_delta: wowDeltaByCurrency ? totalMoneyByCurrency(wowDeltaByCurrency) : null,
        wow_delta_by_currency: wowDeltaByCurrency,
        on_hand_units: Number(onHandRow?.s ?? 0),
        serialized_units: Number(serCountRow?.c ?? 0),
        dead_stock: deadStock,
        week: {
          received: Number(wk?.received ?? 0),
          deployed: Number(wk?.deployed ?? 0),
          transfers: Number(wk?.transfers ?? 0),
          rmas: rmaWkRows.length,
        },
      },
    };
  });
});
