/**
 * Plan 2026-11-09-asset-checkout-parity — S5 (F013, F014, F015 / T009).
 *
 * Real-Postgres integration coverage verifying post-commit event publishing across:
 * - `assignAssetContact` (Identity tile path): emits `ASSET_CHECKED_OUT` + `ASSET_ASSIGNED`
 *   (`newOwnerType: 'contact'`) on assign and `ASSET_CHECKED_IN` + `ASSET_UNASSIGNED`
 *   (`previousOwnerType: 'contact'`) on clear, while preserving `ASSET_UPDATED`.
 * - `bulkUpdateAssets(..., { contact_name_id })` (bulk Assign path): emits
 *   `ASSET_CHECKED_OUT` + `ASSET_ASSIGNED` for each updated asset.
 * - `createAsset` / `updateAsset` / `AssetService.create` / `AssetService.update` with
 *   `contact_name_id`: flushes checkout engine after-commit hooks through `withTransaction`.
 * - Direct `checkOut` / `checkIn` across all 5 holder kinds and `transfer`, plus verifying
 *   that a rolled-back outer `withTransaction` emits zero events.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  CorePayloadSchemas,
  buildWorkflowPayload,
  WORKFLOW_EVENT_CATALOG,
  workflowEventPayloadSchemas,
  type WorkflowCatalogEventType,
} from '@alga-psa/event-schemas';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const publishedWorkflowEvents = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: publishedWorkflowEvents,
  publishNonCatalogWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishStoredWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishBuiltWorkflowPayload: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogEventByName: vi.fn().mockResolvedValue(undefined),
  publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const actionAuth = vi.hoisted(() => ({ tenant: '', userId: '' }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: vi.fn().mockResolvedValue(true),
    withAuth: (action: any) => async (...args: unknown[]) => action(
      { user_id: actionAuth.userId, user_type: 'internal' },
      { tenant: actionAuth.tenant },
      ...args,
    ),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: actionAuth.tenant }),
    withTransaction: async (knex: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(knex as Knex, callback),
  };
});

let db: Knex;
let createAsset: typeof import('@alga-psa/assets/actions/assetActions').createAsset;
let bulkUpdateAssets: typeof import('@alga-psa/assets/actions/assetActions').bulkUpdateAssets;
let assignAssetContact: typeof import('@alga-psa/assets/actions/assetAssignmentActions').assignAssetContact;
let assetActionErrorFrom: typeof import('@alga-psa/assets/actions/assetActionErrors').assetActionErrorFrom;
let checkOut: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkOut;
let checkIn: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkIn;
let AssetService: typeof import('../../lib/api/services/AssetService').AssetService;

const cleanupTenants = new Set<string>();

function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__s5_checkout_events_fixture__').unscoped(name, 'S5 checkout events integration fixture');
}

type Fixture = {
  tenantId: string;
  userId: string;
  holderUserId: string;
  mspClientId: string;
  clientA: string;
  contactA1: string;
  contactA2: string;
  locationA: string;
};

async function seedTenant(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name') ? { company_name: 'S5 Events PSA' } : { client_name: 'S5 Events PSA' }),
    email: `s5-${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const userId = randomUUID();
  const holderUserId = randomUUID();
  for (const [id, first, last, suffix] of [
    [userId, 'Morgan', 'Tech', 'actor'],
    [holderUserId, 'Alex', 'Holder', 'holder'],
  ] as const) {
    await table(tenantId, 'users').insert({
      tenant: tenantId,
      user_id: id,
      username: `s5-${suffix}-${tenantId.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: first,
      last_name: last,
      ...(hasColumn('users', 'email') ? { email: `s5-${suffix}-${tenantId.slice(0, 8)}@example.com` } : {}),
      ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
      ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
      ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  const mspClientId = randomUUID();
  const clientA = randomUUID();
  for (const [id, name] of [
    [mspClientId, 'Internal MSP Co'],
    [clientA, 'Acme Corp'],
  ] as const) {
    await table(tenantId, 'clients').insert({
      tenant: tenantId,
      client_id: id,
      client_name: name,
      ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  await table(tenantId, 'tenant_companies').insert({
    tenant: tenantId,
    client_id: mspClientId,
    is_default: true,
  });

  const locationA = randomUUID();
  await table(tenantId, 'client_locations').insert({
    tenant: tenantId,
    location_id: locationA,
    client_id: clientA,
    location_name: 'Board Room',
    address_line1: '100 Main St',
    city: 'Austin',
    country_code: 'US',
    country_name: 'United States',
    is_active: true,
  });

  const makeContact = async (fullName: string, email: string) => {
    const id = randomUUID();
    await table(tenantId, 'contacts').insert({
      tenant: tenantId,
      contact_name_id: id,
      client_id: clientA,
      full_name: fullName,
      email,
      contact_kind: 'person',
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
    return id;
  };

  const contactA1 = await makeContact('Jane Doe', 'jane@acme.example');
  const contactA2 = await makeContact('Sam Patel', 'sam@acme.example');

  await table(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
    { tenant: tenantId, slug: 'in_stock', label: 'In stock', kind: 'deployable', display_order: 1, is_builtin: true, is_active: true },
    { tenant: tenantId, slug: 'maintenance', label: 'In maintenance', kind: 'pending', display_order: 2, is_builtin: true, is_active: true },
  ]);

  actionAuth.tenant = tenantId;
  actionAuth.userId = userId;
  return { tenantId, userId, holderUserId, mspClientId, clientA, contactA1, contactA2, locationA };
}

async function cleanupTenant(tenant: string): Promise<void> {
  const tables = [
    'checkouts',
    'asset_assignments',
    'asset_history',
    'workstation_assets',
    'server_assets',
    'assets',
    'asset_tag_claims',
    'asset_number_reservations',
    'asset_statuses',
    'contacts',
    'client_locations',
    'tenant_companies',
    'clients',
    'next_number',
    'users',
  ];
  for (const name of tables) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

const baseAsset = (clientId: string, overrides: Record<string, unknown> = {}) => ({
  asset_type: 'unknown',
  client_id: clientId,
  asset_tag: `S5-${randomUUID().slice(0, 8)}`,
  name: 'Checkout Event Device',
  status: 'active',
  location_id: null,
  ...overrides,
});

function publishedCalls() {
  return publishedWorkflowEvents.mock.calls.map(([arg]) => arg as {
    eventType: WorkflowCatalogEventType;
    payload: Record<string, unknown>;
    ctx: { tenantId: string; occurredAt: string | Date; actor?: Record<string, unknown> };
    idempotencyKey?: string;
  });
}

function assertAllPublishedEventsSchemaValid() {
  for (const call of publishedCalls()) {
    const built = buildWorkflowPayload(call.payload, call.ctx as any);
    const busSchema = CorePayloadSchemas[call.eventType];
    expect(busSchema.safeParse(built).success, `${call.eventType} failed CorePayloadSchemas`).toBe(true);
    const schemaRef = WORKFLOW_EVENT_CATALOG[call.eventType].schemaRef;
    const wfSchema = workflowEventPayloadSchemas[schemaRef];
    expect(wfSchema.safeParse(built).success, `${call.eventType} failed ${schemaRef}`).toBe(true);
  }
}

describe('T009 / F013 / F014 — asset checkout and assignment paths emit workflow events after commit', () => {
  let fx: Fixture;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients', 'contacts']) {
      columns[name] = await tenantDb(db, '__s5_schema__').unscoped(name, 'schema introspection').columnInfo();
    }
    ({ createAsset, bulkUpdateAssets } = await import('@alga-psa/assets/actions/assetActions'));
    ({ assignAssetContact } = await import('@alga-psa/assets/actions/assetAssignmentActions'));
    ({ assetActionErrorFrom } = await import('@alga-psa/assets/actions/assetActionErrors'));
    ({ checkOut, checkIn } = await import('@alga-psa/shared/models/assetCheckoutModel'));
    ({ AssetService } = await import('../../lib/api/services/AssetService'));
    fx = await seedTenant();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    publishedWorkflowEvents.mockClear();
  });

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('assignAssetContact (Identity tile) emits ASSET_CHECKED_OUT + ASSET_ASSIGNED on assign and ASSET_CHECKED_IN + ASSET_UNASSIGNED on clear, alongside ASSET_UPDATED', async () => {
    const asset: any = await createAsset(baseAsset(fx.clientA) as any);
    expect(assetActionErrorFrom(asset)).toBeNull();
    publishedWorkflowEvents.mockClear();

    const assigned = await assignAssetContact(asset.asset_id, fx.contactA1, { source: 'manual', note: 'Tile assign' });
    expect(assetActionErrorFrom(assigned)).toBeNull();

    const assignCalls = publishedCalls();
    expect(assignCalls.map((c) => c.eventType)).toEqual([
      'ASSET_CHECKED_OUT',
      'ASSET_ASSIGNED',
      'ASSET_UPDATED',
    ]);
    expect(assignCalls[0].payload).toMatchObject({
      itemKind: 'asset',
      itemId: asset.asset_id,
      assetId: asset.asset_id,
      clientId: fx.clientA,
      holderKind: 'contact',
      holderId: fx.contactA1,
      holderName: 'Jane Doe',
      source: 'manual',
      acceptanceState: 'not_required',
      note: 'Tile assign',
    });
    expect(assignCalls[1].payload).toMatchObject({
      assetId: asset.asset_id,
      newOwnerType: 'contact',
      newOwnerId: fx.contactA1,
    });
    assertAllPublishedEventsSchemaValid();

    publishedWorkflowEvents.mockClear();

    const cleared = await assignAssetContact(asset.asset_id, null, { note: 'Returned at desk' });
    expect(assetActionErrorFrom(cleared)).toBeNull();

    const clearCalls = publishedCalls();
    expect(clearCalls.map((c) => c.eventType)).toEqual([
      'ASSET_CHECKED_IN',
      'ASSET_UNASSIGNED',
      'ASSET_UPDATED',
    ]);
    expect(clearCalls[0].payload).toMatchObject({
      itemKind: 'asset',
      itemId: asset.asset_id,
      assetId: asset.asset_id,
      clientId: fx.clientA,
      holderKind: 'contact',
      holderId: fx.contactA1,
      holderName: 'Jane Doe',
      source: 'manual',
      acceptanceState: 'not_required',
      note: 'Returned at desk',
      status: 'active',
      previousStatus: 'active',
    });
    expect(clearCalls[1].payload).toMatchObject({
      assetId: asset.asset_id,
      previousOwnerType: 'contact',
      previousOwnerId: fx.contactA1,
      reason: 'Returned at desk',
    });
    assertAllPublishedEventsSchemaValid();
  });

  it('bulkUpdateAssets({ contact_name_id }) emits ASSET_CHECKED_OUT and ASSET_ASSIGNED for each updated asset', async () => {
    const a1: any = await createAsset(baseAsset(fx.clientA) as any);
    const a2: any = await createAsset(baseAsset(fx.clientA) as any);
    expect(assetActionErrorFrom(a1)).toBeNull();
    expect(assetActionErrorFrom(a2)).toBeNull();
    publishedWorkflowEvents.mockClear();

    const bulkRes: any = await bulkUpdateAssets([a1.asset_id, a2.asset_id], {
      contact_name_id: fx.contactA2,
    });
    expect(assetActionErrorFrom(bulkRes)).toBeNull();
    expect(bulkRes.succeeded).toBe(2);

    const calls = publishedCalls();
    const checkedOutIds = calls
      .filter((c) => c.eventType === 'ASSET_CHECKED_OUT')
      .map((c) => c.payload.assetId)
      .sort();
    const assignedCalls = calls.filter((c) => c.eventType === 'ASSET_ASSIGNED');

    expect(checkedOutIds).toEqual([a1.asset_id, a2.asset_id].sort());
    expect(assignedCalls).toHaveLength(2);
    for (const call of assignedCalls) {
      expect(call.payload).toMatchObject({
        newOwnerType: 'contact',
        newOwnerId: fx.contactA2,
      });
    }
    assertAllPublishedEventsSchemaValid();
  });

  it('AssetService.create and AssetService.update emit checkout and assignment events via withTransaction', async () => {
    const service = new AssetService();
    const ctx = { tenant: fx.tenantId, userId: fx.userId, db } as any;

    const created = await service.create(
      {
        asset_type: 'unknown',
        client_id: fx.clientA,
        asset_tag: `API-${randomUUID().slice(0, 8)}`,
        name: 'API Assigned Device',
        status: 'active',
        contact_name_id: fx.contactA1,
      } as any,
      ctx,
    );

    const createCalls = publishedCalls();
    expect(createCalls.map((c) => c.eventType)).toEqual([
      'ASSET_CHECKED_OUT',
      'ASSET_ASSIGNED',
      'ASSET_CREATED',
    ]);
    expect(createCalls[0].payload).toMatchObject({
      assetId: created.asset_id,
      holderKind: 'contact',
      holderId: fx.contactA1,
      source: 'api',
    });
    assertAllPublishedEventsSchemaValid();

    publishedWorkflowEvents.mockClear();

    await service.update(created.asset_id, { contact_name_id: null } as any, ctx);
    const updateCalls = publishedCalls();
    expect(updateCalls.map((c) => c.eventType)).toEqual([
      'ASSET_CHECKED_IN',
      'ASSET_UNASSIGNED',
    ]);
    expect(updateCalls[1].payload).toMatchObject({
      assetId: created.asset_id,
      previousOwnerType: 'contact',
      previousOwnerId: fx.contactA1,
    });
    assertAllPublishedEventsSchemaValid();
  });

  it('direct checkOut / transfer / checkIn emit post-commit events across holder kinds and emit nothing on Postgres rollback', async () => {
    const laptop: any = await createAsset(baseAsset(fx.clientA, { name: 'Field Laptop' }) as any);
    const dock: any = await createAsset(baseAsset(fx.clientA, { name: 'USB-C Dock' }) as any);
    expect(assetActionErrorFrom(laptop)).toBeNull();
    expect(assetActionErrorFrom(dock)).toBeNull();
    publishedWorkflowEvents.mockClear();

    // Check out to user holder (distinct from actor to satisfy F090 separation of duties on subsequent transfer)
    const userOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptop.asset_id },
      { kind: 'user', id: fx.holderUserId },
      { actorUserId: fx.userId, source: 'manual', expectedCheckinAt: '2026-12-31T12:00:00.000Z' },
    );
    expect(publishedCalls().map((c) => c.eventType)).toEqual(['ASSET_CHECKED_OUT', 'ASSET_ASSIGNED']);
    expect(publishedCalls()[1].payload).toMatchObject({
      assetId: laptop.asset_id,
      newOwnerType: 'user',
      newOwnerId: fx.holderUserId,
    });
    assertAllPublishedEventsSchemaValid();
    publishedWorkflowEvents.mockClear();

    // Transfer from user -> location
    const locTransfer = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptop.asset_id },
      { kind: 'location', id: fx.locationA },
      { actorUserId: fx.userId, source: 'manual', transfer: true, transferNote: 'Moved to board room' },
    );
    expect(publishedCalls().map((c) => c.eventType)).toEqual([
      'ASSET_CHECKED_IN',
      'ASSET_UNASSIGNED',
      'ASSET_CHECKED_OUT',
      'ASSET_ASSIGNED',
    ]);
    expect(publishedCalls()[0].payload).toMatchObject({
      checkoutId: userOut.checkout.checkout_id,
      holderKind: 'user',
      holderId: fx.holderUserId,
      transfer: true,
    });
    expect(publishedCalls()[2].payload).toMatchObject({
      checkoutId: locTransfer.checkout.checkout_id,
      holderKind: 'location',
      holderId: fx.locationA,
      transfer: true,
      previousCheckoutId: userOut.checkout.checkout_id,
    });
    expect(publishedCalls()[3].payload).toMatchObject({
      previousOwnerType: 'user',
      previousOwnerId: fx.holderUserId,
      newOwnerType: 'location',
      newOwnerId: fx.locationA,
    });
    assertAllPublishedEventsSchemaValid();
    publishedWorkflowEvents.mockClear();

    // Check out dock -> laptop (asset holder) and check it in
    const assetOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: dock.asset_id },
      { kind: 'asset', id: laptop.asset_id },
      { source: 'manual' },
    );
    expect(publishedCalls().map((c) => c.eventType)).toEqual(['ASSET_CHECKED_OUT', 'ASSET_ASSIGNED']);
    expect(publishedCalls()[0].ctx.actor).toEqual({ actorType: 'SYSTEM' });
    expect(publishedCalls()[1].payload).toMatchObject({
      assetId: dock.asset_id,
      newOwnerType: 'asset',
      newOwnerId: laptop.asset_id,
    });
    assertAllPublishedEventsSchemaValid();
    publishedWorkflowEvents.mockClear();

    await checkIn(db, fx.tenantId, assetOut.checkout.checkout_id, {
      actorUserId: fx.userId,
      status: 'in_stock',
      locationId: fx.locationA,
      note: 'Detached from laptop',
    });
    expect(publishedCalls().map((c) => c.eventType)).toEqual(['ASSET_CHECKED_IN', 'ASSET_UNASSIGNED']);
    expect(publishedCalls()[0].payload).toMatchObject({
      checkoutId: assetOut.checkout.checkout_id,
      holderKind: 'asset',
      holderId: laptop.asset_id,
      status: 'in_stock',
      previousStatus: 'active',
      locationId: fx.locationA,
      note: 'Detached from laptop',
    });
    assertAllPublishedEventsSchemaValid();
    publishedWorkflowEvents.mockClear();

    // Real Postgres rollback: outer withTransaction rolls back -> zero events emitted, DB unchanged
    await expect(
      withTransaction(db, async (trx) => {
        await checkOut(
          trx,
          fx.tenantId,
          { kind: 'asset', id: dock.asset_id },
          { kind: 'client', id: fx.clientA },
          { actorUserId: fx.userId, source: 'manual' },
        );
        expect(publishedWorkflowEvents).not.toHaveBeenCalled();
        throw new Error('force postgres rollback');
      }),
    ).rejects.toThrow('force postgres rollback');

    expect(publishedWorkflowEvents).not.toHaveBeenCalled();
    const rolledBackRow = await table(fx.tenantId, 'checkouts')
      .where({ item_kind: 'asset', item_id: dock.asset_id, state: 'open' })
      .first();
    expect(rolledBackRow).toBeUndefined();
  });
});
