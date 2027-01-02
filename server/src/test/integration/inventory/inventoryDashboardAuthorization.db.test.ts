/**
 * Inventory dashboard authorization, against the real database.
 *
 * The dashboard draws on sales orders, purchase orders, vendor bills, quotes, invoices, tickets,
 * schedules, transfers and cycle counts. Each section must appear only for a viewer holding the
 * permission its own screen requires, and client-owned rows must be limited to the viewer's clients.
 *
 * Session and permission answers are supplied by the test; queries, scope resolution and published
 * bundles are real. Client "Alpha" and client "Bravo" own distinctive rows for every source, so a leak
 * shows up as a name, id, document number or amount in the serialized response.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

let currentUser: any = null;
let mockDb: Knex;
let mockTenant: string;
let granted = new Set<string>();

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(currentUser.tenant, () =>
      action(currentUser, { tenant: currentUser.tenant }, ...args));
  };
  return {
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => ({ user: currentUser }),
    hasPermission: async (_user: any, resource: string, action: string) => granted.has(`${resource}.${action}`),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) => granted.has(`${resource}.${action}`)),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: mockDb, tenant: mockTenant })),
  };
});

/** `asset.read` is what the (already filtered) vendor-return rows need; it opens no gated section. */
const BASE = ['inventory.read', 'asset.read'];
const EVERY_PERMISSION = [
  'sales_order.read',
  'purchase_order.read',
  'vendor_bill.read',
  'billing.read',
  'ticket.read',
  'stock_transfer.read',
  'cycle_count.read',
  'user_schedule.read',
  'user_schedule.update',
];

const EVERY_KIND = [
  'unbilled_so', 'unbilled_dropship', 'cutover', 'van_shortage', 'overdue_loaner', 'ghost_tech',
  'rma_vendor', 'rma_client', 'rma_vendor_return', 'price_creep_so', 'price_creep_quotes',
  'price_creep_bill', 'bills_overdue', 'count_approval', 'stock_low', 'stock_out', 'po_partial',
  'warranty', 'dead_stock',
];

/** Tables that only a permission beyond inventory:read may read. */
const GATED_TABLES = [
  'sales_orders', 'sales_order_lines', 'purchase_orders', 'purchase_order_lines', 'vendor_bills',
  'vendor_bill_lines', 'quotes', 'quote_items', 'invoices', 'invoice_charges', 'tickets',
  'ticket_materials', 'ghost_usage_reviews', 'schedule_entries', 'schedule_entry_assignees',
  'stock_transfers', 'count_sessions', 'count_lines',
];

const GATED_KINDS = new Set([
  'unbilled_so', 'unbilled_dropship', 'cutover', 'ghost_tech', 'price_creep_so', 'price_creep_quotes',
  'price_creep_bill', 'bills_overdue', 'count_approval', 'po_partial',
]);

/** The gated parts of a response, as a sorted list, so a test states exactly what a viewer may see. */
function visible(result: any): string[] {
  const found = new Set<string>();
  const add = (name: string, present: unknown) => {
    if (present !== null && present !== undefined) found.add(name);
  };
  add('unbilled.sales_orders', result.unbilled?.dropship);
  add('unbilled.ghost', result.unbilled?.ghost);
  add('margin.figures', result.margin_mtd?.revenue);
  add('creep.sales_orders', result.margin_mtd?.price_creep?.so_numbers);
  add('creep.quotes', result.margin_mtd?.price_creep?.quote_count);
  add('deployments', result.deployments);
  add('pipeline.quotes', result.pipeline?.quotes);
  add('pipeline.booked', result.pipeline?.booked);
  add('pipeline.fulfilling', result.pipeline?.fulfilling);
  add('pipeline.invoiced', result.pipeline?.invoiced_week);
  add('pipeline.blocked', result.pipeline?.fulfilling?.blocked_count);
  add('receiving', result.receiving_today);
  add('ghost_week', result.ghost_week);
  for (const item of result.attention) {
    if (GATED_KINDS.has(item.kind)) found.add(`attention:${item.kind}`);
    if (item.kind === 'van_shortage') {
      add('van.jobs', item.params.jobs_today);
      if (item.params.in_transit === 1) found.add('van.transfer');
    }
  }
  return [...found].sort();
}

describe('inventory dashboard authorization (real DB)', () => {
  let db: Knex;
  let tenant: string;
  let getInventoryDashboardData: any;
  let viewer: any;
  let limitedToAlpha: any;
  let limitedToAlphaByClientRule: any;
  let limitedToAlphaByAssetRule: any;
  let limitedToAlphaByBillingRule: any;
  let limitedToNone: any;

  const alpha = { id: randomUUID(), name: 'Aurora Alpha Labs' };
  const bravo = { id: randomUUID(), name: 'Zephyr Bravo Holdings' };
  const vanOwn = randomUUID();
  const vanOther = randomUUID();
  const service = { qty: randomUUID(), out: randomUUID(), creep: randomUUID(), serial: randomUUID() };
  /** Everything that identifies Bravo: ids, names, document numbers. */
  const bravoMarks: string[] = [bravo.id, bravo.name, 'BRV-', 'Bruno Bravo-closer'];
  const bravoAmounts = [
    911_300, 922_400, 939_500, 949_600, 959_700, 98_900, 99_100, 28_000, 27_000, 9_000, 89_000,
  ];

  const now = () => db.fn.now();
  const daysFromToday = (days: number) => db.raw("date_trunc('day', now()) + ? * interval '1 day' + interval '12 hours'", [days]);
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

  async function insert(table: string, row: Record<string, unknown>): Promise<void> {
    await db(table).insert({ tenant, ...row });
  }

  function mark(isBravo: boolean, ...ids: string[]): void {
    if (isBravo) bravoMarks.push(...ids);
  }

  async function salesOrder(
    client: { id: string },
    soNumber: string,
    status: string,
    line: Record<string, unknown>,
    order: Record<string, unknown> = {},
  ): Promise<{ soId: string; lineId: string }> {
    const soId = randomUUID();
    const lineId = randomUUID();
    mark(client.id === bravo.id, soId, lineId);
    await insert('sales_orders', {
      so_id: soId, so_number: soNumber, client_id: client.id, status, currency_code: 'USD', ...order,
    });
    await insert('sales_order_lines', {
      so_line_id: lineId, so_id: soId, service_id: service.creep,
      quantity_ordered: 1, quantity_fulfilled: 0, quantity_invoiced: 0, fulfillment_type: 'from_stock', ...line,
    });
    return { soId, lineId };
  }

  async function purchaseOrder(
    poNumber: string,
    vendorId: string,
    dropShipClient: string | null,
    line: Record<string, unknown>,
    order: Record<string, unknown> = {},
  ): Promise<string> {
    const poId = randomUUID();
    mark(dropShipClient === bravo.id, poId);
    await insert('purchase_orders', {
      po_id: poId, po_number: poNumber, vendor_id: vendorId, status: 'partially_received',
      is_drop_ship: dropShipClient !== null, drop_ship_client_id: dropShipClient,
      order_date: now(), expected_date: new Date(), currency_code: 'USD', ...order,
    });
    await insert('purchase_order_lines', {
      po_line_id: randomUUID(), po_id: poId, service_id: service.creep, unit_cost: 1_000, ...line,
    });
    return poId;
  }

  async function unit(row: Record<string, unknown>): Promise<string> {
    const unitId = randomUUID();
    mark(row.client_id === bravo.id, unitId);
    await insert('stock_units', {
      unit_id: unitId, service_id: service.serial, serial_number: `SN-${unitId.slice(0, 8)}`,
      status: 'delivered', cost_currency: 'USD', ...row,
    });
    return unitId;
  }

  async function rma(row: Record<string, unknown>): Promise<void> {
    const rmaId = randomUUID();
    mark(row.client_id === bravo.id, rmaId);
    await insert('rma_cases', { rma_id: rmaId, service_id: service.serial, opened_at: now(), ...row });
  }

  /**
   * `client` limits the dashboard's client scope; `asset` limits what the vendor-return rows' asset check lets
   * through. A real bundle may carry either rule without the other.
   */
  async function restrictedUser(label: string, clientIds: string[], resourceTypes = ['client', 'asset']): Promise<any> {
    const userId = await createUser(db, tenant, {
      email: `dash-${label}-${randomUUID().slice(0, 8)}@example.com`, first_name: label, last_name: 'Restricted',
    });
    const bundle = await createAuthorizationBundle(db, {
      tenant, name: `dash-${label}-${randomUUID().slice(0, 6)}`, actorUserId: viewer.user_id,
    });
    for (const resourceType of resourceTypes) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType, action: 'read',
        templateKey: 'selected_clients', config: { selectedClientIds: clientIds }, actorUserId: viewer.user_id,
      });
    }
    await publishBundleRevision(db as any, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: viewer.user_id,
    });
    await createBundleAssignment(db, {
      tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: viewer.user_id,
    });
    return { user_id: userId, tenant, user_type: 'internal', roles: [] };
  }

  async function seed(): Promise<void> {
    tenant = await createTenant(db, 'Inventory dashboard authorization tenant');
    mockTenant = tenant;
    const user = async (first: string, last: string) =>
      createUser(db, tenant, {
        email: `dash-${randomUUID().slice(0, 8)}@example.com`, first_name: first, last_name: last,
      });
    viewer = { user_id: await user('Vera', 'Viewer'), tenant, user_type: 'internal', roles: [] };
    const otherTech = await user('Otto', 'Other');
    const alphaCloser = await user('Ada', 'Alpha-closer');
    const bravoCloser = await user('Bruno', 'Bravo-closer');

    for (const client of [alpha, bravo]) {
      await insert('clients', { client_id: client.id, client_name: client.name });
    }

    const serviceTypeId = randomUUID();
    await insert('service_types', { id: serviceTypeId, name: 'Dashboard type', order_number: 1 });
    for (const [key, serviceId] of Object.entries(service)) {
      await insert('service_catalog', {
        service_id: serviceId, service_name: `Dashboard ${key}`, sku: `DSH-${key}`, billing_method: 'fixed',
        custom_service_type_id: serviceTypeId,
      });
      await insert('product_inventory_settings', {
        service_id: serviceId, track_stock: true, is_serialized: key === 'serial',
        average_cost: key === 'creep' ? 5_000 : 2_000, cost_currency: 'USD',
      });
    }

    const warehouse = randomUUID();
    const backRoom = randomUUID();
    await insert('stock_locations', { location_id: warehouse, name: 'Warehouse', location_type: 'warehouse' });
    await insert('stock_locations', { location_id: backRoom, name: 'Back room', location_type: 'office' });
    await insert('stock_locations', { location_id: vanOwn, name: 'Van own', location_type: 'van', assigned_user_id: viewer.user_id });
    await insert('stock_locations', { location_id: vanOther, name: 'Van other', location_type: 'van', assigned_user_id: otherTech });
    const level = (serviceId: string, locationId: string, onHand: number, reorder: number | null) =>
      insert('stock_levels', {
        service_id: serviceId, location_id: locationId, quantity_on_hand: onHand,
        reserved_quantity: 0, held_quantity: 0, reorder_point: reorder,
      });
    await level(service.qty, warehouse, 1, 5);
    await level(service.out, warehouse, 0, 2);
    await level(service.qty, vanOwn, 0, 3);
    await level(service.qty, vanOther, 0, 3);
    await level(service.qty, backRoom, 5, null);

    const movement = (row: Record<string, unknown>) =>
      insert('stock_movements', { movement_id: randomUUID(), service_id: service.creep, quantity: 1, created_at: now(), ...row });
    await movement({ movement_type: 'receipt', service_id: service.qty, quantity: 4, unit_cost: 2_000, cost_currency: 'USD', to_location_id: warehouse });

    /* sales orders: unbilled (stock + drop-ship), deployments, price creep */
    const alphaStock = await salesOrder(alpha, 'ALF-SO-STOCK', 'fulfilled', { quantity_fulfilled: 1, unit_price: 111_100 });
    const bravoStock = await salesOrder(bravo, 'BRV-SO-STOCK', 'fulfilled', { quantity_fulfilled: 1, unit_price: 911_300 });
    await salesOrder(alpha, 'ALF-SO-DROP', 'fulfilled', { quantity_fulfilled: 1, unit_price: 122_200, fulfillment_type: 'drop_ship' });
    await salesOrder(bravo, 'BRV-SO-DROP', 'fulfilled', { quantity_fulfilled: 1, unit_price: 922_400, fulfillment_type: 'drop_ship' });
    await movement({ movement_type: 'consume', source_doc_type: 'sales_order', source_doc_id: alphaStock.soId, cogs_cost: 50_000 });
    await movement({ movement_type: 'consume', source_doc_type: 'sales_order', source_doc_id: bravoStock.soId, cogs_cost: 400_000 });

    // Bravo ships first three times, so an unnarrowed LIMIT 3 would never reach Alpha.
    const bravoDeploys = [];
    for (const day of [1, 2, 3]) {
      bravoDeploys.push(await salesOrder(bravo, `BRV-SO-DEPLOY-${day}`, 'confirmed', { quantity_ordered: 1, unit_price: 3_000 }, { expected_ship_date: daysFromToday(day) }));
    }
    const alphaDeploy = await salesOrder(alpha, 'ALF-SO-DEPLOY', 'confirmed', { quantity_ordered: 2, unit_price: 1_000 }, { expected_ship_date: daysFromToday(4) });
    await salesOrder(alpha, 'ALF-SO-CREEP', 'confirmed', { quantity_ordered: 3, unit_price: 6_100, cost_snapshot: 4_000 });
    await salesOrder(bravo, 'BRV-SO-CREEP', 'confirmed', { quantity_ordered: 7, unit_price: 6_200, cost_snapshot: 1_000 });

    /* purchase orders: the shop's own, one drop-ship per client, and a feeder per client */
    const vendorId = randomUUID();
    await insert('vendors', { vendor_id: vendorId, vendor_name: 'Dashboard Vendor' });
    await purchaseOrder('MSP-PO', vendorId, null, { quantity_ordered: 10, quantity_received: 4 });
    const alphaDropPo = await purchaseOrder('ALF-PO-DROP', vendorId, alpha.id, { quantity_ordered: 10, quantity_received: 4 });
    const bravoDropPo = await purchaseOrder('BRV-PO-DROP', vendorId, bravo.id, { quantity_ordered: 93, quantity_received: 4 });
    // A feeder is the shop's own order to a vendor: it names no client, so its number carries no client prefix
    // and it stays visible to every viewer who may read purchase orders.
    await purchaseOrder('FEED-PO-1', vendorId, null, { quantity_ordered: 1, quantity_received: 0, source_so_line_id: bravoDeploys[0].lineId }, { status: 'open', expected_date: daysFromToday(1) });
    await purchaseOrder('FEED-PO-4', vendorId, null, { quantity_ordered: 2, quantity_received: 0, source_so_line_id: alphaDeploy.lineId }, { status: 'open', expected_date: daysFromToday(4) });

    /* vendor bills: one with no PO, one per client through its drop-ship PO */
    const bill = async (billNumber: string, poId: string | null, total: number, unitCost: number | null) => {
      const billId = randomUUID();
      mark(billNumber.startsWith('BRV-'), billId);
      await insert('vendor_bills', {
        bill_id: billId, vendor_id: vendorId, bill_number: billNumber, po_id: poId, status: 'open',
        total_amount: total, due_date: daysAgo(10), currency_code: 'USD',
      });
      if (unitCost !== null) {
        await insert('vendor_bill_lines', { bill_line_id: randomUUID(), bill_id: billId, service_id: service.creep, quantity: 2, unit_cost: unitCost });
      }
    };
    await bill('MSP-BILL', null, 151_500, null);
    await bill('ALF-BILL', alphaDropPo, 161_600, 1_500);
    await bill('BRV-BILL', bravoDropPo, 959_700, 5_500);

    /* quotes and invoices */
    const quote = async (client: { id: string }, number: string, total: number, unitPrice: number, quantity: number) => {
      const quoteId = randomUUID();
      mark(client.id === bravo.id, quoteId);
      await insert('quotes', { quote_id: quoteId, quote_number: number, title: number, client_id: client.id, status: 'sent', total_amount: total });
      await insert('quote_items', {
        quote_item_id: randomUUID(), quote_id: quoteId, description: number, service_id: service.creep,
        quantity, unit_price: unitPrice,
      });
    };
    await quote(alpha, 'ALF-QUOTE', 131_300, 4_500, 2);
    await quote(bravo, 'BRV-QUOTE', 939_500, 2_000, 9);

    const invoice = async (client: { id: string }, number: string, amount: number, soLineId: string) => {
      const invoiceId = randomUUID();
      mark(client.id === bravo.id, invoiceId);
      await insert('invoices', {
        invoice_id: invoiceId, invoice_number: number, client_id: client.id, invoice_date: now(), due_date: now(),
        total_amount: amount, status: 'sent',
      });
      await insert('invoice_charges', {
        item_id: randomUUID(), invoice_id: invoiceId, description: number, quantity: 1, unit_price: amount,
        total_price: amount, net_amount: amount, so_line_id: soLineId,
      });
    };
    await invoice(alpha, 'ALF-INV', 141_400, alphaStock.lineId);
    await invoice(bravo, 'BRV-INV', 949_600, bravoStock.lineId);

    /* tickets: ghost candidates plus one billed material each, which sets the median */
    const ticket = async (client: { id: string }, number: string, closedBy: string | null) => {
      const ticketId = randomUUID();
      mark(client.id === bravo.id, ticketId);
      await insert('tickets', {
        ticket_id: ticketId, ticket_number: number, title: number, client_id: client.id,
        is_closed: closedBy !== null, closed_at: closedBy ? daysAgo(1) : null, closed_by: closedBy,
      });
      return ticketId;
    };
    for (const n of [1, 2]) await ticket(alpha, `ALF-T-${n}`, alphaCloser);
    for (const n of [1, 2, 3]) await ticket(bravo, `BRV-T-${n}`, bravoCloser);
    for (const [client, rate, number] of [[alpha, 7_100, 'ALF-T-BILLED'], [bravo, 9_900, 'BRV-T-BILLED']] as const) {
      await insert('ticket_materials', {
        ticket_material_id: randomUUID(), ticket_id: await ticket(client, number, null), client_id: client.id,
        service_id: service.creep, rate, quantity: 1, is_billed: true,
      });
    }

    /* loaners, warranties */
    for (const [client, cost] of [[alpha, 19_900], [bravo, 99_100]] as const) {
      const unitId = await unit({ client_id: client.id, status: 'on_loan', unit_cost: cost });
      const hex = createHash('md5').update(`stock_units:${unitId}`).digest('hex');
      const checkoutId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      mark(client.id === bravo.id, checkoutId);
      await insert('checkouts', {
        checkout_id: checkoutId, item_kind: 'product', item_id: service.serial, holder_kind: 'client',
        holder_id: client.id, client_id: client.id, state: 'open', source: 'system', quantity: 1,
        checked_out_at: daysAgo(20), expected_checkin_at: daysAgo(5),
      });
    }
    const soon = daysAgo(-10);
    await unit({ client_id: null, status: 'in_stock', location_id: warehouse, unit_cost: 20_000, warranty_expires_at: soon });
    await unit({ client_id: alpha.id, warranty_expires_at: soon });
    for (let n = 0; n < 4; n += 1) await unit({ client_id: bravo.id, warranty_expires_at: soon });

    /* RMAs: aging at the vendor, dead units owed to clients, and advance-track vendor returns */
    for (const [client, cost, ref] of [[null, 17_700, 'MSP-RMA'], [alpha, 18_800, 'ALF-RMA'], [bravo, 98_900, 'BRV-RMA']] as const) {
      await rma({
        rma_number: ref, rma_reference: ref, status: 'sent_to_vendor', rma_type: 'standard',
        client_id: client?.id ?? null, vendor_id: vendorId,
        returned_unit_id: await unit({ client_id: client?.id ?? null, status: 'in_rma', unit_cost: cost }),
      });
    }
    // One owed case carries a ticket: the shared read joins it, and its number must not reach the response.
    const owedTicket = await ticket(alpha, 'ALF-T-OWED', null);
    for (const [client, ref] of [[alpha, 'ALF-DEAD'], [bravo, 'BRV-DEAD']] as const) {
      await rma({
        ticket_id: client.id === alpha.id ? owedTicket : null,
        rma_number: ref, rma_reference: ref, status: 'dead_unit_owed', rma_type: 'advance_replacement',
        client_id: client.id, returned_unit_id: await unit({ client_id: client.id }), dead_unit_due_date: daysAgo(-1),
      });
    }
    for (const [client, ref] of [[alpha, 'ALF-ADV'], [bravo, 'BRV-ADV']] as const) {
      const assetId = randomUUID();
      mark(client.id === bravo.id, assetId);
      await insert('assets', {
        asset_id: assetId, client_id: client.id, asset_tag: ref, name: ref, status: 'active', asset_type: 'unknown',
      });
      await rma({
        rma_number: ref, status: 'replaced', rma_type: 'advance_replacement', client_id: client.id,
        asset_id: assetId, return_by: daysAgo(3),
      });
    }

    /* count approval, inbound transfer, today's schedule */
    const sessionId = randomUUID();
    await insert('count_sessions', { session_id: sessionId, location_id: warehouse, status: 'review', created_by: otherTech, submitted_at: now() });
    await insert('count_lines', { count_line_id: randomUUID(), session_id: sessionId, service_id: service.qty, expected_qty: 5, counted_qty: 3 });
    await insert('stock_transfers', { transfer_id: randomUUID(), from_location_id: warehouse, to_location_id: vanOwn, status: 'dispatched', dispatched_at: now() });
    for (const userId of [viewer.user_id, otherTech, otherTech]) {
      const entryId = randomUUID();
      await insert('schedule_entries', {
        entry_id: entryId, title: 'Install', status: 'scheduled', work_item_type: 'ad_hoc',
        scheduled_start: daysFromToday(0), scheduled_end: daysFromToday(0),
      });
      await insert('schedule_entry_assignees', { entry_id: entryId, user_id: userId });
    }

    limitedToAlpha = await restrictedUser('alpha', [alpha.id]);
    limitedToAlphaByClientRule = await restrictedUser('alpha-client-rule', [alpha.id], ['client']);
    limitedToAlphaByAssetRule = await restrictedUser('alpha-asset-rule', [alpha.id], ['asset']);
    limitedToAlphaByBillingRule = await restrictedUser('alpha-billing-rule', [alpha.id], ['billing']);
    limitedToNone = await restrictedUser('none', []);
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    mockDb = db;
    await seed();
    ({ getInventoryDashboardData } = await import('@alga-psa/inventory/actions/inventoryDashboardActions'));
  }, 300_000);

  beforeEach(() => {
    currentUser = viewer;
    granted = new Set([...BASE, ...EVERY_PERMISSION]);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  const load = async (permissions: string[] = EVERY_PERMISSION, user = viewer) => {
    currentUser = user;
    granted = new Set([...BASE, ...permissions]);
    return getInventoryDashboardData();
  };
  const kinds = (result: any) => [...new Set(result.attention.map((item: any) => item.kind))].sort();
  const item = (result: any, kind: string) => result.attention.find((row: any) => row.kind === kind);
  const vendorReturns = (result: any) =>
    result.attention.filter((row: any) => row.kind === 'rma_vendor_return').map((row: any) => row.name).sort();
  const vanJobs = (result: any) => {
    const byLocation = (locationId: string) =>
      result.attention.find((row: any) => row.id === `van-${service.qty}-${locationId}`)?.params.jobs_today;
    return { own: byLocation(vanOwn), other: byLocation(vanOther) };
  };
  const expectNoBravo = (result: any) => {
    const serialized = JSON.stringify(result);
    for (const mark of bravoMarks) expect(serialized).not.toContain(mark);
    for (const amount of bravoAmounts) expect(serialized).not.toMatch(new RegExp(`[:,\\[]${amount}[,}\\]]`));
  };

  it('1. shows a viewer with every permission every section with tenant-wide totals', async () => {
    const result = await load();

    // Fixture guard: a negative test below cannot pass because a row was never seeded.
    expect(kinds(result)).toEqual([...EVERY_KIND].sort());
    expect(result.unbilled).toMatchObject({
      total: 2_109_500,
      top_so: { so_number: 'BRV-SO-STOCK', amount: 911_300 },
      other_so: { count: 1, amount: 111_100 },
      dropship: { so_count: 2, amount: 1_044_600 },
      ghost: { count: 5, amount: 42_500 },
    });
    expect(result.margin_mtd).toMatchObject({
      revenue: 1_022_400, cogs: 450_000, margin: 572_400,
      price_creep: { at_risk: 59_000, quote_count: 2, so_numbers: ['BRV-SO-CREEP', 'ALF-SO-CREEP'] },
    });
    expect(result.rma_receivables.total).toBe(135_400);
    expect(result.deployments.map((d: any) => [d.so_number, d.status, d.backordered])).toEqual([
      ['BRV-SO-DEPLOY-1', 'at_risk', 1],
      ['BRV-SO-DEPLOY-2', 'staging', 0],
      ['BRV-SO-DEPLOY-3', 'staging', 0],
    ]);
    expect(result.pipeline).toEqual({
      quotes: { count: 2, amount: 1_070_800 },
      booked: { count: 10, draft_count: 0, amount: 2_139_700 },
      fulfilling: { count: 6, amount: 2_072_000, blocked_count: 2 },
      invoiced_week: 1_091_000,
    });
    expect(result.receiving_today).toMatchObject({ count: 3, amount: 101_000, more_week: 2, flag: { po_number: 'FEED-PO-1' } });
    expect(result.ghost_week).toMatchObject({ count: 5, est_total: 42_500 });
    expect(item(result, 'bills_overdue')).toMatchObject({ amount_cents: 1_272_800, params: { count: 3 } });
    expect(item(result, 'warranty').params).toMatchObject({ count: 6, client_count: 2 });
    expect(vanJobs(result)).toEqual({ own: 1, other: 2 });
    expect(result.footer).toMatchObject({
      value: 32_000, wow_delta: 8_000, serialized_units: 1,
      dead_stock: { location_name: 'Back room', amount: 10_000 },
      week: { received: 4, rmas: 7 },
    });
  });

  it('2. gives an inventory:read-only viewer stock, loaner and RMA data and queries nothing else', async () => {
    const statements: string[] = [];
    const record = (query: { sql: string }) => statements.push(query.sql);
    db.on('query', record);
    let result: any;
    try {
      result = await load([]);
    } finally {
      db.removeListener('query', record);
    }

    expect(visible(result)).toEqual([]);
    expect(result.unbilled).toBeNull();
    expect(result.margin_mtd).toBeNull();
    expect(result.pipeline).toBeNull();
    expect(kinds(result)).toEqual(
      ['dead_stock', 'overdue_loaner', 'rma_client', 'rma_vendor', 'rma_vendor_return', 'stock_low', 'stock_out', 'van_shortage', 'warranty'],
    );
    expect(result.rma_receivables.total).toBe(135_400);
    expect(result.footer.value).toBe(32_000);
    // Loaner unit costs are inventory data and stay; no sales, billing or purchasing amount may.
    expect(result.header.in_play_cents).toBe(19_900 + 99_100);
    const serialized = JSON.stringify(result);
    for (const number of ['-SO-', '-PO', 'FEED-PO', '-BILL', '-QUOTE', '-INV', '-T-']) expect(serialized).not.toContain(number);
    for (const amount of [911_300, 111_100, 922_400, 939_500, 949_600, 959_700, 161_600, 151_500, 89_000, 42_500]) {
      expect(serialized).not.toContain(String(amount));
    }

    // The gated queries are skipped, not run and discarded.
    expect(statements.some((sql) => sql.includes('"stock_levels"'))).toBe(true);
    for (const table of GATED_TABLES) {
      // Dead units owed use the dead-units report's own read, which joins the case's ticket. The assertions above
      // show that no ticket number reaches the response.
      const reads = statements.filter((sql) => new RegExp(`(from|join)\\s+"?${table}"?\\b`, 'i').test(sql)
        && !(table === 'tickets' && sql.includes('from "rma_cases" as "r"') && sql.includes('left join "tickets" as "tk"')));
      expect(reads, `${table} was read`).toEqual([]);
    }
  });

  const SALES_ONLY = [
    'attention:cutover', 'attention:price_creep_so', 'attention:unbilled_dropship', 'attention:unbilled_so',
    'creep.sales_orders', 'deployments', 'margin.figures', 'pipeline.booked', 'pipeline.fulfilling', 'unbilled.sales_orders',
  ];
  it.each([
    ['sales_order.read', SALES_ONLY],
    ['purchase_order.read', ['attention:po_partial', 'receiving']],
    ['vendor_bill.read', ['attention:bills_overdue', 'attention:price_creep_bill']],
    ['billing.read', ['attention:price_creep_quotes', 'creep.quotes', 'pipeline.invoiced', 'pipeline.quotes']],
    ['ticket.read', ['attention:ghost_tech', 'ghost_week', 'unbilled.ghost']],
    ['stock_transfer.read', ['van.transfer']],
    ['cycle_count.read', ['attention:count_approval']],
    ['user_schedule.read', ['van.jobs']],
    ['user_schedule.update', ['van.jobs']],
  ])('3. adds only its own section for %s', async (permission, expected) => {
    expect(visible(await load([permission]))).toEqual([...expected].sort());
  });

  it('4. shows deployments without purchase order data to a viewer lacking purchase_order:read', async () => {
    const result = await load(EVERY_PERMISSION.filter((p) => p !== 'purchase_order.read'));

    expect(result.deployments).toHaveLength(3);
    for (const deployment of result.deployments) {
      expect(deployment).toMatchObject({ feeder: null, backordered: null, status: 'staging' });
    }
    for (const row of result.attention.filter((a: any) => a.kind === 'cutover')) {
      expect(row.band).toBe('amber');
      expect(row.params).not.toHaveProperty('backordered');
      expect(row.params).not.toHaveProperty('po_number');
    }
    expect(result.pipeline.fulfilling).toEqual({ count: 4, amount: 2_067_000, blocked_count: null });
    expect(result.receiving_today).toBeNull();
    expect(JSON.stringify(result)).not.toMatch(/-PO|FEED-PO/);
  });

  it('5. limits a client-restricted viewer to their client and the shop’s own rows', async () => {
    const result = await load(EVERY_PERMISSION, limitedToAlpha);

    expectNoBravo(result);
    expect(vendorReturns(result)).toEqual(['ALF-ADV']);
    expect(result.unbilled).toMatchObject({
      total: 247_500,
      top_so: { so_number: 'ALF-SO-STOCK', amount: 111_100 },
      other_so: { count: 0, amount: 0 },
      dropship: { so_count: 1, amount: 122_200 },
      ghost: { count: 2, amount: 14_200 },
    });
    expect(result.margin_mtd.revenue).toBeNull();
    expect(result.margin_mtd.price_creep).toEqual({ at_risk: 4_000, quote_count: 1, so_numbers: ['ALF-SO-CREEP'] });
    expect(result.pipeline).toEqual({
      quotes: { count: 1, amount: 131_300 },
      booked: { count: 4, draft_count: 0, amount: 253_600 },
      fulfilling: { count: 3, amount: 235_300, blocked_count: 1 },
      invoiced_week: 141_400,
    });
    // The shop's PO and Alpha's drop-ship; Bravo's drop-ship is gone. The flag follows Alpha's own cutover.
    expect(result.receiving_today).toMatchObject({ count: 2, amount: 12_000, flag: { po_number: 'FEED-PO-4' } });
    // An RMA case naming no client is in no client scope, unlike the shop's own stock and purchase orders.
    expect(result.rma_receivables.total).toBe(18_800);
    expect(result.rma_receivables.rows.map((r: any) => r.rma_reference)).toEqual(['ALF-RMA']);
    expect(item(result, 'bills_overdue')).toMatchObject({ amount_cents: 313_100, params: { count: 2 } });
    expect(item(result, 'price_creep_bill')).toMatchObject({ amount_cents: 1_000 });
    expect(item(result, 'overdue_loaner')).toMatchObject({ name: alpha.name, amount_cents: 19_900 });
    expect(item(result, 'warranty').params).toMatchObject({ count: 2, client_count: 1 });
    expect(result.ghost_week).toMatchObject({ count: 2, est_total: 14_200 });
    expect(result.footer).toMatchObject({
      value: null, value_by_currency: null, wow_delta: null, wow_delta_by_currency: null, dead_stock: null,
      serialized_units: 1, week: { rmas: 3 },
    });
    expect(item(result, 'dead_stock')).toBeUndefined();
    expect(item(result, 'stock_low')).toBeDefined();
  });

  it('5a. hides another client’s vendor return from a viewer restricted only by a client rule', async () => {
    const result = await load(EVERY_PERMISSION, limitedToAlphaByClientRule);

    expect(vendorReturns(result)).toEqual(['ALF-ADV']);
    expectNoBravo(result);
  });

  it('5b. keeps the asset check on vendor returns for a viewer restricted only by an asset rule', async () => {
    const result = await load(EVERY_PERMISSION, limitedToAlphaByAssetRule);

    expect(vendorReturns(result)).toEqual(['ALF-ADV']);
    // Asset client rules also apply to an RMA case's client.
    expect(result.rma_receivables.total).toBe(18_800);
    // No client rule, so the client-scoped sections stay tenant-wide.
    expect(result.pipeline.booked).toEqual({ count: 10, draft_count: 0, amount: 2_139_700 });
    expect(result.footer.value).toBe(32_000);
  });

  it('5c. applies the client limit, the RMA asset check and the section permissions together', async () => {
    // Cases opened for Alpha whose assets now belong to Bravo: the client narrowing admits them, the asset check
    // does not.
    const assetIds = [randomUUID(), randomUUID()];
    const unitId = randomUUID();
    const rmaIds = [randomUUID(), randomUUID()];
    for (const assetId of assetIds) {
      await insert('assets', {
        asset_id: assetId, client_id: bravo.id, asset_tag: assetId, name: 'Moved', status: 'active', asset_type: 'unknown',
      });
    }
    await insert('stock_units', {
      unit_id: unitId, service_id: service.serial, serial_number: 'SN-MOVED', status: 'in_rma',
      client_id: alpha.id, unit_cost: 33_300, cost_currency: 'USD',
    });
    const moved = { service_id: service.serial, client_id: alpha.id, opened_at: now() };
    await insert('rma_cases', {
      ...moved, rma_id: rmaIds[0], rma_number: 'MOVED-RMA', rma_reference: 'MOVED-RMA', status: 'sent_to_vendor',
      rma_type: 'standard', returned_unit_id: unitId, asset_id: assetIds[0],
    });
    await insert('rma_cases', {
      ...moved, rma_id: rmaIds[1], rma_number: 'MOVED-ADV', status: 'replaced', rma_type: 'advance_replacement',
      asset_id: assetIds[1], return_by: daysAgo(3),
    });

    try {
      const unrestricted = await load();
      expect(unrestricted.rma_receivables.total).toBe(135_400 + 33_300);
      expect(vendorReturns(unrestricted)).toContain('MOVED-ADV');

      const result = await load(['sales_order.read'], limitedToAlpha);

      expect(result.ghost_week).toBeNull();
      expect(result.receiving_today).toBeNull();
      expect(result.unbilled.ghost).toBeNull();
      expect(result.pipeline).toMatchObject({ quotes: null, invoiced_week: null });
      expect(result.margin_mtd.price_creep.quote_count).toBeNull();
      // Margin figures stay withheld from a client-restricted viewer.
      expect(visible(result)).toEqual(SALES_ONLY.filter((part) => part !== 'margin.figures').sort());

      expect(result.rma_receivables).toMatchObject({ total: 18_800, more_count: 0 });
      expect(result.rma_receivables.rows.map((r: any) => r.rma_reference)).toEqual(['ALF-RMA']);
      expect(vendorReturns(result)).toEqual(['ALF-ADV']);
      expect(result.attention.filter((a: any) => a.kind === 'rma_client').map((a: any) => a.name)).toEqual([alpha.name]);
      expect(result.footer.week.rmas).toBe(3);
      expect(JSON.stringify(result)).not.toMatch(/MOVED-|MSP-RMA/);
      expectNoBravo(result);
    } finally {
      await db('rma_cases').where({ tenant }).whereIn('rma_id', rmaIds).del();
      await db('stock_units').where({ tenant, unit_id: unitId }).del();
      await db('assets').where({ tenant }).whereIn('asset_id', assetIds).del();
    }
  });

  it('5d. limits quotes and invoices, and nothing else, for a viewer restricted only by a billing rule', async () => {
    const result = await load(EVERY_PERMISSION, limitedToAlphaByBillingRule);

    expect(result.pipeline).toMatchObject({ quotes: { count: 1, amount: 131_300 }, invoiced_week: 141_400 });
    expect(result.margin_mtd.price_creep.quote_count).toBe(1);
    expect(item(result, 'price_creep_quotes').params).toMatchObject({ count: 1 });
    expect(JSON.stringify(result)).not.toContain('BRV-QUOTE');
    // No client rule, so sales orders, vendor bills and stock value stay tenant-wide.
    expect(result.pipeline.booked).toEqual({ count: 10, draft_count: 0, amount: 2_139_700 });
    expect(item(result, 'bills_overdue')).toMatchObject({ params: { count: 3 } });
    expect(result.footer.value).toBe(32_000);
  });

  it('6. finds a restricted viewer’s deployment behind three earlier ones for another client', async () => {
    const result = await load(EVERY_PERMISSION, limitedToAlpha);

    expect(result.deployments.map((d: any) => d.so_number)).toEqual(['ALF-SO-DEPLOY']);
  });

  it('7. shows a viewer limited to no clients no client-owned rows', async () => {
    const result = await load(EVERY_PERMISSION, limitedToNone);

    expectNoBravo(result);
    const serialized = JSON.stringify(result);
    for (const mark of [alpha.id, alpha.name, 'ALF-']) expect(serialized).not.toContain(mark);
    expect(result.unbilled).toMatchObject({ total: 0, top_so: null, dropship: { so_count: 0, amount: 0 }, ghost: { count: 0 } });
    expect(result.deployments).toEqual([]);
    expect(result.pipeline).toMatchObject({ quotes: { count: 0 }, booked: { count: 0 }, invoiced_week: 0 });
    expect(result.rma_receivables).toMatchObject({ total: 0, rows: [] });
    expect(result.receiving_today).toMatchObject({ count: 1, amount: 6_000 });
    expect(item(result, 'bills_overdue')).toMatchObject({ amount_cents: 151_500, params: { count: 1 } });
    expect(item(result, 'warranty').params).toMatchObject({ count: 1, client_count: 0 });
    expect(item(result, 'overdue_loaner')).toBeUndefined();
    expect(item(result, 'rma_client')).toBeUndefined();
  });

  it('8. counts jobs for the viewer’s own van, and every van only with user_schedule:update', async () => {
    expect(vanJobs(await load(['user_schedule.read']))).toEqual({ own: 1, other: undefined });
    expect(vanJobs(await load(['user_schedule.read', 'user_schedule.update']))).toEqual({ own: 1, other: 2 });
  });

  it('9. refuses a viewer without inventory:read before running any query', async () => {
    const statements: string[] = [];
    const record = (query: { sql: string }) => statements.push(query.sql);
    db.on('query', record);
    granted = new Set(EVERY_PERMISSION);
    try {
      expect(await getInventoryDashboardData()).toMatchObject({ permissionError: expect.any(String) });
    } finally {
      db.removeListener('query', record);
    }
    expect(statements).toEqual([]);
  });
});
