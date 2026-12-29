/**
 * POST /api/v1/quotes/import-ordered and conversion_type "sales_order" through the real controller,
 * service, permission tables and database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const { ApiQuoteController } = await import('@/lib/api/controllers/ApiQuoteController');

let db: Knex;
let tenant: string;
let clientId: string;
let typeId: string;

const t = (table: string) => tenantDb(db, tenant).table(table);
const short = () => randomUUID().slice(0, 8);
const FULL = ['billing:read', 'billing:create', 'billing:update'];

async function userWith(permissions: string[], userType = 'internal') {
  const userId = randomUUID();
  const roleId = randomUUID();
  await t('users').insert({ tenant, user_id: userId, username: `api-${short()}`, email: `${short()}@example.test`, hashed_password: 'x', user_type: userType, is_inactive: false });
  await t('roles').insert({ tenant, role_id: roleId, role_name: `API ${short()}`, msp: true, client: false });
  await t('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  for (const permission of permissions) {
    const [resource, action] = permission.split(':');
    const existing = await t('permissions').where({ resource, action, msp: true }).first('permission_id');
    const permissionId = existing?.permission_id ?? randomUUID();
    if (!existing) await t('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
    await t('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  }
  return { user_id: userId, user_type: userType, tenant };
}

function controllerAs(user: Awaited<ReturnType<typeof userWith>>) {
  const controller = new ApiQuoteController();
  vi.spyOn(controller as any, 'authenticate').mockImplementation(async (req: any) => {
    req.context = { tenant, userId: user.user_id, user, apiKeyId: randomUUID() };
    return req;
  });
  return controller;
}

function request(path: string, body?: unknown, params?: Record<string, string>, method = 'POST') {
  const req = new NextRequest(`https://example.test${path}`, {
    method,
    headers: { 'x-api-key': 'test', 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (params) (req as any).params = Promise.resolve(params);
  return req;
}

async function post(user: Awaited<ReturnType<typeof userWith>>, body: unknown) {
  const res = await controllerAs(user).importOrdered()(request('/api/v1/quotes/import-ordered', body));
  return { status: res.status, body: await res.json() };
}

async function product(): Promise<string> {
  const [row] = await t('service_catalog').insert({
    tenant, service_name: `API item ${short()}`, sku: `API-${short()}`, item_kind: 'product', billing_method: 'usage',
    custom_service_type_id: typeId, default_rate: 5000, unit_of_measure: 'each', is_active: true,
  }).returning('service_id');
  return row.service_id;
}

const order = (serviceId: string, overrides: Record<string, unknown> = {}) => ({
  source: { system: 'salesbuildr', external_quote_id: randomUUID(), external_number: 'SB-9', url: 'https://example.test/q/9' },
  client_id: clientId,
  currency_code: 'usd',
  title: 'API import',
  accepted_at: '2026-12-10T15:00:00+01:00',
  accepted_by: { email: 'buyer@example.test' },
  lines: [{ service_id: serviceId, description: 'Item', quantity: 2, unit_price: 4000 }],
  ...overrides,
});

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  ({ tenant } = await db('users').where({ user_type: 'internal' }).first('tenant'));
  typeId = (await t('service_types').first('id')).id;
  clientId = randomUUID();
  await t('clients').insert({ tenant, client_id: clientId, client_name: 'API import client', billing_cycle: 'monthly' });
}, 300_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.destroy();
});

describe('POST /api/v1/quotes/import-ordered', () => {
  it('answers 201 with what was created, then 200 with the same on a repeat', async () => {
    const user = await userWith(FULL);
    const body = order(await product(), { options: { one_time_products: 'sales_order' } });
    const first = await post(user, body);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      outcome: 'imported', complete: true,
      quote: { status: 'converted', currency_code: 'USD', subtotal: 8000, quote_number: expect.any(String) },
      sales_order: { so_id: expect.any(String), so_number: expect.any(String) },
      steps: { products: { status: 'done' }, contract: { status: 'not_requested' } },
      not_converted: [],
    });

    const second = await post(user, body);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual({ ...first.body.data, outcome: 'already_imported' });

    const changed = await post(user, { ...body, title: 'Other title' });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ content_differs: true, quote: { quote_id: first.body.data.quote.quote_id } });
    expect((await t('quotes').where({ quote_id: first.body.data.quote.quote_id }).first()).title).toBe('API import');
  });

  it('answers 403 for each missing permission, and to a client user, before writing', async () => {
    const serviceId = await product();
    const before = (await t('quotes').count('* as n').first())?.n;
    const create = { lines: [{ product: { name: 'New', sku: `N-${short()}`, serialized: true }, description: 'New', quantity: 1, unit_price: 1 }], options: { create_missing_products: true, product_service_type_id: typeId } };
    const cases: Array<[string[], Record<string, unknown>, string]> = [
      [['billing:read', 'billing:update'], {}, 'create'],
      [['billing:read', 'billing:create'], {}, 'update'],
      [FULL, create, 'service:create'],
      [[...FULL, 'service:create'], create, 'inventory:create'],
      [FULL, { options: { one_time_products: 'ticket_materials', ticket_id: randomUUID() } }, 'ticket:update'],
      [FULL, { options: { one_time_products: 'project_materials', project_id: randomUUID() } }, 'project:update'],
      [FULL, { opportunity_id: randomUUID() }, 'opportunities:update'],
    ];
    for (const [permissions, overrides, missing] of cases) {
      const res = await post(await userWith(permissions), order(serviceId, overrides));
      expect([missing, res.status]).toEqual([missing, 403]);
      expect(res.body.error.message).toContain(missing);
    }
    expect((await post(await userWith(FULL, 'client'), order(serviceId))).status).toBe(403);
    expect((await t('quotes').count('* as n').first())?.n).toBe(before);
  });

  it('answers 404 for records that do not exist', async () => {
    const serviceId = await product();
    const user = await userWith([...FULL, 'ticket:update', 'project:update', 'opportunities:update']);
    for (const overrides of [
      { client_id: randomUUID() },
      { opportunity_id: randomUUID() },
      { options: { one_time_products: 'ticket_materials', ticket_id: randomUUID() } },
      { options: { one_time_products: 'project_materials', project_id: randomUUID() } },
    ]) {
      expect((await post(user, order(serviceId, overrides))).status).toBe(404);
    }
  });

  it('adds materials to a ticket and a project the user may update, under the real record rules', async () => {
    const user = await userWith([...FULL, 'ticket:update', 'project:update']);
    const status = async (type: string) => (await t('statuses').where({ status_type: type }).first('status_id')).status_id;
    const ticketId = randomUUID();
    await t('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: `T-${short()}`, title: 'API', client_id: clientId, status_id: await status('ticket'), entered_by: user.user_id });
    const projectId = randomUUID();
    await t('projects').insert({ tenant, project_id: projectId, project_name: 'API', status: await status('project'), wbs_code: short(), client_id: clientId, project_number: `P-${short()}` });

    for (const options of [
      { one_time_products: 'ticket_materials', ticket_id: ticketId },
      { one_time_products: 'project_materials', project_id: projectId },
    ]) {
      const res = await post(user, order(await product(), { options }));
      expect(res.status).toBe(201);
      expect(res.body.data.materials).toMatchObject([{ quantity: 2, rate: 4000, parent_id: options.ticket_id ?? options.project_id }]);
    }
  });

  it('answers 400 naming the field for an invalid body', async () => {
    const user = await userWith(FULL);
    const serviceId = await product();
    const line = { service_id: serviceId, description: 'Item', quantity: 1, unit_price: 100 };
    const cases: Array<[Record<string, unknown>, Array<string | number>]> = [
      [{ accepted_at: '2026-12-10T15:00:00' }, ['accepted_at']],
      [{ accepted_at: new Date(Date.now() + 86_400_000).toISOString() }, ['accepted_at']],
      [{ accepted_by: {} }, ['accepted_by']],
      [{ currency_code: 'ZZZ' }, ['currency_code']],
      [{ source: { system: 'salesbuildr', external_quote_id: 'x', url: 'javascript:alert(1)' } }, ['source', 'url']],
      [{ source: { system: 'Sales Buildr', external_quote_id: 'x' } }, ['source', 'system']],
      [{ lines: [] }, ['lines']],
      [{ lines: [line, { ...line, quantity: 1.5 }] }, ['lines', 1, 'quantity']],
      [{ lines: [{ ...line, unit_price: -1 }] }, ['lines', 0, 'unit_price']],
      [{ lines: [{ ...line, is_recurring: true }] }, ['lines', 0, 'billing_frequency']],
      [{ lines: [{ ...line, product: { name: 'Both' } }] }, ['lines', 0]],
      [{ lines: [{ ...line, discount: { type: 'fixed', amount: 101 } }] }, ['lines', 0, 'discount', 'amount']],
      [{ options: { create_missing_products: true } }, ['options', 'product_service_type_id']],
      [{ options: { one_time_products: 'ticket_materials' } }, ['options', 'ticket_id']],
      [{ options: { one_time_products: 'ticket_materials', ticket_id: randomUUID(), new_ticket: { board_id: randomUUID() } } }, ['options', 'ticket_id']],
      [{ options: { one_time_products: 'sales_order', new_ticket: { board_id: randomUUID() } } }, ['options', 'new_ticket']],
      [{ lines: [{ ...line, custom: true }] }, ['lines', 0]],
      [{ lines: [{ custom: true, description: 'Care', quantity: 1, unit_price: 100, is_recurring: true, billing_frequency: 'monthly' }] }, ['lines', 0, 'custom']],
      [{ discount: { type: 'fixed', amount: 8001 } }, ['discount', 'amount']],
      [{ options: { win_opportunity: true } }, ['options', 'win_opportunity']],
    ];
    for (const [overrides, path] of cases) {
      const res = await post(user, order(serviceId, overrides));
      expect([path, res.status]).toEqual([path, 400]);
      expect(res.body.error.details.map((issue: any) => issue.path)).toContainEqual(path);
    }
    // A caller learns that a field was not stored, e.g. the image URL a later version may accept.
    expect((await post(user, order(serviceId, { lines: [{ ...line, image_url: 'https://example.test/a.png' }] }))).status).toBe(400);
    expect((await post(user, '{not json')).status).toBe(400);
  });
});

describe('conversion_type "sales_order"', () => {
  async function accepted(user: Awaited<ReturnType<typeof userWith>>): Promise<string> {
    return (await post(user, order(await product()))).body.data.quote.quote_id;
  }
  const convert = (user: Awaited<ReturnType<typeof userWith>>, id: string, type = 'sales_order') =>
    controllerAs(user).convert()(request(`/api/v1/quotes/${id}/convert`, { conversion_type: type }, { id }));

  it('is offered by the preview, converts, and is no longer offered', async () => {
    const user = await userWith(FULL);
    const id = await accepted(user);
    const preview = async () => (await (await controllerAs(user).conversionPreview()(request(`/api/v1/quotes/${id}/convert/preview`, undefined, { id }, 'GET'))).json()).data;
    expect((await preview()).available_actions).toEqual(['invoice', 'sales_order']);

    const res = await convert(user, id);
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toEqual({ sales_order_id: expect.any(String), so_number: expect.any(String) });
    expect(await t('sales_orders').where({ so_id: data.sales_order_id }).first()).toMatchObject({ quote_id: id, status: 'draft' });
    expect(await preview()).toMatchObject({ available_actions: [], existing_sales_order: { so_id: data.sales_order_id } });
  });

  it('needs billing:create as well as billing:update for every conversion type', async () => {
    const id = await accepted(await userWith(FULL));
    const updater = await userWith(['billing:read', 'billing:update']);
    expect((await convert(updater, id)).status).toBe(403);
    expect(await t('sales_orders').where({ quote_id: id })).toEqual([]);
    expect((await convert(updater, id, 'invoice')).status).toBe(403);
    expect((await convert(await userWith(FULL), id, 'invoice')).status).toBe(201);
    // Already invoiced: the product lines cannot move to an order.
    expect((await convert(await userWith(FULL), id)).status).toBe(409);
    expect((await convert(await userWith(FULL), id, 'purchase_order')).status).toBe(400);
  });
});
