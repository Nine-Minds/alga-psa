/**
 * Plan 2026-11-09-asset-checkout-parity — S44 (F097, F098 / T045).
 *
 * Real-Postgres coverage: receiving, delivery and project staging look up an existing asset (serial, then
 * asset tag) before creating one; deployment to an end user goes through the checkout engine with
 * source 'delivery' / 'staging'; receiving into MSP custody never touches an open checkout.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishStoredWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishBuiltWorkflowPayload: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogEventByName: vi.fn().mockResolvedValue(undefined),
  publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const ctx = vi.hoisted(() => ({ tenant: '', userId: '' }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: vi.fn().mockResolvedValue(true),
    withAuth: (action: any) => async (...args: unknown[]) => action(
      { user_id: ctx.userId, user_type: 'internal' },
      { tenant: ctx.tenant },
      ...args,
    ),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: ctx.tenant }),
    withTransaction: async (knex: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(knex as Knex, callback),
  };
});

let db: Knex;
let receiveEquipmentInTransaction: typeof import('@alga-psa/assets/lib/custody/service').receiveEquipmentInTransaction;
let hasPermissionMock: any;
let receiveEquipmentForTicket: typeof import('@alga-psa/assets/lib/custody/receiveEquipment').receiveEquipmentForTicket;
let createAssetInTransaction: typeof import('@alga-psa/assets/actions/assetActions').createAssetInTransaction;
let createAndLinkDeliveredAsset: typeof import('@alga-psa/inventory/lib/assetLink').createAndLinkDeliveredAsset;
let DeliveredAssetWarning: typeof import('@alga-psa/inventory/lib/assetLink').DeliveredAssetWarning;
let unwindDeliveredAsset: typeof import('@alga-psa/inventory/lib/assetLink').unwindDeliveredAsset;
let checkOut: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkOut;

const cleanupTenants = new Set<string>();
const hasColumn = (name: string, column: string) => Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__s44_fixture__').unscoped(name, 'S44 identity reuse integration fixture');

type Fixture = {
  tenantId: string;
  userId: string;
  clientA: string;
  clientB: string;
  contactA1: string;
  contactA2: string;
  ticketA: string;
  ticketNoContact: string;
  projectA: string;
  stockLocationId: string;
  serviceId: string;
};

async function seedTenant(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  ctx.tenant = tenantId;
  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name') ? { company_name: 'S44 PSA' } : { client_name: 'S44 PSA' }),
    email: `s44-${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });
  const userId = randomUUID();
  ctx.userId = userId;
  await table(tenantId, 'users').insert({
    tenant: tenantId, user_id: userId, username: `s44-${tenantId.slice(0, 8)}`, hashed_password: 'x',
    first_name: 'Alex', last_name: 'Operator',
    ...(hasColumn('users', 'email') ? { email: `s44-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });
  const mspClientId = randomUUID();
  const clientA = randomUUID();
  const clientB = randomUUID();
  for (const [id, name] of [[mspClientId, 'Internal MSP'], [clientA, 'Acme'], [clientB, 'Beacon']] as const) {
    await table(tenantId, 'clients').insert({ tenant: tenantId, client_id: id, client_name: name });
  }
  await table(tenantId, 'tenant_companies').insert({ tenant: tenantId, client_id: mspClientId, is_default: true });
  await table(tenantId, 'asset_statuses').insert(
    [
      ['active', 'Active', 'deployable', 0],
      ['held_by_msp', 'Held by MSP', 'pending', 1],
      ['retired', 'Retired', 'archived', 4],
    ].map(([slug, label, kind, display_order]) => ({
      tenant: tenantId, slug, label, kind, display_order, is_builtin: true, is_active: true,
    })),
  );
  const makeContact = async (clientId: string, name: string) => {
    const id = randomUUID();
    await table(tenantId, 'contacts').insert({
      tenant: tenantId, contact_name_id: id, client_id: clientId, full_name: name,
      email: `${id.slice(0, 8)}@acme.example`, contact_kind: 'person',
    });
    return id;
  };
  const contactA1 = await makeContact(clientA, 'Jane Doe');
  const contactA2 = await makeContact(clientA, 'Sam Patel');

  const makeTicket = async (contact: string | null) => {
    const id = randomUUID();
    await table(tenantId, 'tickets').insert({
      tenant: tenantId, ticket_id: id, ticket_number: `T-${id.slice(0, 8)}`, client_id: clientA,
      title: 'Equipment', contact_name_id: contact,
    });
    return id;
  };
  const ticketA = await makeTicket(contactA1);
  const ticketNoContact = await makeTicket(null);
  const projectA = randomUUID();
  const projectStatusId = randomUUID();
  await table(tenantId, 'statuses').insert({
    tenant: tenantId, status_id: projectStatusId, name: 'Active', status_type: 'project', order_number: 1, is_closed: false,
  } as any);
  await table(tenantId, 'projects').insert({
    tenant: tenantId, project_id: projectA, status: projectStatusId, project_number: 'P-S44', client_id: clientA, project_name: 'Rollout',
    contact_name_id: contactA1,
    ...(hasColumn('projects', 'wbs_code') ? { wbs_code: '1' } : {}),
  } as any);

  const stockLocationId = randomUUID();
  await table(tenantId, 'stock_locations').insert({
    tenant: tenantId, location_id: stockLocationId, name: 'Shop', is_active: true,
    ...(hasColumn('stock_locations', 'is_default') ? { is_default: true } : {}),
  } as any);

  const typeId = randomUUID();
  await table(tenantId, 'service_types').insert({ tenant: tenantId, id: typeId, name: 'Hardware', order_number: 1 } as any);
  const serviceId = randomUUID();
  await table(tenantId, 'service_catalog').insert({
    tenant: tenantId, service_id: serviceId, service_name: 'Laptop', billing_method: 'per_unit',
    custom_service_type_id: typeId, item_kind: 'product', default_rate: 1000, is_active: true,
  } as any);
  await table(tenantId, 'product_inventory_settings').insert({
    tenant: tenantId, service_id: serviceId, track_stock: true, is_serialized: true,
    creates_asset_on_delivery: true, default_asset_type: 'unknown', cost_currency: 'USD',
  } as any);

  return { tenantId, userId, clientA, clientB, contactA1, contactA2, ticketA, ticketNoContact, projectA, stockLocationId, serviceId };
}

async function cleanupTenant(tenant: string): Promise<void> {
  const tables = [
    'checkouts', 'asset_custody_events', 'asset_custody', 'asset_associations', 'asset_history', 'asset_assignments',
    'stock_movements', 'stock_units', 'product_inventory_settings', 'service_catalog', 'service_types',
    'assets', 'asset_tag_claims', 'asset_number_reservations', 'asset_statuses', 'tickets', 'projects', 'statuses',
    'stock_locations', 'contacts', 'tenant_companies', 'clients', 'next_number', 'users',
  ];
  for (const name of tables) await table(tenant, name).del().catch(() => undefined);
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

const makeAsset = async (fx: Fixture, overrides: Record<string, unknown> = {}) =>
  createAssetInTransaction(db as any, fx.tenantId, fx.userId, {
    asset_type: 'unknown', client_id: fx.clientA, asset_tag: `S44-${randomUUID().slice(0, 8)}`,
    name: 'Existing Device', status: 'active', ...overrides,
  } as any, { requireCustomAttributes: false });

const assetCount = async (fx: Fixture) =>
  Number((await table(fx.tenantId, 'assets').count('* as c').first() as any).c);

const receiveInput = (fx: Fixture, newAsset: Record<string, unknown>) => ({
  ticket_id: fx.ticketA,
  new_asset: { name: 'Received Laptop', asset_type: 'unknown', ...newAsset },
  purpose: 'repair',
  location_id: fx.stockLocationId,
  bin: null,
  next_action_party: 'msp',
  accessories: [],
  document_ids: [],
}) as any;

const receive = (fx: Fixture, newAsset: Record<string, unknown>) =>
  db.transaction((trx) => receiveEquipmentForTicket(trx, fx.tenantId, fx.userId, receiveInput(fx, newAsset), async () => undefined));

async function makeUnit(fx: Fixture, serial: string) {
  const unitId = randomUUID();
  await table(fx.tenantId, 'stock_units').insert({
    tenant: fx.tenantId, unit_id: unitId, service_id: fx.serviceId, serial_number: serial, status: 'delivered',
    cost_currency: 'USD', unit_cost: 100,
  } as any);
  return (await table(fx.tenantId, 'stock_units').where({ unit_id: unitId }).first()) as any;
}

const pending = (fx: Fixture, unit: any, extra: Record<string, unknown> = {}) => ({
  unit, serviceId: fx.serviceId, serviceName: 'Laptop', clientId: fx.clientA,
  parentType: 'ticket' as const, parentId: fx.ticketA, createdBy: fx.userId, checkoutSource: 'delivery' as const,
  ...extra,
});

const openCheckouts = (fx: Fixture, assetId: string) =>
  table(fx.tenantId, 'checkouts').where({ item_kind: 'asset', item_id: assetId }).whereNull('checked_in_at');

describe('T045 — receiving, delivery and staging reuse the asset that already exists', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'projects', 'stock_locations']) {
      columns[name] = await tenantDb(db, '__s44_schema__').unscoped(name, 'schema introspection').columnInfo();
    }
    ({ createAssetInTransaction } = await import('@alga-psa/assets/actions/assetActions'));
    ({ receiveEquipmentForTicket } = await import('@alga-psa/assets/lib/custody/receiveEquipment'));
    ({ receiveEquipmentInTransaction } = await import('@alga-psa/assets/lib/custody/service'));
    hasPermissionMock = (await import('@alga-psa/auth')).hasPermission;
    ({ createAndLinkDeliveredAsset, DeliveredAssetWarning, unwindDeliveredAsset } = await import('@alga-psa/inventory/lib/assetLink'));
    ({ checkOut } = await import('@alga-psa/shared/models/assetCheckoutModel'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('receiving reuses an asset matched by serial and opens custody against it', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-RECV-1' });
    const before = await assetCount(fx);
    const result = await receive(fx, { serial_number: ' sn-recv-1 ' });
    expect(result.createdAsset).toBe(false);
    expect(result.reusedExistingAsset).toBe(true);
    expect(result.asset.asset_id).toBe(existing.asset_id);
    expect(await assetCount(fx)).toBe(before);
    const custody: any = await table(fx.tenantId, 'asset_custody').where({ asset_id: existing.asset_id }).first();
    expect(custody).toMatchObject({ asset_id: existing.asset_id, ticket_id: fx.ticketA });
  }, HOOK_TIMEOUT);

  it('receiving reuses an asset matched by asset tag only', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { asset_tag: 'TAG-ONLY-44' });
    const before = await assetCount(fx);
    const result = await receive(fx, { asset_tag: 'tag-only-44' });
    expect(result.reusedExistingAsset).toBe(true);
    expect(result.asset.asset_id).toBe(existing.asset_id);
    expect(await assetCount(fx)).toBe(before);
  }, HOOK_TIMEOUT);

  it('receiving creates a new asset when nothing matches', async () => {
    const fx = await seedTenant();
    await makeAsset(fx, { serial_number: 'SN-OTHER' });
    const before = await assetCount(fx);
    const result = await receive(fx, { serial_number: 'SN-BRAND-NEW' });
    expect(result.createdAsset).toBe(true);
    expect(result.reusedExistingAsset).toBe(false);
    expect(await assetCount(fx)).toBe(before + 1);
  }, HOOK_TIMEOUT);

  it('receiving refuses a conflict, naming candidates, and a match belonging to another client', async () => {
    const fx = await seedTenant();
    const a: any = await makeAsset(fx, { serial_number: 'SN-DUP', name: 'Dup One' });
    const b: any = await makeAsset(fx, { serial_number: 'sn-dup', name: 'Dup Two' });
    const before = await assetCount(fx);
    await expect(receive(fx, { serial_number: 'SN-DUP' })).rejects.toMatchObject({
      name: 'CustodyError',
      code: 'asset_identity_conflict',
      message: expect.stringContaining(a.asset_id),
    });
    await expect(receive(fx, { serial_number: 'SN-DUP' })).rejects.toMatchObject({ message: expect.stringContaining(b.asset_id) });
    expect(await assetCount(fx)).toBe(before);

    await makeAsset(fx, { serial_number: 'SN-OTHER-CLIENT', client_id: fx.clientB });
    await expect(receive(fx, { serial_number: 'SN-OTHER-CLIENT' })).rejects.toMatchObject({ code: 'client_mismatch' });
  }, HOOK_TIMEOUT);

  // --- Captain's decision 2026-12-12: MSP-owned assets are accepted whatever their client; a client-owned asset on
  // another client needs the explicit, permission-gated transfer. ---
  const setOwnership = (fx: Fixture, assetId: string, ownership: string, clientId: string | null) =>
    table(fx.tenantId, 'assets').where({ asset_id: assetId }).update({ ownership, client_id: clientId });
  const receiveWith = (fx: Fixture, newAsset: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    db.transaction((trx) => receiveEquipmentForTicket(trx, fx.tenantId, fx.userId, { ...receiveInput(fx, newAsset), ...extra }, async () => undefined));
  const receiveExistingWith = (fx: Fixture, assetId: string, extra: Record<string, unknown> = {}, authorize: (id: string) => Promise<void> = async () => undefined) =>
    db.transaction((trx) => receiveEquipmentForTicket(trx, fx.tenantId, fx.userId, {
      ...receiveInput(fx, {}), new_asset: undefined, asset_id: assetId, ...extra,
    }, authorize));
  const historyFor = (fx: Fixture, assetId: string) => table(fx.tenantId, 'asset_history').where({ asset_id: assetId });
  const custodyFor = (fx: Fixture, assetId: string) => table(fx.tenantId, 'asset_custody').where({ asset_id: assetId });
  const clientOf = async (fx: Fixture, assetId: string) => ((await table(fx.tenantId, 'assets').where({ asset_id: assetId }).first()) as any).client_id;

  it('(a) an MSP-owned asset (created with no client, so on the tenant internal client), matched by serial, is reused', async () => {
    const fx = await seedTenant();
    // assets.client_id is NOT NULL: an MSP-owned asset created without a client lands on the tenant's internal client.
    const existing: any = await makeAsset(fx, { serial_number: 'SN-MSP-INTERNAL', ownership: 'msp', client_id: undefined });
    const internalClientId = await clientOf(fx, existing.asset_id);
    expect(internalClientId).not.toBe(fx.clientA);
    const before = await assetCount(fx);
    const result = await receive(fx, { serial_number: 'sn-msp-internal' });
    expect(result.reusedExistingAsset).toBe(true);
    expect(result.createdAsset).toBe(false);
    expect(result.asset.asset_id).toBe(existing.asset_id);
    expect(await assetCount(fx)).toBe(before);
    // The asset stays on its client; the episode takes the ticket's client.
    expect(await clientOf(fx, existing.asset_id)).toBe(internalClientId);
    expect(await custodyFor(fx, existing.asset_id).whereNull('closed_at').first()).toMatchObject({ client_id: fx.clientA, ticket_id: fx.ticketA });
  }, HOOK_TIMEOUT);

  it('(b) an MSP-owned asset on another client, matched by serial, is reused and the asset stays where it is', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-MSP-B', client_id: fx.clientB });
    await setOwnership(fx, existing.asset_id, 'msp', fx.clientB);
    const before = await assetCount(fx);
    const result = await receive(fx, { serial_number: 'SN-MSP-B' });
    expect(result.reusedExistingAsset).toBe(true);
    expect(await assetCount(fx)).toBe(before);
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);
    expect(await custodyFor(fx, existing.asset_id).whereNull('closed_at').first()).toMatchObject({ client_id: fx.clientA });
    expect(await historyFor(fx, existing.asset_id).where({ change_type: 'updated' })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('(b2) an MSP-owned asset on another client can also be received by id', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { client_id: fx.clientB });
    await setOwnership(fx, existing.asset_id, 'msp', fx.clientB);
    const result = await receiveExistingWith(fx, existing.asset_id);
    expect(result.asset.asset_id).toBe(existing.asset_id);
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);
  }, HOOK_TIMEOUT);

  it('(c) a client-owned asset on another client is received with the transfer flag: it moves, history records it, custody opens, no duplicate', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-XFER', client_id: fx.clientB });
    const before = await assetCount(fx);
    // Without the flag the refusal says a transfer is possible and names the asset.
    await expect(receive(fx, { serial_number: 'SN-XFER' })).rejects.toMatchObject({
      code: 'client_mismatch', details: { assetId: existing.asset_id, transferable: true },
    });
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);

    const authorize = vi.fn(async () => undefined);
    const result = await db.transaction((trx) => receiveEquipmentForTicket(
      trx, fx.tenantId, fx.userId, { ...receiveInput(fx, { serial_number: 'SN-XFER' }), transfer_to_ticket_client: true }, authorize));
    expect(result.reusedExistingAsset).toBe(true);
    expect(result.asset).toMatchObject({ asset_id: existing.asset_id, client_id: fx.clientA });
    expect(authorize).toHaveBeenCalledWith(existing.asset_id, { transfer: true });
    expect(await assetCount(fx)).toBe(before);
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientA);
    const transfer: any = await historyFor(fx, existing.asset_id).where({ change_type: 'updated' }).first();
    const changes = typeof transfer.changes === 'string' ? JSON.parse(transfer.changes) : transfer.changes;
    expect(changes).toMatchObject({ client_id: fx.clientA, previous_client_id: fx.clientB, transferred_for_ticket_id: fx.ticketA });
    expect(transfer.changed_by).toBe(fx.userId);
    expect(await custodyFor(fx, existing.asset_id).whereNull('closed_at').first()).toMatchObject({ client_id: fx.clientA, ticket_id: fx.ticketA });
  }, HOOK_TIMEOUT);

  it('(d) the transfer is refused with permission_denied and nothing is written when the actor lacks asset:update', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-NOPERM', client_id: fx.clientB });
    const before = await assetCount(fx);
    const historyBefore = (await historyFor(fx, existing.asset_id)).length;
    const denied = async () => {
      const { CustodyError } = await import('@alga-psa/assets/lib/custody/errors');
      throw new CustodyError('permission_denied', 'Permission denied');
    };
    await expect(db.transaction((trx) => receiveEquipmentForTicket(
      trx, fx.tenantId, fx.userId, { ...receiveInput(fx, { serial_number: 'SN-NOPERM' }), transfer_to_ticket_client: true }, denied)))
      .rejects.toMatchObject({ code: 'permission_denied' });
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);
    expect(await custodyFor(fx, existing.asset_id)).toHaveLength(0);
    expect((await historyFor(fx, existing.asset_id)).length).toBe(historyBefore);
    expect(await assetCount(fx)).toBe(before);
  }, HOOK_TIMEOUT);

  it('(d2) through the service, a user without asset:update gets permission_denied before any write', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-SVC-NOPERM', client_id: fx.clientB });
    const historyBefore = (await historyFor(fx, existing.asset_id)).length;
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string, action: string) => !(resource === 'asset' && action === 'update'));
    try {
      await expect(db.transaction((trx) => receiveEquipmentInTransaction(
        trx, fx.tenantId, { user_id: fx.userId, user_type: 'internal' } as any,
        { ...receiveInput(fx, { serial_number: 'SN-SVC-NOPERM' }), transfer_to_ticket_client: true })))
        .rejects.toMatchObject({ code: 'permission_denied' });
    } finally {
      hasPermissionMock.mockImplementation(async () => true);
    }
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);
    expect(await custodyFor(fx, existing.asset_id)).toHaveLength(0);
    expect((await historyFor(fx, existing.asset_id)).length).toBe(historyBefore);
  }, HOOK_TIMEOUT);

  it('(e) existing asset by id: refused with transferable details, then transferred with the flag; denial leaves it on its client', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { client_id: fx.clientB });
    await expect(receiveExistingWith(fx, existing.asset_id)).rejects.toMatchObject({
      code: 'client_mismatch', details: { assetId: existing.asset_id, transferable: true },
    });
    const denied = async () => {
      const { CustodyError } = await import('@alga-psa/assets/lib/custody/errors');
      throw new CustodyError('permission_denied', 'Permission denied');
    };
    await expect(receiveExistingWith(fx, existing.asset_id, { transfer_to_ticket_client: true }, denied)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);
    expect(await custodyFor(fx, existing.asset_id)).toHaveLength(0);

    const before = await assetCount(fx);
    const result = await receiveExistingWith(fx, existing.asset_id, { transfer_to_ticket_client: true });
    expect(result.asset).toMatchObject({ asset_id: existing.asset_id, client_id: fx.clientA });
    expect(await assetCount(fx)).toBe(before);
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientA);
    expect(await custodyFor(fx, existing.asset_id).whereNull('closed_at').first()).toMatchObject({ client_id: fx.clientA });
  }, HOOK_TIMEOUT);

  it('(f) a failure after the transfer (open episode already exists) rolls the client move back', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { client_id: fx.clientB });
    // An open episode on the asset makes openCustody fail after the move.
    await table(fx.tenantId, 'asset_custody').insert({
      tenant: fx.tenantId, asset_id: existing.asset_id, client_id: fx.clientB, state: 'in_office', purpose: 'repair',
      holder_user_id: fx.userId, location_id: fx.stockLocationId, next_action_party: 'msp', accessories: '[]',
      opened_at: new Date().toISOString(), opened_by: fx.userId,
    } as any);
    await expect(receiveExistingWith(fx, existing.asset_id, { transfer_to_ticket_client: true })).rejects.toMatchObject({ code: 'open_episode_exists' });
    expect(await clientOf(fx, existing.asset_id)).toBe(fx.clientB);
    expect(await historyFor(fx, existing.asset_id).where({ change_type: 'updated' })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('receiving leaves a pre-existing open checkout exactly as it is', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-HELD' });
    await checkOut(db, fx.tenantId, { kind: 'asset', id: existing.asset_id }, { kind: 'contact', id: fx.contactA2 }, { source: 'manual', actorUserId: fx.userId });
    const [before] = await openCheckouts(fx, existing.asset_id);
    const result = await receive(fx, { serial_number: 'SN-HELD' });
    expect(result.reusedExistingAsset).toBe(true);
    const after = await openCheckouts(fx, existing.asset_id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ checkout_id: before.checkout_id, holder_kind: 'contact', holder_id: fx.contactA2, state: before.state });
    expect(await table(fx.tenantId, 'checkouts').where({ item_id: existing.asset_id }).count('* as c').first()).toMatchObject({ c: expect.anything() });
    expect(Number((await table(fx.tenantId, 'checkouts').where({ item_id: existing.asset_id }).count('* as c').first() as any).c)).toBe(1);
  }, HOOK_TIMEOUT);

  it('delivery with a matching serial links the existing asset and checks it out to the ticket contact (source delivery)', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-DELIV', name: 'Keep My Name' });
    const unit = await makeUnit(fx, 'SN-DELIV');
    const before = await assetCount(fx);
    const id = await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit));
    expect(id).toBe(existing.asset_id);
    expect(await assetCount(fx)).toBe(before);
    const asset: any = await table(fx.tenantId, 'assets').where({ asset_id: id }).first();
    expect(asset).toMatchObject({ stock_unit_id: unit.unit_id, service_id: fx.serviceId, name: 'Keep My Name' });
    expect((await table(fx.tenantId, 'stock_units').where({ unit_id: unit.unit_id }).first() as any).asset_id).toBe(id);
    expect(await table(fx.tenantId, 'asset_associations').where({ asset_id: id, entity_id: fx.ticketA, entity_type: 'ticket' })).toHaveLength(1);
    const open = await openCheckouts(fx, id!);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ holder_kind: 'contact', holder_id: fx.contactA1, source: 'delivery' });

    // Re-running with the same holder changes nothing.
    await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit));
    expect(await openCheckouts(fx, id!)).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('delivery leaves an open checkout held by someone else alone', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-OTHERHOLD' });
    await checkOut(db, fx.tenantId, { kind: 'asset', id: existing.asset_id }, { kind: 'contact', id: fx.contactA2 }, { source: 'manual', actorUserId: fx.userId });
    const unit = await makeUnit(fx, 'SN-OTHERHOLD');
    await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit));
    const open = await openCheckouts(fx, existing.asset_id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ holder_id: fx.contactA2, source: 'manual' });
  }, HOOK_TIMEOUT);

  it('a project staging install matches, links and checks out with source staging', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-STAGE' });
    const unit = await makeUnit(fx, 'SN-STAGE');
    const id = await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit, {
      parentType: 'project', parentId: fx.projectA, checkoutSource: 'staging',
    }));
    expect(id).toBe(existing.asset_id);
    const open = await openCheckouts(fx, id!);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ holder_id: fx.contactA1, source: 'staging' });
  }, HOOK_TIMEOUT);

  it('a new asset (no match) is created and checked out; no contact means no checkout', async () => {
    const fx = await seedTenant();
    const unit = await makeUnit(fx, 'SN-FRESH');
    // createAsset is a server action needing a session: exercise the no-match path through the real action.
    const id = await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit));
    expect(id).toBeTruthy();
    expect(await openCheckouts(fx, id!)).toHaveLength(1);

    const existing: any = await makeAsset(fx, { serial_number: 'SN-NOCONTACT' });
    const unit2 = await makeUnit(fx, 'SN-NOCONTACT');
    const id2 = await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit2, { parentId: fx.ticketNoContact }));
    expect(id2).toBe(existing.asset_id);
    expect(await openCheckouts(fx, id2!)).toHaveLength(0);

    const unit3 = await makeUnit(fx, 'SN-NOPARENT');
    const existing3: any = await makeAsset(fx, { serial_number: 'SN-NOPARENT' });
    const id3 = await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit3, { parentType: undefined, parentId: undefined }));
    expect(id3).toBe(existing3.asset_id);
    expect(await openCheckouts(fx, id3!)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('delivery conflict creates nothing and surfaces a warning error', async () => {
    const fx = await seedTenant();
    await makeAsset(fx, { serial_number: 'SN-CONFLICT' });
    await makeAsset(fx, { serial_number: 'sn-conflict' });
    const unit = await makeUnit(fx, 'SN-CONFLICT');
    const before = await assetCount(fx);
    await expect(createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit))).rejects.toBeInstanceOf(DeliveredAssetWarning);
    expect(await assetCount(fx)).toBe(before);
    expect((await table(fx.tenantId, 'stock_units').where({ unit_id: unit.unit_id }).first() as any).asset_id).toBeNull();
  }, HOOK_TIMEOUT);

  // The consume movement is written by the stock transaction BEFORE the post-commit asset link runs.
  const consumeThenDeliver = async (fx: Fixture, unit: any, materialId: string) => {
    await table(fx.tenantId, 'stock_movements').insert({
      tenant: fx.tenantId, movement_type: 'consume', service_id: fx.serviceId, quantity: 1, unit_id: unit.unit_id,
      source_doc_type: 'ticket_material', source_doc_id: materialId, created_at: new Date().toISOString(),
    } as any);
    return createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit, { materialId }));
  };
  const unwind = (fx: Fixture, unit: any, materialId: string) =>
    db.transaction((trx) => unwindDeliveredAsset(trx, fx.tenantId, {
      unitId: unit.unit_id, parentType: 'ticket', parentId: fx.ticketA, materialId,
    }));

  it('undoing a delivery that reused a pre-existing asset does not retire it and checks in the delivery checkout', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-UNDO' });
    const unit = await makeUnit(fx, 'SN-UNDO');
    const materialId = randomUUID();
    await consumeThenDeliver(fx, unit, materialId);
    const [deliveryCheckout] = await openCheckouts(fx, existing.asset_id);
    expect(deliveryCheckout).toMatchObject({ holder_id: fx.contactA1, source: 'delivery' });

    await unwind(fx, unit, materialId);

    const asset: any = await table(fx.tenantId, 'assets').where({ asset_id: existing.asset_id }).first();
    expect(asset.status).toBe('active');
    expect(asset.stock_unit_id).toBe(unit.unit_id);
    expect(await table(fx.tenantId, 'asset_associations').where({ asset_id: existing.asset_id, entity_id: fx.ticketA })).toHaveLength(0);
    expect(await openCheckouts(fx, existing.asset_id)).toHaveLength(0);
    const closed: any = await table(fx.tenantId, 'checkouts').where({ checkout_id: deliveryCheckout.checkout_id }).first();
    expect(closed.checked_in_at).toBeTruthy();
    expect(closed.state).toBe('closed');
    expect(asset.holder_id ?? null).toBeNull();
  }, HOOK_TIMEOUT);

  it('undoing a delivery leaves a checkout held by someone else before the delivery untouched', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-UNDO-OTHER' });
    await checkOut(db, fx.tenantId, { kind: 'asset', id: existing.asset_id }, { kind: 'contact', id: fx.contactA2 }, { source: 'manual', actorUserId: fx.userId });
    const [before] = await openCheckouts(fx, existing.asset_id);
    const unit = await makeUnit(fx, 'SN-UNDO-OTHER');
    const materialId = randomUUID();
    await consumeThenDeliver(fx, unit, materialId);
    await unwind(fx, unit, materialId);
    const open = await openCheckouts(fx, existing.asset_id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ checkout_id: before.checkout_id, holder_id: fx.contactA2, source: 'manual', state: before.state });
  }, HOOK_TIMEOUT);

  it('undoing a delivery that created the asset checks the checkout in before retiring it', async () => {
    const fx = await seedTenant();
    const unit = await makeUnit(fx, 'SN-UNDO-NEW');
    const materialId = randomUUID();
    const id = await consumeThenDeliver(fx, unit, materialId);
    expect(await openCheckouts(fx, id!)).toHaveLength(1);
    await unwind(fx, unit, materialId);
    expect(await openCheckouts(fx, id!)).toHaveLength(0);
    expect((await table(fx.tenantId, 'assets').where({ asset_id: id }).first() as any).status).toBe('retired');
  }, HOOK_TIMEOUT);

  it('undoing a staging install that reused an asset checks in its staging checkout', async () => {
    const fx = await seedTenant();
    const existing: any = await makeAsset(fx, { serial_number: 'SN-UNDO-STAGE' });
    const unit = await makeUnit(fx, 'SN-UNDO-STAGE');
    const materialId = randomUUID();
    await table(fx.tenantId, 'stock_movements').insert({
      tenant: fx.tenantId, movement_type: 'consume', service_id: fx.serviceId, quantity: 1, unit_id: unit.unit_id,
      source_doc_type: 'project_material', source_doc_id: materialId, created_at: new Date().toISOString(),
    } as any);
    await createAndLinkDeliveredAsset(db, fx.tenantId, pending(fx, unit, {
      parentType: 'project', parentId: fx.projectA, checkoutSource: 'staging', materialId,
    }));
    const [stagingCheckout] = await openCheckouts(fx, existing.asset_id);
    expect(stagingCheckout).toMatchObject({ holder_id: fx.contactA1, source: 'staging' });

    await db.transaction((trx) => unwindDeliveredAsset(trx, fx.tenantId, {
      unitId: unit.unit_id, parentType: 'project', parentId: fx.projectA, materialId,
    }));

    expect(await openCheckouts(fx, existing.asset_id)).toHaveLength(0);
    expect((await table(fx.tenantId, 'checkouts').where({ checkout_id: stagingCheckout.checkout_id }).first() as any).checked_in_at).toBeTruthy();
    expect((await table(fx.tenantId, 'assets').where({ asset_id: existing.asset_id }).first() as any).status).toBe('active');
  }, HOOK_TIMEOUT);

  // Ticket/project materials: a refused asset link happens after the delivery committed, so addMaterial cannot
  // throw it. The warning text must come back to the caller (the server action returns it as `warnings`).
  const addTicketMaterialCollectingWarnings = async (fx: Fixture, unit: any) => {
    await table(fx.tenantId, 'stock_units').where({ unit_id: unit.unit_id }).update({ status: 'in_stock', location_id: fx.stockLocationId });
    const { addMaterial } = await import('@alga-psa/inventory/lib/materials');
    const assetWarnings: string[] = [];
    const material: any = await addMaterial(
      db, fx.tenantId,
      { parent_type: 'ticket', parent_id: fx.ticketA, service_id: fx.serviceId, quantity: 1, rate: 1000, currency_code: 'USD', unit_id: unit.unit_id } as any,
      fx.userId,
      { assetWarnings },
    );
    expect(material.ticket_material_id).toBeTruthy();
    return assetWarnings;
  };

  it.each([
    {
      name: 'serial belongs to another client asset',
      setup: async (fx: Fixture, serial: string) => { await makeAsset(fx, { serial_number: serial, client_id: fx.clientB }); },
      expected: 'belongs to a different client',
    },
    {
      name: 'ambiguous serial',
      setup: async (fx: Fixture, serial: string) => {
        await makeAsset(fx, { serial_number: serial, name: 'Twin A' });
        await makeAsset(fx, { serial_number: serial.toLowerCase(), name: 'Twin B' });
      },
      expected: 'Several existing assets match serial',
    },
    {
      name: 'matched asset already linked to another unit',
      setup: async (fx: Fixture, serial: string) => {
        const other = await makeUnit(fx, `${serial}-OLD`);
        const linked: any = await makeAsset(fx, { serial_number: serial });
        await table(fx.tenantId, 'assets').where({ asset_id: linked.asset_id }).update({ stock_unit_id: other.unit_id });
      },
      expected: 'already linked to another',
    },
    {
      name: 'deployment checkout refused by the engine',
      setup: async (fx: Fixture, serial: string) => {
        await makeAsset(fx, { serial_number: serial });
        // The ticket contact is a shared mailbox: the checkout engine refuses it as a holder.
        await table(fx.tenantId, 'contacts').where({ contact_name_id: fx.contactA1 }).update({ contact_kind: 'shared_mailbox' });
      },
      expected: 'checking it out to the end user failed',
    },
  ])('addMaterial returns the warning to the caller when $name', async ({ setup, expected }) => {
    const fx = await seedTenant();
    const serial = `SN-WARN-${randomUUID().slice(0, 6).toUpperCase()}`;
    await setup(fx, serial);
    const unit = await makeUnit(fx, serial);
    const warnings = await addTicketMaterialCollectingWarnings(fx, unit);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(expected);
  }, HOOK_TIMEOUT);
});
