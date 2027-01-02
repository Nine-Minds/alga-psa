/**
 * Ordered-quote import against a real database: one externally ordered quote becomes an accepted
 * quote, then a contract, a sales order or materials, and a won opportunity. Everything commits, so
 * each test works on its own client and its own catalog items.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

const published = vi.hoisted(() => ({ events: [] as Array<{ eventType: string; payload: any }> }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { published.events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { published.events.push(event); }),
  publishBuiltWorkflowPayload: vi.fn(async (event: any) => { published.events.push(event); }),
}));
const emailSend = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TenantEmailService: { getInstance: () => ({ sendEmail: emailSend }) },
}));

import { runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { registerJobEnqueuer } from '@alga-psa/core';
import {
  BillingEngine,
  buildQuoteConversionPreview,
  convertQuoteToDraftInvoice,
  convertQuoteToDraftSalesOrder,
  importOrderedQuote,
  loadQuoteExternalSource,
  OrderedQuoteImportError,
  type OrderedQuoteImportAuthorizer,
  type OrderedQuoteImportInput,
} from '@alga-psa/billing/services';
import { Quote, QuoteItem } from '@alga-psa/billing/models';
import Service from '../../../../packages/billing/src/models/service';
import { recordStockMovement } from '@alga-psa/inventory/lib/movements';
import { resolveKitPriceInTransaction } from '@alga-psa/inventory/lib/kitPricing';
import { deleteMaterial } from '@alga-psa/inventory/lib/materials';
import { reserveStagingLines } from '@alga-psa/inventory/lib/staging';
import { registerOpportunityCloseGate, resetOpportunityCloseGatesForTests } from '@alga-psa/opportunities/lib/closeGates';
import {
  buildQuoteConversionPreview as runtimePreview,
  convertQuoteToDraftInvoice as runtimeConvertToInvoice,
  QuoteItem as RuntimeQuoteItem,
} from '../../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const ACCEPTED_AT = '2026-12-10T15:00:00+00:00';

let db: Knex;
let tenant: string;
let userId: string;
let typeId: string;
let locationId: string;
let ticketStatusId: string;
let projectStatusId: string;
let boardId: string;

const t = (table: string) => tenantDb(db, tenant).table(table);
const short = () => randomUUID().slice(0, 8);

function authorizer(denied: string[] = []): OrderedQuoteImportAuthorizer & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    hasPermission: async (resource, action) => {
      asked.push(`${resource}:${action}`);
      return !denied.includes(`${resource}:${action}`);
    },
    canUpdateTicket: async () => !denied.includes('ticket-record'),
    authorizeTicketCandidate: async () => undefined,
    canUpdateProject: async () => !denied.includes('project-record'),
    authorizeQuote: async (_conn, action) => ({
      allowed: !denied.includes(`quote:${action}`), subject: { tenant, userId, userType: 'internal', roleIds: [] },
    }),
    canReadQuote: async () => !denied.includes('quote-record'),
  };
}

const run = (input: OrderedQuoteImportInput, auth: OrderedQuoteImportAuthorizer = authorizer()) =>
  importOrderedQuote({ tenant, actingUserId: userId, authorizer: auth, knex: db }, input);

async function addClient(overrides: Record<string, unknown> = {}): Promise<string> {
  const clientId = randomUUID();
  await t('clients').insert({ tenant, client_id: clientId, client_name: `Import client ${short()}`, billing_cycle: 'monthly', ...overrides });
  return clientId;
}

async function addCatalogItem(overrides: Record<string, unknown> = {}): Promise<{ serviceId: string; sku: string }> {
  const sku = `SKU-${short()}`;
  const [row] = await t('service_catalog').insert({
    tenant, service_name: `Item ${sku}`, sku, item_kind: 'product', billing_method: 'usage', custom_service_type_id: typeId,
    default_rate: 9900, cost: 5000, cost_currency: 'USD', unit_of_measure: 'each', unit_code: 'C62', is_active: true, ...overrides,
  }).returning('service_id');
  return { serviceId: row.service_id, sku };
}

async function trackStock(serviceId: string, quantity: number, serialized = false): Promise<void> {
  await t('product_inventory_settings').insert({
    tenant, service_id: serviceId, track_stock: true, is_serialized: serialized, cost_currency: 'USD', default_location_id: locationId,
  });
  if (quantity > 0) {
    await db.transaction((trx) => recordStockMovement(trx, tenant, {
      movement_type: 'receipt', service_id: serviceId, quantity, to_location_id: locationId,
    }));
  }
}

async function onHand(serviceId: string): Promise<number> {
  const row = await t('stock_levels').where({ service_id: serviceId, location_id: locationId }).first();
  return Number(row?.quantity_on_hand ?? 0);
}

async function addTicket(clientId: string): Promise<string> {
  const ticketId = randomUUID();
  await t('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${short()}`, title: 'Import', client_id: clientId, status_id: ticketStatusId, entered_by: userId });
  return ticketId;
}

async function addProject(clientId: string): Promise<string> {
  const projectId = randomUUID();
  await t('projects').insert({
    tenant, project_id: projectId, project_name: 'Import', status: projectStatusId, wbs_code: short(),
    client_id: clientId, project_number: `P-${short()}`,
  });
  return projectId;
}

async function addOpportunity(clientId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const opportunityId = randomUUID();
  await t('opportunities').insert({
    tenant, opportunity_id: opportunityId, opportunity_number: `OPP-${short()}`, client_id: clientId, title: 'Import deal',
    opportunity_type: 'new_logo', owner_id: userId, currency_code: 'USD', last_activity_at: new Date().toISOString(),
    created_by: userId, ...overrides,
  });
  return opportunityId;
}

function order(clientId: string, overrides: Partial<OrderedQuoteImportInput> = {}): OrderedQuoteImportInput {
  return {
    source: { system: 'salesbuildr', external_quote_id: randomUUID(), external_number: 'SB-1001', url: 'https://example.test/quotes/1001' },
    client_id: clientId,
    currency_code: 'USD',
    title: 'Ordered elsewhere',
    po_number: 'PO-77',
    accepted_at: ACCEPTED_AT,
    accepted_by: { name: 'Dana Buyer', email: 'dana@example.test' },
    lines: [],
    ...overrides,
  };
}

const counts = async () => ({
  quotes: Number((await t('quotes').count('* as n').first())?.n),
  products: Number((await t('service_catalog').count('* as n').first())?.n),
  mappings: Number((await t('tenant_external_entity_mappings').count('* as n').first())?.n),
});

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  registerJobEnqueuer((async () => ({ jobId: randomUUID() })) as any);
  ({ tenant, user_id: userId } = await db('users').where({ user_type: 'internal' }).first('tenant', 'user_id'));
  typeId = (await t('service_types').first('id')).id;
  ticketStatusId = (await t('statuses').where({ status_type: 'ticket', is_closed: false }).first('status_id')).status_id;
  ({ board_id: boardId } = await t('statuses').where({ status_type: 'ticket', is_default: true }).whereNotNull('board_id').first('board_id'));
  projectStatusId = (await t('statuses').where({ status_type: 'project' }).first('status_id')).status_id;
  await t('stock_locations').update({ is_default: false });
  [{ location_id: locationId }] = await t('stock_locations').insert({ tenant, name: `Import ${short()}`, is_default: true }).returning('location_id');
  resetOpportunityCloseGatesForTests();
}, 300_000);

afterAll(async () => { await db?.destroy(); });

beforeEach(() => {
  published.events.length = 0;
  emailSend.mockClear();
});

describe('the accepted quote', () => {
  it('is created accepted, with the buyer on the decision and nothing sent to the client', async () => {
    const clientId = await addClient();
    const { serviceId } = await addCatalogItem();
    const input = order(clientId, { lines: [{ service_id: serviceId, description: 'Laptop', quantity: 2, unit_price: 12345 }] });
    const result = await run(input);

    expect(result).toMatchObject({
      outcome: 'imported', complete: true, content_differs: false,
      quote: { status: 'accepted', currency_code: 'USD', subtotal: 24690 },
      steps: { contract: { status: 'not_requested' }, products: { status: 'not_requested' }, opportunity: { status: 'not_requested' } },
      not_converted: [{ line: 0, code: 'not_requested', description: 'Laptop' }],
    });
    const quote = await t('quotes').where({ quote_id: result.quote.quote_id }).first();
    expect(quote).toMatchObject({ status: 'accepted', accepted_by: null, sent_at: null, po_number: 'PO-77', created_by: userId });
    expect(new Date(quote.accepted_at).toISOString()).toBe('2026-12-10T15:00:00.000Z');
    expect(await t('quote_decisions').where({ quote_id: quote.quote_id })).toMatchObject([{
      decision: 'accepted', method: 'external', actor_user_id: userId, signer_name: 'Dana Buyer', signer_email: 'dana@example.test',
    }]);
    expect(await loadQuoteExternalSource(db, tenant, quote.quote_id)).toEqual({
      system: 'salesbuildr', external_quote_id: input.source.external_quote_id, external_number: 'SB-1001', url: 'https://example.test/quotes/1001',
    });

    const types = published.events.map((event) => event.eventType);
    expect(types).toContain('QUOTE_ACCEPTED');
    expect(types).not.toContain('QUOTE_SENT');
    expect(published.events.find((event) => event.eventType === 'QUOTE_ACCEPTED')?.payload)
      .toMatchObject({ acceptedByName: 'Dana Buyer', acceptedOnBehalf: false, previousStatus: 'draft' });
    expect(emailSend).not.toHaveBeenCalled();
  });

  it('still refuses draft to accepted for every other caller', async () => {
    const clientId = await addClient();
    const quote = await Quote.create(db, tenant, {
      client_id: clientId, title: 'Draft', currency_code: 'USD', is_template: false, subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
    } as any);
    await expect(Quote.update(db, tenant, quote.quote_id, { status: 'accepted' })).rejects.toThrow('Invalid quote status transition');
    await expect(Quote.update(db, tenant, quote.quote_id, { status: 'accepted' }, { system: true })).rejects.toThrow('Invalid quote status transition');
  });

  it('dates the quote in the acting user\'s time zone and starts the contract in the tenant\'s', async () => {
    const clientId = await addClient();
    const { serviceId } = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const before = await t('users').where({ user_id: userId }).first('timezone');
    const settings = await t('tenant_settings').first('settings');
    await t('users').where({ user_id: userId }).update({ timezone: 'Pacific/Auckland' });
    await t('tenant_settings').update({ settings: JSON.stringify({ ...(settings?.settings ?? {}), timezone: 'America/Los_Angeles' }) });
    try {
      const result = await run(order(clientId, {
        accepted_at: '2026-12-10T23:30:00-05:00', // 04:30Z on the 11th: the 11th in Auckland, the 10th in Los Angeles
        lines: [{ service_id: serviceId, description: 'Plan', quantity: 1, unit_price: 100, is_recurring: true, billing_frequency: 'monthly' }],
        options: { recurring_lines: 'draft_contract' },
      }));
      const quote = await db.raw("SELECT quote_date AT TIME ZONE 'UTC' AS d FROM quotes WHERE tenant = ? AND quote_id = ?", [tenant, result.quote.quote_id]);
      expect(new Date(quote.rows[0].d).toISOString().slice(0, 10)).toBe('2026-12-11');
      const assignment = await db.raw('SELECT start_date::date::text AS d FROM client_contracts WHERE tenant = ? AND contract_id = ?', [tenant, result.contract?.contract_id]);
      expect(assignment.rows[0].d).toBe('2026-12-10');
    } finally {
      await t('users').where({ user_id: userId }).update({ timezone: before?.timezone ?? null });
      await t('tenant_settings').update({ settings: settings?.settings ? JSON.stringify(settings.settings) : null });
    }
  });
});

describe('what each target creates', () => {
  it('puts products on a sales order, recurring lines on a draft contract, and leaves labour on the quote', async () => {
    const clientId = await addClient();
    const laptop = await addCatalogItem();
    const support = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const licence = await addCatalogItem();
    const setup = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const result = await run(order(clientId, {
      lines: [
        { service_id: laptop.serviceId, description: 'Laptop', quantity: 3, unit_price: 10000, cost: 7000, discount: { type: 'percentage', percentage: 10 } },
        { service_id: support.serviceId, description: 'Support', quantity: 5, unit_price: 2000, is_recurring: true, billing_frequency: 'monthly' },
        { service_id: licence.serviceId, description: 'Licence', quantity: 4, unit_price: 1500, is_recurring: true, billing_frequency: 'monthly' },
        { service_id: setup.serviceId, description: 'Setup', quantity: 1, unit_price: 50000 },
      ],
      options: { one_time_products: 'sales_order', recurring_lines: 'draft_contract' },
    }));

    expect(result.complete).toBe(true);
    expect(result.quote.status).toBe('converted');
    const soLines = await t('sales_order_lines').where({ so_id: result.sales_order?.so_id });
    expect(soLines.map((line) => [Number(line.quantity_ordered), Number(line.unit_price), Number(line.cost_snapshot)])).toEqual([[3, 9000, 7000]]);
    const contract = await t('contracts').where({ contract_id: result.contract?.contract_id }).first();
    expect(contract).toMatchObject({ status: 'draft', currency_code: 'USD' });
    const contractLines = await t('contract_lines').where({ contract_id: result.contract?.contract_id });
    // The recurring product keeps the ordered price per period: never a usage line.
    expect(contractLines.map((line) => line.contract_line_type)).toEqual(['Fixed', 'Fixed']);
    expect(result.not_converted).toMatchObject([{ line: 3, code: 'one_time_service', description: 'Setup' }]);
    expect((await t('client_contracts').where({ contract_id: contract.contract_id }).first()).is_active).toBe(false);
  });

  it('adds products to a ticket, uses up stock, and never bills them a second time', async () => {
    const clientId = await addClient();
    const ticketId = await addTicket(clientId);
    const dock = await addCatalogItem();
    const setup = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    await trackStock(dock.serviceId, 5);
    const result = await run(order(clientId, {
      lines: [
        { service_id: dock.serviceId, description: 'Dock', quantity: 3, unit_price: 10000, discount: { type: 'fixed', amount: 100 } },
        { service_id: setup.serviceId, description: 'Setup', quantity: 1, unit_price: 50000 },
      ],
      options: { one_time_products: 'ticket_materials', ticket_id: ticketId },
    }));

    expect(await onHand(dock.serviceId)).toBe(2);
    const rows = await t('ticket_materials').where({ ticket_id: ticketId }).orderBy('rate');
    // 29900 over 3 units: two rows, to the cent, as a sales order would split it.
    expect(rows.reduce((sum, row) => sum + Number(row.rate) * Number(row.quantity), 0)).toBe(29900);
    expect(new Set(rows.map((row) => row.quote_item_id)).size).toBe(1);
    expect(result.materials).toHaveLength(rows.length);
    expect(result.materials[0]).toMatchObject({ parent_type: 'ticket', parent_id: ticketId });
    expect(result.not_converted).toMatchObject([{ line: 1, code: 'one_time_service' }]);

    const quoteId = result.quote.quote_id;
    const quote = (await Quote.getById(db, tenant, quoteId))!;
    const preview = await buildQuoteConversionPreview(quote, db, tenant);
    expect(preview.invoice_items.map((item) => item.description)).toEqual(['Setup']);
    expect(preview.sales_order_items).toEqual([]);
    expect(preview.available_actions).toEqual(['invoice']);
    expect(preview.excluded_items).toMatchObject([{ description: 'Dock', reason: 'Already added to a ticket or project as a material' }]);
    expect((await runtimePreview(quote, db, tenant)).invoice_items.map((item) => item.description)).toEqual(['Setup']);
    await expect(convertQuoteToDraftSalesOrder(db, tenant, quoteId, userId)).rejects.toThrow('does not contain any one-time product items');

    // The workflow runtime's own invoice conversion leaves the dock and its discount out too.
    const trx = await db.transaction();
    const runtime = await runtimeConvertToInvoice(trx, tenant, quoteId, userId).finally(() => trx.rollback());
    expect(Number(runtime.invoice.subtotal)).toBe(50000);
    const { invoice } = await convertQuoteToDraftInvoice(db, tenant, quoteId, userId);
    expect(Number(invoice.subtotal)).toBe(50000);
    expect(invoice.invoice_charges).toHaveLength(1);
  });

  it('opens one ticket for the order and keeps it on a repeat', async () => {
    const clientId = await addClient();
    const item = await addCatalogItem();
    const input = order(clientId, {
      lines: [{ service_id: item.serviceId, description: 'Dock', quantity: 2, unit_price: 100 }],
      options: { one_time_products: 'ticket_materials', new_ticket: { board_id: boardId, title: 'SB-1001: order' } },
    });
    const auth = authorizer();
    const result = await run(input, auth);
    expect(auth.asked).toContain('ticket:create');
    expect(auth.asked).not.toContain('ticket:update');
    expect(await t('tickets').where({ client_id: clientId })).toMatchObject([{
      ticket_id: result.ticket!.ticket_id, ticket_number: result.ticket!.ticket_number, title: 'SB-1001: order', board_id: boardId, entered_by: userId,
    }]);
    expect(result).toMatchObject({
      complete: true, steps: { products: { status: 'done' } }, not_converted: [],
      materials: [{ parent_type: 'ticket', parent_id: result.ticket!.ticket_id, quantity: 2, rate: 100 }],
    });
    await vi.waitFor(() => expect(published.events.find((event) => event.eventType === 'TICKET_CREATED')?.payload)
      .toMatchObject({ suppressContactNotifications: true }));

    expect(await run(input)).toMatchObject({ outcome: 'already_imported', options_differ: false, ticket: result.ticket, materials: result.materials });
    expect(await t('tickets').where({ client_id: clientId })).toHaveLength(1);
  });

  it('shares the order ticket with the client’s default contact group', async () => {
    const clientId = await addClient();
    const groupId = randomUUID();
    await t('client_portal_visibility_groups').insert({ tenant, group_id: groupId, client_id: clientId, name: 'Approvers', is_client_default: true });
    const item = await addCatalogItem();
    const result = await run(order(clientId, {
      lines: [{ service_id: item.serviceId, description: 'Dock', quantity: 1, unit_price: 100 }],
      options: { one_time_products: 'ticket_materials', new_ticket: { board_id: boardId } },
    }));
    expect(await t('tickets').where({ ticket_id: result.ticket!.ticket_id }).first('contact_group_id')).toEqual({ contact_group_id: groupId });
  });

  it('opens no ticket for an order without products, and refuses an unknown board', async () => {
    const clientId = await addClient();
    const options = { one_time_products: 'ticket_materials' as const, new_ticket: { board_id: boardId } };
    const lines = [{ custom: true as const, description: 'Labour', quantity: 1, unit_price: 5000 }];
    expect(await run(order(clientId, { lines, options }))).toMatchObject({ ticket: null, steps: { products: { status: 'nothing_to_do' } } });
    expect(await t('tickets').where({ client_id: clientId })).toEqual([]);
    await expect(run(order(clientId, { lines, options: { ...options, new_ticket: { board_id: randomUUID() } } })))
      .rejects.toMatchObject({ code: 'not_found', path: ['options', 'new_ticket', 'board_id'] });
  });

  it('keeps a free-text line on the quote and spreads a discount on the whole order', async () => {
    const clientId = await addClient();
    const item = await addCatalogItem();
    const result = await run(order(clientId, {
      lines: [
        { service_id: item.serviceId, description: 'Laptop', quantity: 1, unit_price: 60000 },
        { custom: true, description: 'Setup', quantity: 2, unit_price: 20000 },
      ],
      discount: { type: 'percentage', percentage: 10, description: 'Partner' },
      options: { one_time_products: 'sales_order' },
    }));
    expect(result.quote).toMatchObject({ subtotal: 100000, discount_total: 10000 });
    expect(result.not_converted).toMatchObject([{ line: 1, code: 'one_time_service', description: 'Setup' }]);
    expect(await t('quote_items').where({ quote_id: result.quote.quote_id, is_discount: true }))
      .toMatchObject([{ description: 'Partner', applies_to_item_id: null }]);
    expect((await t('sales_order_lines').where({ so_id: result.sales_order!.so_id })).map((line) => Number(line.unit_price))).toEqual([54000]);

    const fixed = await run(order(clientId, {
      lines: [{ custom: true, description: 'Labour', quantity: 1, unit_price: 5000 }], discount: { type: 'fixed', amount: 1200 },
    }));
    expect(fixed.quote).toMatchObject({ subtotal: 5000, discount_total: 1200 });
  });

  it('takes a fractional percentage off to the cent, on a line and on the whole order', async () => {
    const clientId = await addClient();
    const item = await addCatalogItem();
    const support = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const result = await run(order(clientId, {
      lines: [
        { service_id: item.serviceId, description: 'Laptop', quantity: 1, unit_price: 10010, discount: { type: 'percentage', percentage: 7.5 } },
        { service_id: support.serviceId, description: 'Support', quantity: 1, unit_price: 5000, is_recurring: true, billing_frequency: 'monthly' },
      ],
      discount: { type: 'percentage', percentage: 12.5, description: 'Partner' },
      options: { one_time_products: 'sales_order', recurring_lines: 'draft_contract' },
    }));
    // 7.5% of 100.10 is 7.51; 12.5% of 150.10 is 18.76, as for a whole percentage.
    expect(result).toMatchObject({ complete: true, quote: { subtotal: 15010, discount_total: 751 + 1876 } });
    expect((await t('quote_items').where({ quote_id: result.quote.quote_id, is_discount: true }).orderBy('display_order'))
      .map((row) => [row.discount_type, Number(row.unit_price), row.discount_percentage])).toEqual([['fixed', 751, null], ['fixed', 1876, null]]);
  });

  it('writes its own texts in the language of the client', async () => {
    const clientId = await addClient({ properties: JSON.stringify({ defaultLocale: 'fr' }) });
    const item = await addCatalogItem();
    const result = await run(order(clientId, {
      lines: [{ service_id: item.serviceId, description: 'Dock', quantity: 1, unit_price: 1000 }],
      discount: { type: 'percentage', percentage: 10 },
      options: { one_time_products: 'ticket_materials', new_ticket: { board_id: boardId } },
    }));
    expect(await t('quote_items').where({ quote_id: result.quote.quote_id, is_discount: true }).first('description')).toEqual({ description: 'Rabais' });
    const ticket = await t('tickets').where({ client_id: clientId }).first();
    expect(JSON.stringify(ticket)).toContain(`La commande SB-1001 a été importée en tant que devis ${result.quote.quote_number}.`);
  });

  it('frees a line for conversion again when its material is removed', async () => {
    const clientId = await addClient();
    const ticketId = await addTicket(clientId);
    const item = await addCatalogItem();
    const result = await run(order(clientId, {
      lines: [{ service_id: item.serviceId, description: 'Dock', quantity: 1, unit_price: 100 }],
      options: { one_time_products: 'ticket_materials', ticket_id: ticketId },
    }));
    await deleteMaterial(db, tenant, 'ticket', result.materials[0].material_id, userId);
    const preview = await buildQuoteConversionPreview((await Quote.getById(db, tenant, result.quote.quote_id))!, db, tenant);
    expect(preview.available_actions).toEqual(['invoice', 'sales_order']);
  });

  it('adds products to a project, in the quote currency', async () => {
    const clientId = await addClient({ default_currency_code: 'USD' });
    const projectId = await addProject(clientId);
    const item = await addCatalogItem();
    const result = await run(order(clientId, {
      currency_code: 'EUR',
      lines: [{ service_id: item.serviceId, description: 'Switch', quantity: 2, unit_price: 4000 }],
      options: { one_time_products: 'project_materials', project_id: projectId },
    }));
    expect(result.quote.currency_code).toBe('EUR');
    expect(await t('project_materials').where({ project_id: projectId })).toMatchObject([{ currency_code: 'EUR', is_billed: false }]);
    expect(result.materials).toMatchObject([{ parent_type: 'project', parent_id: projectId, quantity: 2, rate: 4000 }]);
  });

  it('reports a line without stock and a serial-tracked line, and adds the rest', async () => {
    const clientId = await addClient();
    const ticketId = await addTicket(clientId);
    const short1 = await addCatalogItem();
    const serial = await addCatalogItem();
    const free = await addCatalogItem();
    await trackStock(short1.serviceId, 1);
    await trackStock(serial.serviceId, 0, true);
    const input = order(clientId, {
      lines: [
        { service_id: short1.serviceId, description: 'Scarce', quantity: 2, unit_price: 100 },
        { service_id: serial.serviceId, description: 'Serialized', quantity: 1, unit_price: 100 },
        { service_id: free.serviceId, description: 'Cable', quantity: 1, unit_price: 100 },
      ],
      options: { one_time_products: 'ticket_materials', ticket_id: ticketId },
    });
    const result = await run(input);
    expect(result.steps.products).toMatchObject({ status: 'done', code: 'lines_refused' });
    expect(result.not_converted.map((line) => [line.description, line.code])).toEqual([['Scarce', 'insufficient_stock'], ['Serialized', 'needs_serial_number']]);
    expect(result.materials.map((material) => material.service_id)).toEqual([free.serviceId]);
    expect(await onHand(short1.serviceId)).toBe(1);

    // A refusal is final for the import: more stock later does not add the line behind the MSP's back.
    await db.transaction((trx) => recordStockMovement(trx, tenant, { movement_type: 'receipt', service_id: short1.serviceId, quantity: 5, to_location_id: locationId }));
    const again = await run(input);
    expect(again.not_converted).toEqual(result.not_converted);
    expect(await t('ticket_materials').where({ ticket_id: ticketId })).toHaveLength(1);
  });

  it('redacts stock counts in insufficient_stock refusals unless includeStockCounts is true', async () => {
    const clientId = await addClient();
    const ticketId = await addTicket(clientId);
    const scarce = await addCatalogItem();
    await trackStock(scarce.serviceId, 1);

    const makeInput = () => order(clientId, {
      lines: [{ service_id: scarce.serviceId, description: 'Scarce Switch', quantity: 4, unit_price: 100 }],
      options: { one_time_products: 'ticket_materials', ticket_id: ticketId },
    });

    const redacted = await importOrderedQuote(
      { tenant, actingUserId: userId, authorizer: authorizer(), knex: db },
      makeInput(),
    );
    expect(redacted.not_converted).toHaveLength(1);
    expect(redacted.not_converted[0].code).toBe('insufficient_stock');
    expect(redacted.not_converted[0].reason).not.toMatch(/\d/);

    const detailed = await importOrderedQuote(
      { tenant, actingUserId: userId, authorizer: authorizer(), knex: db, includeStockCounts: true },
      makeInput(),
    );
    expect(detailed.not_converted).toHaveLength(1);
    expect(detailed.not_converted[0].code).toBe('insufficient_stock');
    expect(detailed.not_converted[0].reason).toMatch(/\d/);
  });

  it('reports a billing frequency the client cannot use and still creates the sales order', async () => {
    const clientId = await addClient();
    const plan = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const item = await addCatalogItem();
    const result = await run(order(clientId, {
      lines: [
        { service_id: plan.serviceId, description: 'Weekly check', quantity: 1, unit_price: 100, is_recurring: true, billing_frequency: 'weekly' },
        { service_id: item.serviceId, description: 'Switch', quantity: 1, unit_price: 100 },
      ],
      options: { one_time_products: 'sales_order', recurring_lines: 'draft_contract' },
    }));
    expect(result.steps.contract).toMatchObject({ status: 'not_done', code: 'frequency_not_allowed' });
    expect(result.sales_order?.so_id).toBeTruthy();
    expect(result.contract).toBeNull();
    expect(result.complete).toBe(true);
  });
});

describe('the catalog', () => {
  it('matches by SKU, then by MPN, then a service by SKU', async () => {
    const clientId = await addClient();
    const bySku = await addCatalogItem();
    const byMpn = await addCatalogItem();
    const service = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const before = await counts();
    const result = await run(order(clientId, {
      lines: [
        { product: { name: 'A', sku: ` ${bySku.sku} ` }, description: 'A', quantity: 1, unit_price: 100 },
        { product: { name: 'B', mpn: byMpn.sku }, description: 'B', quantity: 1, unit_price: 100 },
        { product: { name: 'C', sku: service.sku }, description: 'C', quantity: 1, unit_price: 100 },
      ],
      options: { create_missing_products: true, product_service_type_id: typeId },
    }));
    const items = await QuoteItem.listByQuoteId(db, tenant, result.quote.quote_id);
    expect(items.map((item) => item.service_id)).toEqual([bySku.serviceId, byMpn.serviceId, service.serviceId]);
    expect((await counts()).products).toBe(before.products);
    expect(result.products_created).toEqual([]);
  });

  it('refuses a SKU and an MPN that name different products', async () => {
    const clientId = await addClient();
    const a = await addCatalogItem();
    const b = await addCatalogItem();
    await expect(run(order(clientId, { lines: [{ product: { name: 'X', sku: a.sku, mpn: b.sku }, description: 'X', quantity: 1, unit_price: 1 }] })))
      .rejects.toMatchObject({ code: 'conflict', path: ['lines', 0, 'product'] });
  });

  it('fails naming the line, and keeps nothing, when a product is unknown and creation is off', async () => {
    const clientId = await addClient();
    const before = await counts();
    await expect(run(order(clientId, {
      lines: [{ product: { name: 'Mystery', sku: `NEW-${short()}` }, description: 'Mystery box', quantity: 1, unit_price: 100 }],
    }))).rejects.toMatchObject({ code: 'validation', path: ['lines', 0, 'product'], message: expect.stringContaining('Line 1 ("Mystery box")') });
    expect(await counts()).toEqual(before);
  });

  it('creates a missing product without a price, and nothing quotes it at zero', async () => {
    const clientId = await addClient();
    const sku = `NEW-${short()}`;
    const result = await run(order(clientId, {
      lines: [
        { product: { name: 'Firewall', sku, vendor: 'Acme', manufacturer: 'Acme Corp', serialized: true }, description: 'Firewall', quantity: 1, unit_price: 88800, cost: 60000 },
        { product: { name: 'Firewall', sku }, description: 'Spare firewall', quantity: 1, unit_price: 80000 },
      ],
      options: { one_time_products: 'sales_order', create_missing_products: true, product_service_type_id: typeId },
    }));

    expect(result.products_created).toEqual([{
      line: 0, service_id: expect.any(String), name: 'Firewall', sku, needs: 'catalog_price', quoted_unit_price: 88800, currency_code: 'USD',
    }]);
    const serviceId = result.products_created[0].service_id;
    const product = await t('service_catalog').where({ service_id: serviceId }).first();
    expect(product).toMatchObject({ item_kind: 'product', default_rate: null, cost: null, vendor: 'Acme', manufacturer: 'Acme Corp', is_active: true });
    expect(await t('service_prices').where({ service_id: serviceId })).toEqual([]);
    expect(await t('product_inventory_settings').where({ service_id: serviceId }).first()).toMatchObject({ is_serialized: true, track_stock: true });
    // The order keeps the quoted price and the supplied cost.
    const soLines = await t('sales_order_lines').where({ so_id: result.sales_order?.so_id }).orderBy('unit_price');
    expect(soLines.map((line) => [Number(line.unit_price), line.cost_snapshot == null ? null : Number(line.cost_snapshot)])).toEqual([[80000, null], [88800, 60000]]);

    const draft = await Quote.create(db, tenant, {
      client_id: clientId, title: 'Next deal', currency_code: 'USD', is_template: false, subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
    } as any);
    await expect(QuoteItem.create(db, tenant, { quote_id: draft.quote_id, service_id: serviceId, quantity: 1 } as any))
      .rejects.toThrow('Set an explicit price in the quote currency');
  });

  it('keeps a product without a price out of every other path that would bill it at zero', async () => {
    const clientId = await addClient({ default_currency_code: 'USD' });
    const name = `Unpriced ${short()}`;
    const { products_created: [{ service_id: serviceId }] } = await run(order(clientId, {
      lines: [{ product: { name }, description: 'Unpriced', quantity: 1, unit_price: 500 }],
      options: { create_missing_products: true, product_service_type_id: typeId },
    }));

    // The catalog list still reads, and saving the row back does not turn "no price" into 0.
    const listed = (await runWithTenant(tenant, () => Service.getAll(db))).find((service) => service.service_id === serviceId);
    expect(listed?.default_rate).toBeNull();
    await runWithTenant(tenant, () => db.transaction((trx) => Service.update(trx, serviceId, { ...listed, description: 'Edited' } as any)));
    expect(await t('service_catalog').where({ service_id: serviceId }).first()).toMatchObject({ default_rate: null, description: 'Edited' });

    // A quote built by a workflow refuses the line like the quote editor does.
    const draft = await Quote.create(db, tenant, {
      client_id: clientId, title: 'Workflow', currency_code: 'USD', is_template: false, subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
    } as any);
    await expect(RuntimeQuoteItem.create(db, tenant, { quote_id: draft.quote_id, service_id: serviceId, quantity: 1 } as any))
      .rejects.toThrow('Set an explicit price in the quote currency');

    // Staging it for a project asks for a rate.
    await t('product_inventory_settings').insert({ tenant, service_id: serviceId, track_stock: true, is_serialized: false, cost_currency: 'USD', default_location_id: locationId });
    await db.transaction((trx) => recordStockMovement(trx, tenant, { movement_type: 'receipt', service_id: serviceId, quantity: 3, to_location_id: locationId }));
    const projectId = await addProject(clientId);
    await expect(reserveStagingLines(db, tenant, { project_id: projectId, service_id: serviceId, quantity: 1 }, userId))
      .rejects.toThrow(`${name} has no catalog price. Enter a rate.`);

    // A kit priced from its components refuses it instead of counting it as 0.
    const kit = await addCatalogItem();
    await t('product_inventory_settings').insert({ tenant, service_id: kit.serviceId, track_stock: true, is_serialized: false, is_kit: true, kit_pricing_mode: 'sum', cost_currency: 'USD' });
    await t('kit_components').insert({ tenant, kit_service_id: kit.serviceId, component_service_id: serviceId, quantity: 1 });
    await expect(db.transaction((trx) => resolveKitPriceInTransaction(trx, tenant, kit.serviceId))).rejects.toThrow('no catalog price');

    // Usage recorded against it blocks the invoice until the product has a price.
    // (On Citus the engine's own time-entry query joins local and distributed tables and cannot run.)
    if (process.env.TEST_DB_BACKEND === 'citus') return;
    await t('usage_tracking').insert({ tenant, client_id: clientId, service_id: serviceId, usage_date: '2026-12-05', quantity: 2, invoiced: false });
    const unresolved = (requireCatalogPricingDecision: boolean) => runWithTenant(tenant, async () => {
      const engine = new BillingEngine() as any;
      await engine.initKnex();
      return engine.calculateUnresolvedNonContractCharges(clientId, { startDate: '2026-12-01', endDate: '2027-01-01' }, { requireCatalogPricingDecision });
    });
    await expect(unresolved(true)).rejects.toThrow(`Usage was recorded for products that have no catalog price (${name})`);
    expect(await unresolved(false)).toHaveLength(1); // the to-do list still shows it
  });

  it('rolls created products back with everything else when the import fails later', async () => {
    const clientId = await addClient();
    const before = await counts();
    const input = order(clientId, {
      lines: [
        { product: { name: 'Half', sku: `HALF-${short()}` }, description: 'Half', quantity: 1, unit_price: 100 },
        { service_id: randomUUID(), description: 'Ghost', quantity: 1, unit_price: 100 },
      ],
      options: { create_missing_products: true, product_service_type_id: typeId },
    });
    await expect(run(input)).rejects.toMatchObject({ code: 'not_found', path: ['lines', 1, 'service_id'] });
    expect(await counts()).toEqual(before);
    expect(published.events).toEqual([]);
  });

  it('never changes the price or cost of a product it matches, through every conversion', async () => {
    const item = await addCatalogItem({ default_rate: 20000, cost: 15000 });
    const licence = await addCatalogItem({ default_rate: 3000, cost: 2000 });
    for (const product of [item, licence]) {
      await t('service_prices').insert({ tenant, service_id: product.serviceId, currency_code: 'USD', rate: 20000, effective_date: '2026-01-01', display_order: 0 });
    }
    const catalog = async () => ({
      items: await t('service_catalog').whereIn('service_id', [item.serviceId, licence.serviceId]).orderBy('service_id'),
      prices: await t('service_prices').whereIn('service_id', [item.serviceId, licence.serviceId]).orderBy('service_id'),
      books: await t('catalog_price_books').count('* as n').first(),
    });
    const before = await catalog();
    const lines = [
      { product: { name: 'Other name', sku: item.sku, vendor: 'Someone else' }, description: 'Deal item', quantity: 2, unit_price: 11111, cost: 9999 },
      { service_id: licence.serviceId, description: 'Deal licence', quantity: 2, unit_price: 1234, cost: 999, is_recurring: true, billing_frequency: 'monthly' as const },
    ];

    const onOrder = await run(order(await addClient(), { lines, options: { one_time_products: 'sales_order', recurring_lines: 'draft_contract' } }));
    const ticketClient = await addClient();
    const onTicket = await run(order(ticketClient, { lines, options: { one_time_products: 'ticket_materials', ticket_id: await addTicket(ticketClient) } }));
    const projectClient = await addClient();
    const onProject = await run(order(projectClient, { lines, options: { one_time_products: 'project_materials', project_id: await addProject(projectClient) } }));
    const onInvoice = await run(order(await addClient(), { lines }));
    const { invoice } = await convertQuoteToDraftInvoice(db, tenant, onInvoice.quote.quote_id, userId);

    expect(await catalog()).toEqual(before);
    for (const result of [onOrder, onTicket, onProject, onInvoice]) {
      const items = await QuoteItem.listByQuoteId(db, tenant, result.quote.quote_id);
      expect(items.map((row) => [row.unit_price, row.cost, row.cost_currency])).toEqual([[11111, 9999, 'USD'], [1234, 999, 'USD']]);
    }
    expect(await t('sales_order_lines').where({ so_id: onOrder.sales_order?.so_id }).first()).toMatchObject({ unit_price: expect.anything() });
    expect(Number((await t('sales_order_lines').where({ so_id: onOrder.sales_order?.so_id }).first()).unit_price)).toBe(11111);
    expect(onTicket.materials.map((material) => material.rate)).toEqual([11111]);
    expect(onProject.materials.map((material) => material.rate)).toEqual([11111]);
    expect(invoice.invoice_charges?.map((charge) => Number(charge.unit_price))).toEqual([11111]);
    const contractLine = await t('contract_lines').where({ contract_id: onOrder.contract?.contract_id }).first();
    expect(Number((await t('contract_line_services').where({ contract_line_id: contractLine.contract_line_id }).first()).custom_rate)).toBe(1234);
  });
});

describe('records of the wrong client', () => {
  it('refuses an unknown client and records that belong to another one', async () => {
    const clientId = await addClient();
    const other = await addClient();
    const { serviceId } = await addCatalogItem();
    const lines = [{ service_id: serviceId, description: 'Item', quantity: 1, unit_price: 100 }];
    const before = await counts();
    await expect(run(order(randomUUID(), { lines }))).rejects.toMatchObject({ code: 'not_found', path: ['client_id'] });
    await expect(run(order(clientId, { lines, opportunity_id: await addOpportunity(other) }))).rejects.toMatchObject({ code: 'validation', path: ['opportunity_id'] });
    await expect(run(order(clientId, { lines, options: { one_time_products: 'ticket_materials', ticket_id: await addTicket(other) } })))
      .rejects.toMatchObject({ code: 'validation', path: ['options', 'ticket_id'] });
    expect(await counts()).toEqual(before);
  });
});

describe('the opportunity', () => {
  async function dealOrder(overrides: Partial<OrderedQuoteImportInput> = {}) {
    const clientId = await addClient();
    const opportunityId = await addOpportunity(clientId);
    const laptop = await addCatalogItem();
    const plan = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const input = order(clientId, {
      opportunity_id: opportunityId,
      lines: [
        { service_id: laptop.serviceId, description: 'Laptop', quantity: 2, unit_price: 10000 },
        { service_id: plan.serviceId, description: 'Plan', quantity: 1, unit_price: 3000, is_recurring: true, billing_frequency: 'monthly' },
      ],
      options: { one_time_products: 'sales_order', recurring_lines: 'draft_contract', win_opportunity: true },
      ...overrides,
    });
    return { input, opportunityId, clientId };
  }

  it('gets the evidence, the locked values and the contract, and is won', async () => {
    const { input, opportunityId } = await dealOrder();
    const result = await run(input);
    expect(result.opportunity).toMatchObject({ opportunity_id: opportunityId, status: 'won' });
    const opportunity = await t('opportunities').where({ opportunity_id: opportunityId }).first();
    expect(opportunity).toMatchObject({ status: 'won', stage: 'won', values_locked_by_quote: true, converted_contract_id: result.contract?.contract_id });
    expect([Number(opportunity.mrr_cents), Number(opportunity.hardware_cents)]).toEqual([3000, 20000]);
    const evidence = await t('opportunity_evidence').where({ opportunity_id: opportunityId }).pluck('checkpoint');
    expect(evidence.sort()).toEqual(['verbal', 'won']);
    expect(published.events.map((event) => event.eventType)).toContain('OPPORTUNITY_STATUS_CHANGED');
  });

  it.each([true, false])('that was won before its order arrived gets the contract (win_opportunity: %s)', async (win) => {
    const { input, opportunityId } = await dealOrder();
    await t('opportunities').where({ opportunity_id: opportunityId }).update({ status: 'won', stage: 'won' });
    const result = await run({ ...input, options: { ...input.options, win_opportunity: win } });
    expect(result.steps.opportunity).toMatchObject(win ? { status: 'done', code: 'already_won' } : { status: 'not_requested' });
    expect(result.contract).not.toBeNull();
    const won = () => t('opportunities').where({ opportunity_id: opportunityId }).first();
    expect(await won()).toMatchObject({ status: 'won', stage: 'won', values_locked_by_quote: true, converted_contract_id: result.contract?.contract_id });
    // A second order of the same deal does not replace it.
    await run({ ...input, source: { system: 'salesbuildr', external_quote_id: randomUUID() } });
    expect((await won()).converted_contract_id).toBe(result.contract?.contract_id);
  });

  it('stays open, with the reason, when a close gate refuses; the import still succeeds', async () => {
    registerOpportunityCloseGate({ id: 'test.gate', canClose: async () => ({ ok: false, reason: 'Resolve 1 open commitment first', refusal: { code: 'open_commitments', count: 1 } }) });
    try {
      const { input, opportunityId } = await dealOrder();
      const result = await run(input);
      expect(result.complete).toBe(true);
      expect(result.steps.opportunity).toEqual({ status: 'not_done', code: 'close_gate_refused', reason: 'Resolve 1 open commitment first', refusal: { code: 'open_commitments', count: 1 } });
      expect(result.sales_order?.so_id).toBeTruthy();
      expect(result.opportunity?.status).toBe('open');
      expect((await t('opportunities').where({ opportunity_id: opportunityId }).first()).values_locked_by_quote).toBe(true);
    } finally {
      resetOpportunityCloseGatesForTests();
    }
  });

  it('refuses a second currency on the deal, and leaves a lost deal alone', async () => {
    const { input, opportunityId, clientId } = await dealOrder();
    await run(input);
    await expect(run({ ...input, source: { system: 'salesbuildr', external_quote_id: randomUUID() }, currency_code: 'EUR' }))
      .rejects.toMatchObject({ code: 'conflict', path: ['currency_code'] });
    expect(opportunityId).toBeTruthy();

    const lost = await addOpportunity(clientId, { status: 'lost', stage: 'lost' });
    const result = await run({ ...input, source: { system: 'salesbuildr', external_quote_id: randomUUID() }, opportunity_id: lost });
    expect(result.steps.opportunity).toMatchObject({ status: 'not_done', code: 'opportunity_closed' });
  });
});

describe('sending the same quote again', () => {
  it('returns the first result and creates nothing, and says when the content differs', async () => {
    const clientId = await addClient();
    const { serviceId } = await addCatalogItem();
    const input = order(clientId, {
      lines: [{ service_id: serviceId, description: 'Item', quantity: 1, unit_price: 100 }],
      options: { one_time_products: 'sales_order' },
    });
    const first = await run(input);
    const before = { ...(await counts()), orders: (await t('sales_orders').count('* as n').first())?.n };
    const second = await run(input);
    expect(second).toEqual({ ...first, outcome: 'already_imported' });

    const changed = await run({ ...input, lines: [{ ...input.lines[0], unit_price: 999 }], options: { one_time_products: 'none' } });
    expect(changed).toMatchObject({ outcome: 'already_imported', content_differs: true, options_differ: true, sales_order: first.sales_order });
    expect(changed.quote.subtotal).toBe(100);
    expect({ ...(await counts()), orders: (await t('sales_orders').count('* as n').first())?.n }).toEqual(before);
  });

  it('keeps one quote when the same order arrives twice at once', async () => {
    const clientId = await addClient();
    const sku = `RACE-${short()}`;
    const input = order(clientId, {
      lines: [{ product: { name: 'Race', sku }, description: 'Race', quantity: 1, unit_price: 100 }],
      options: { one_time_products: 'sales_order', create_missing_products: true, product_service_type_id: typeId },
    });
    const results = await Promise.all([run(input), run(input), run(input)]);
    expect(results.map((result) => result.outcome).sort()).toEqual(['already_imported', 'already_imported', 'imported']);
    expect(new Set(results.map((result) => result.quote.quote_id)).size).toBe(1);
    expect(new Set(results.map((result) => result.sales_order?.so_id)).size).toBe(1);
    expect(await t('service_catalog').where({ sku })).toHaveLength(1);
  });

  it('continues after a stop at each step, without repeating what is done', async () => {
    const clientId = await addClient();
    const opportunityId = await addOpportunity(clientId);
    const item = await addCatalogItem();
    const plan = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const input = order(clientId, {
      opportunity_id: opportunityId,
      lines: [
        { service_id: item.serviceId, description: 'Item', quantity: 1, unit_price: 100 },
        { service_id: plan.serviceId, description: 'Plan', quantity: 1, unit_price: 100, is_recurring: true, billing_frequency: 'monthly' },
      ],
      options: { one_time_products: 'sales_order', recurring_lines: 'draft_contract', win_opportunity: true },
    });

    /** Every insert into `table` fails while `work` runs (a constraint, because Citus has no triggers). */
    const breakOn = async (table: string, work: () => Promise<any>) => {
      await db.raw(`ALTER TABLE ${table} ADD CONSTRAINT test_import_stop CHECK (tenant IS NULL) NOT VALID`);
      try { return await work(); } finally { await db.raw(`ALTER TABLE ${table} DROP CONSTRAINT test_import_stop`); }
    };
    const afterAcceptance = await breakOn('contracts', () => run(input));
    expect(afterAcceptance).toMatchObject({
      outcome: 'imported', complete: false, contract: null, sales_order: null, quote: { status: 'accepted' },
      steps: { contract: { code: 'failed' }, products: { code: 'not_attempted' }, opportunity: { code: 'not_attempted' } },
    });
    const afterContract = await breakOn('sales_orders', () => run(input));
    expect(afterContract).toMatchObject({ outcome: 'already_imported', complete: false, steps: { contract: { status: 'done' }, products: { code: 'failed' } } });

    const afterProducts = await breakOn('opportunity_evidence', () => run(input));
    expect(afterProducts).toMatchObject({ complete: false, steps: { products: { status: 'done' }, opportunity: { code: 'failed' } }, opportunity: { status: 'open' } });
    const finished = await run(input);
    expect(finished).toMatchObject({ complete: true, contract: afterContract.contract, opportunity: { status: 'won' } });
    expect(await t('sales_orders').where({ quote_id: finished.quote.quote_id })).toHaveLength(1);
    expect(await t('contracts').where({ owner_client_id: clientId })).toHaveLength(1);
    expect(await run(input)).toEqual({ ...finished });
  });

  it('respects what the MSP did in between', async () => {
    const clientId = await addClient();
    const ticketId = await addTicket(clientId);
    const item = await addCatalogItem();
    const make = () => order(clientId, {
      lines: [{ service_id: item.serviceId, description: 'Item', quantity: 1, unit_price: 100 }],
      options: { one_time_products: 'ticket_materials', ticket_id: ticketId },
    });
    /** Import, then forget the products step, as if the process had stopped before it. */
    const stoppedBeforeProducts = async (input: OrderedQuoteImportInput) => {
      const result = await run(input);
      await t('ticket_materials').whereIn('ticket_material_id', result.materials.map((material) => material.material_id)).del();
      const where = { integration_type: 'salesbuildr', external_entity_id: input.source.external_quote_id };
      const { metadata } = await t('tenant_external_entity_mappings').where(where).first('metadata');
      await t('tenant_external_entity_mappings').where(where).update({ metadata: JSON.stringify({ ...metadata, steps: { contract: { status: 'not_requested' } } }) });
      return result.quote.quote_id;
    };

    const converted = make();
    await convertQuoteToDraftSalesOrder(db, tenant, await stoppedBeforeProducts(converted), userId);
    expect((await run(converted)).steps.products).toMatchObject({ status: 'not_done', code: 'already_on_sales_order' });

    const cancelled = make();
    const cancelledId = await stoppedBeforeProducts(cancelled);
    await Quote.update(db, tenant, cancelledId, { status: 'cancelled' });
    expect((await run(cancelled)).steps.products).toMatchObject({ status: 'not_done', code: 'quote_changed' });
    expect(await t('ticket_materials').where({ ticket_id: ticketId })).toEqual([]);
  });
});

describe('permissions', () => {
  it('asks for what the options need before writing anything, and again on a repeat', async () => {
    const clientId = await addClient();
    const ticketId = await addTicket(clientId);
    const opportunityId = await addOpportunity(clientId);
    const input = order(clientId, {
      opportunity_id: opportunityId,
      lines: [{ product: { name: 'Serial', sku: `PERM-${short()}`, serialized: true }, description: 'Serial', quantity: 1, unit_price: 100 }],
      options: { one_time_products: 'ticket_materials', ticket_id: ticketId, create_missing_products: true, product_service_type_id: typeId },
    });
    const required = ['billing:create', 'billing:update', 'service:create', 'inventory:create', 'ticket:update', 'opportunities:update'];
    const before = await counts();
    for (const permission of required) {
      await expect(run(input, authorizer([permission]))).rejects.toMatchObject({ code: 'forbidden', message: expect.stringContaining(permission) });
    }
    await expect(run(input, authorizer(['ticket-record']))).rejects.toMatchObject({ code: 'not_found' });
    expect(await counts()).toEqual(before);

    const granted = authorizer();
    await run(input, granted);
    expect(granted.asked).toEqual(required);
    for (const permission of required) {
      await expect(run(input, authorizer([permission]))).rejects.toBeInstanceOf(OrderedQuoteImportError);
    }
    await expect(run(input, authorizer(['quote-record']))).rejects.toMatchObject({ code: 'not_found' });
  });

  it('cannot run inside a caller transaction', async () => {
    const clientId = await addClient();
    await expect(withTransaction(db, (trx) => importOrderedQuote({ tenant, actingUserId: userId, authorizer: authorizer(), knex: trx as unknown as Knex }, order(clientId))))
      .rejects.toThrow('cannot run inside a transaction');
  });

  it('applies quote scopes to accepting and converting an imported order', async () => {
    const clientId = await addClient();
    const { serviceId } = await addCatalogItem({ item_kind: 'service', billing_method: 'fixed' });
    const input = order(clientId, {
      lines: [{ service_id: serviceId, description: 'Support', quantity: 1, unit_price: 100, is_recurring: true, billing_frequency: 'monthly' }],
      options: { recurring_lines: 'draft_contract' },
    });
    const before = await counts();
    await expect(run(input, authorizer(['billing:read']))).rejects.toMatchObject({
      code: 'forbidden', message: expect.stringContaining('billing:read'),
    });
    await expect(run(input, authorizer(['quote:update']))).rejects.toMatchObject({
      code: 'forbidden', message: expect.stringContaining('accept'),
    });
    expect(await counts()).toEqual(before);
    await expect(run(input, authorizer(['quote:convert']))).rejects.toMatchObject({
      code: 'forbidden', message: expect.stringContaining('continue'),
    });
    await expect(run(input)).resolves.toMatchObject({
      outcome: 'already_imported', contract: { contract_id: expect.any(String) },
    });
  });
});
