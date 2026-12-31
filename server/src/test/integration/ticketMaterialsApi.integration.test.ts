/**
 * S44 - delivered-asset warnings on the REST ticket material add.
 *
 * Real DB, real RBAC, real ticket authorization, real ApiTicketController and TicketService
 * calling the real inventory cores. Only the event bus is stubbed. Fixtures are seeded here.
 *
 * Run against a private database so the shared `test_database` is not recreated:
 *   TEST_DB_NAME=test_ticket_materials_api npx vitest run src/test/integration/ticketMaterialsApi.integration.test.ts
 */
import { randomUUID, createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
let db: Knex;
let ApiTicketController: typeof import('../../lib/api/controllers/ApiTicketController').ApiTicketController;
const columns: Record<string, Record<string, unknown>> = {};
const cleanupTenants = new Set<string>();

const has = (table: string, column: string) => Object.prototype.hasOwnProperty.call(columns[table] ?? {}, column);
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const tenantRows = () => tenantDb(db, '__ticket_materials_api_fixture__')
  .unscoped('tenants', 'ticket materials API integration fixture creates and removes tenants');

type Fixture = {
  tenant: string;
  apiKey: string;
  clientId: string;
  ticketId: string;
  serializedId: string;
  warehouseId: string;
  unitId: string;
  stockedId: string;
  untrackedId: string;
};

async function seed(): Promise<Fixture> {
  const tenant = randomUUID();
  cleanupTenants.add(tenant);
  await tenantRows().insert({
    tenant,
    ...(has('tenants', 'company_name') ? { company_name: 'Project Materials API' } : { client_name: 'Project Materials API' }),
    email: `${tenant}@example.com`,
    ...(has('tenants', 'product_code') ? { product_code: 'psa' } : {}),
    ...(has('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(has('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const makeUser = async (label: string, perms: Array<[string, string]>) => {
    const userId = randomUUID();
    const username = `pm-${label}-${tenant.slice(0, 8)}`;
    await table(tenant, 'users').insert({
      tenant, user_id: userId, username, hashed_password: 'not-used', first_name: 'PM', last_name: label,
      ...(has('users', 'role') ? { role: 'admin' } : {}),
      ...(has('users', 'email') ? { email: `${username}@example.com` } : {}),
      ...(has('users', 'user_type') ? { user_type: 'internal' } : {}),
      ...(has('users', 'is_inactive') ? { is_inactive: false } : {}),
      ...(has('users', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(has('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
    const roleId = randomUUID();
    await table(tenant, 'roles').insert({
      tenant, role_id: roleId, role_name: `PM ${label} ${roleId.slice(0, 6)}`, description: 'project materials',
      ...(has('roles', 'msp') ? { msp: true } : {}),
      ...(has('roles', 'client') ? { client: false } : {}),
      ...(has('roles', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(has('roles', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
    await table(tenant, 'user_roles').insert({
      tenant, user_id: userId, role_id: roleId, ...(has('user_roles', 'created_at') ? { created_at: db.fn.now() } : {}),
    });
    const rows = perms.map(([resource, action]) => ({
      tenant, permission_id: randomUUID(), resource, action,
      ...(has('permissions', 'msp') ? { msp: true } : {}),
      ...(has('permissions', 'client') ? { client: false } : {}),
      ...(has('permissions', 'description') ? { description: `${action} ${resource}` } : {}),
      ...(has('permissions', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(has('permissions', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    }));
    await table(tenant, 'permissions').insert(rows);
    await table(tenant, 'role_permissions').insert(rows.map((p) => ({
      tenant, role_id: roleId, permission_id: p.permission_id,
      ...(has('role_permissions', 'created_at') ? { created_at: db.fn.now() } : {}),
    })));
    const plain = `pm-${label}-${randomUUID()}`;
    await table(tenant, 'api_keys').insert({
      tenant, api_key_id: randomUUID(), user_id: userId, api_key: createHash('sha256').update(plain).digest('hex'),
      description: 'project materials', active: true,
      ...(has('api_keys', 'usage_count') ? { usage_count: 0 } : {}),
      ...(has('api_keys', 'purpose') ? { purpose: 'integration_test' } : {}),
      ...(has('api_keys', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(has('api_keys', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
    return plain;
  };
  const apiKey = await makeUser('full', [['ticket', 'read'], ['ticket', 'update']]);

  const clientId = randomUUID();
  await table(tenant, 'clients').insert({ tenant, client_id: clientId, client_name: 'Material Client' });
  const ticketId = randomUUID();
  await table(tenant, 'tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: `T-${ticketId.slice(0, 8)}`, client_id: clientId, title: 'Equipment',
  });

  const serviceTypeId = randomUUID();
  await table(tenant, 'service_types').insert({
    tenant, id: serviceTypeId, name: `PM ${serviceTypeId.slice(0, 8)}`, order_number: 1,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  const product = (service_id: string, name: string) => ({
    tenant, service_id, service_name: name, description: name, custom_service_type_id: serviceTypeId,
    billing_method: 'usage', default_rate: 500, unit_of_measure: 'each', category_id: null, tax_rate_id: null,
    item_kind: 'product', is_active: true, sku: `SKU-${service_id.slice(0, 8)}`, cost: 200, cost_currency: 'USD',
  });
  const stockedId = randomUUID();
  const serializedId = randomUUID();
  const untrackedId = randomUUID();
  await table(tenant, 'service_catalog').insert([
    product(stockedId, 'Patch Cable'), product(serializedId, 'Serialized Router'), product(untrackedId, 'Consumable'),
  ]);
  const warehouseId = randomUUID();
  await table(tenant, 'stock_locations').insert({
    tenant, location_id: warehouseId, name: 'Main Warehouse', location_type: 'warehouse', is_default: true, is_active: true,
  });
  const settings = (service_id: string, is_serialized: boolean) => ({
    tenant, service_id, track_stock: true, is_serialized, is_kit: false, creates_asset_on_delivery: false,
    average_cost: 200, cost_currency: 'USD', default_location_id: warehouseId,
  });
  await table(tenant, 'product_inventory_settings').insert([settings(stockedId, false), settings(serializedId, true)]);
  await table(tenant, 'stock_levels').insert([
    { tenant, service_id: stockedId, location_id: warehouseId, quantity_on_hand: 5, reserved_quantity: 0, held_quantity: 0 },
    { tenant, service_id: serializedId, location_id: warehouseId, quantity_on_hand: 1, reserved_quantity: 0, held_quantity: 0 },
  ]);
  const unitId = randomUUID();
  await table(tenant, 'stock_units').insert({
    tenant, unit_id: unitId, service_id: serializedId, serial_number: `SN-${unitId.slice(0, 8)}`, status: 'in_stock',
    location_id: warehouseId, received_at: db.fn.now(),
  });

  return { tenant, apiKey, clientId, ticketId, serializedId, warehouseId, unitId, stockedId, untrackedId };
}

const call = (f: Fixture, key: string, method: string, path: string, body?: unknown) => new NextRequest(`http://localhost${path}`, {
  method,
  headers: { 'x-api-key': key, 'x-tenant-id': f.tenant, ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const add = (f: Fixture, body: Record<string, unknown>) =>
  new ApiTicketController().addMaterial()(call(f, f.apiKey, 'POST', `/api/v1/tickets/${f.ticketId}/materials`, body));
const body = (serviceId: string, extra: Record<string, unknown> = {}) =>
  ({ service_id: serviceId, quantity: 1, rate: 750, currency_code: 'USD', ...extra });
const assetCount = async (f: Fixture) => Number((await table(f.tenant, 'assets').count('* as c').first() as any).c);

// stock_movements is an append-only ledger app_user cannot delete; best-effort cleanup, residue is inert.
async function cleanup(tenant: string) {
  for (const name of ['ticket_materials', 'checkouts', 'assets', 'asset_statuses', 'asset_associations', 'asset_history',
    'asset_tag_claims', 'asset_number_reservations', 'next_number', 'tickets', 'clients', 'stock_movements', 'stock_units',
    'stock_levels', 'product_inventory_settings', 'stock_locations', 'service_catalog', 'service_types', 'api_keys',
    'role_permissions', 'user_roles', 'permissions', 'roles', 'users']) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await tenantRows().where({ tenant }).del().catch(() => undefined);
}

describe('ticket materials REST API: delivered-asset warnings (integration)', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    wireLocalTestDbEnv();
    process.env.DB_NAME_SERVER = process.env.TEST_DB_NAME || 'test_database';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'roles', 'user_roles', 'permissions', 'role_permissions', 'api_keys', 'statuses']) {
      columns[name] = await tenantDb(db, '__ticket_materials_api_schema__')
        .unscoped(name, 'ticket materials API integration reads schema metadata').columnInfo();
    }
    ({ ApiTicketController } = await import('../../lib/api/controllers/ApiTicketController'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanup(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  const seedAssetCreatingUnit = async (f: Fixture, serial: string) => {
    const serviceId = randomUUID();
    const typeRow = await table(f.tenant, 'service_types').first('id');
    await table(f.tenant, 'service_catalog').insert({
      tenant: f.tenant, service_id: serviceId, service_name: 'Asset Router', description: 'Asset Router',
      custom_service_type_id: typeRow.id, billing_method: 'usage', default_rate: 500, unit_of_measure: 'each',
      category_id: null, tax_rate_id: null, item_kind: 'product', is_active: true, sku: `SKU-${serviceId.slice(0, 8)}`,
      cost: 200, cost_currency: 'USD',
    });
    await table(f.tenant, 'product_inventory_settings').insert({
      tenant: f.tenant, service_id: serviceId, track_stock: true, is_serialized: true, is_kit: false,
      creates_asset_on_delivery: true, default_asset_type: 'unknown', average_cost: 200, cost_currency: 'USD',
      default_location_id: f.warehouseId,
    });
    await table(f.tenant, 'stock_levels').insert({
      tenant: f.tenant, service_id: serviceId, location_id: f.warehouseId, quantity_on_hand: 1, reserved_quantity: 0, held_quantity: 0,
    });
    const unitId = randomUUID();
    await table(f.tenant, 'stock_units').insert({
      tenant: f.tenant, unit_id: unitId, service_id: serviceId, serial_number: serial, status: 'in_stock',
      location_id: f.warehouseId, received_at: db.fn.now(),
    });
    return { serviceId, unitId };
  };
  const insertAsset = async (f: Fixture, clientId: string, serial: string, name: string) => {
    await table(f.tenant, 'assets').insert({
      tenant: f.tenant, asset_id: randomUUID(), asset_tag: `TAG-${randomUUID().slice(0, 8)}`, name, status: 'active',
      asset_type: 'unknown', client_id: clientId, serial_number: serial,
    });
  };

  it.each([
    ['serial belongs to another client asset', 'belongs to a different client', true],
    ['ambiguous serial', 'Several existing assets match serial', false],
  ])('S44: %s - 201 with the DeliveredAssetWarning in data.warnings and no asset or checkout created', async (_n, expected, crossClient) => {
    const f = await seed();
    const serial = `SN-API-${randomUUID().slice(0, 6).toUpperCase()}`;
    const otherClient = randomUUID();
    await table(f.tenant, 'clients').insert({ tenant: f.tenant, client_id: otherClient, client_name: 'Other client' });
    if (crossClient) {
      await insertAsset(f, otherClient, serial, 'Foreign');
    } else {
      await insertAsset(f, f.clientId, serial, 'Twin A');
      await insertAsset(f, f.clientId, serial.toLowerCase(), 'Twin B');
    }
    const { serviceId, unitId } = await seedAssetCreatingUnit(f, serial);
    const before = await assetCount(f);

    const res = await add(f, body(serviceId, { unit_id: unitId }));
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data).toMatchObject({ ticket_id: f.ticketId, service_id: serviceId });
    expect(data.warnings).toHaveLength(1);
    expect(data.warnings[0]).toContain(expected);
    expect(await assetCount(f)).toBe(before);
    expect((await table(f.tenant, 'stock_units').where({ unit_id: unitId }).first() as any).asset_id).toBeNull();
    expect(await table(f.tenant, 'checkouts').where({ item_kind: 'asset' })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('S44: a clean serialized delivery returns no warnings key', async () => {
    const f = await seed();
    const res = await add(f, body(f.serializedId, { unit_id: f.unitId }));
    expect(res.status).toBe(201);
    expect((await res.json()).data).not.toHaveProperty('warnings');
  }, HOOK_TIMEOUT);
});
