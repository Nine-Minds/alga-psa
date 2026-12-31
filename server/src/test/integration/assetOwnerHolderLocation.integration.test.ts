/**
 * Plan 2026-11-09-asset-checkout-parity — Slice S26 (F094, T043):
 * Assets show owner, accountable holder, and derived physical location separately,
 * and MSP custody intake/transitions/closure leave open checkouts untouched.
 *
 * Real-DB integration coverage:
 * 1. Asset with `location_id` checked out to a contact returns distinct `owner`,
 *    `holder`, and `physical_location` (`source: 'asset'`) from `AssetService`
 *    (`getById`, `getWithDetails`, `list`), `GET /api/v1/assets` & `GET /api/v1/assets/{id}`,
 *    and `getAssetWithExtensions` + `formatAssetForOutput` + `assetSchema`.
 * 2. Opening a custody episode (`openCustody` and `receiveEquipmentForTicket`) switches
 *    `physical_location` to the custody stock location + bin (`source: 'custody'`),
 *    while leaving the open `checkouts` row and `assets.holder_kind`/`holder_id`/`contact_name_id`
 *    completely intact.
 * 3. Moving custody (`moved`) updates `physical_location`; shipping to vendor (`shipped`)
 *    reports `source: 'custody'` with `custody_state: 'with_vendor'` (never reverting
 *    prematurely to `assets.location_id`); returning to client (`returned`) and closing via
 *    `closeCustodyEpisode` revert `physical_location` back to `assets.location_id` while
 *    keeping the open checkout untouched.
 * 4. MSP-owned asset (`ownership: 'msp'`) checked out to another client's contact returns
 *    `owner.kind === 'msp'` (using the tenant's default MSP company) separately from the
 *    borrowing `holder` and `physical_location`.
 * 5. All five holder kinds (`contact`, `user`, `location`, `asset`, `client`) hydrate
 *    correctly in batched `AssetService.list`, and unauthorized holding assets fail closed
 *    (name/client_id redacted to null).
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { tenantDb } from '@alga-psa/db';
import { validateData } from '@alga-psa/validation';
import { checkOut, getOpenAssetCheckout } from '@alga-psa/shared/models/assetCheckoutModel';
import {
  formatAssetForOutput,
  getAssetWithExtensions,
} from '@alga-psa/assets/lib/assetCreateCore';
import { assetSchema } from '@alga-psa/assets/lib/schemas/asset.schema';
import { openCustody } from '@alga-psa/assets/lib/custody/openCustody';
import { receiveEquipmentForTicket } from '@alga-psa/assets/lib/custody/receiveEquipment';
import { recordCustodyEvent } from '@alga-psa/assets/lib/custody/recordCustodyEvent';
import { closeCustodyEpisode } from '@alga-psa/assets/lib/custody/closeCustodyEpisode';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTestApiKey } from '../e2e/utils/apiTestHelpers';

const connection = vi.hoisted(() => ({ db: undefined as Knex | undefined, tenant: '' }));

vi.mock('@alga-psa/db', async (original) => ({
  ...(await original<typeof import('@alga-psa/db')>()),
  getConnection: async () => connection.db!,
  getAdminConnection: async () => connection.db!,
  createTenantKnex: async (tenant?: string) => ({
    knex: connection.db!,
    tenant: tenant ?? connection.tenant,
  }),
}));
vi.mock('@alga-psa/db/admin', async (original) => ({
  ...(await original<typeof import('@alga-psa/db/admin')>()),
  getAdminConnection: async () => connection.db!,
}));
vi.mock('@/lib/db/db', async (original) => ({
  ...(await original<typeof import('@/lib/db/db')>()),
  getConnection: async () => connection.db!,
}));
vi.mock('../../../../packages/db/src/lib/tenant', async (original) => ({
  ...(await original<typeof import('../../../../packages/db/src/lib/tenant')>()),
  createTenantKnex: async () => ({ knex: connection.db!, tenant: connection.tenant }),
}));
vi.mock('@alga-psa/auth', async () => {
  const { ApiKeyService, shouldTouchApiKeyLastUsed } = await import(
    '../../../../packages/auth/src/services/apiKeyService'
  );
  const actual = await vi.importActual<typeof import('@alga-psa/auth')>('@alga-psa/auth');
  return { ...actual, ApiKeyService, shouldTouchApiKeyLastUsed };
});
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('next/server', async () => ({
  ...(await import('next/dist/server/web/spec-extension/request')),
  ...(await import('next/dist/server/web/spec-extension/response')),
}));

const HOOK_TIMEOUT = 180_000;
const cleanupTenants = new Set<string>();
const columns: Record<string, Record<string, unknown>> = {};

let db: Knex;
let AssetServiceCtor: typeof import('../../lib/api/services/AssetService').AssetService;
let assetListGet: typeof import('../../app/api/v1/assets/route').GET;
let assetItemGet: typeof import('../../app/api/v1/assets/[id]/route').GET;

function hasColumn(tableName: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[tableName] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__s26_owner_holder_location_fixture__').unscoped(
    name,
    'S26 T043 integration test fixture'
  );
}

interface WorldFixture {
  tenantId: string;
  actorUserId: string;
  holderUserId: string;
  actorApiKey: string;
  actorApiKeyId: string;
  actorRoleId: string;
  clientId: string;
  mspClientId: string;
  borrowerClientId: string;
  contactId: string;
  borrowerContactId: string;
  clientLocationId: string;
  stockLocationAId: string;
  stockLocationBId: string;
  ticketId: string;
  assetId: string;
  secondAssetId: string;
  mspAssetId: string;
  holderLaptopAssetId: string;
  dockAssetId: string;
  userHeldAssetId: string;
  locationHeldAssetId: string;
  clientHeldAssetId: string;
}

async function seedWorld(): Promise<WorldFixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  connection.tenant = tenantId;

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name')
      ? { company_name: 'Nine Minds Test MSP' }
      : { client_name: 'Nine Minds Test MSP' }),
    email: `s26-${tenantId}@example.test`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const actorUserId = randomUUID();
  const holderUserId = randomUUID();
  for (const [userId, firstName, lastName, suffix] of [
    [actorUserId, 'Alex', 'Operator', 'actor'],
    [holderUserId, 'Morgan', 'Bench', 'holder'],
  ] as const) {
    await table(tenantId, 'users').insert({
      tenant: tenantId,
      user_id: userId,
      username: `s26-${suffix}-${userId.slice(0, 8)}`,
      email: `s26-${suffix}-${userId.slice(0, 8)}@example.test`,
      first_name: firstName,
      last_name: lastName,
      hashed_password: 'not-used-in-integration-test',
      user_type: 'internal',
      is_inactive: false,
    });
  }

  const actorRoleId = randomUUID();
  await table(tenantId, 'roles').insert({
    tenant: tenantId,
    role_id: actorRoleId,
    role_name: `S26 Admin ${actorRoleId.slice(0, 8)}`,
    msp: true,
    client: false,
  });
  await table(tenantId, 'user_roles').insert({
    tenant: tenantId,
    user_id: actorUserId,
    role_id: actorRoleId,
  });
  for (const action of ['read', 'update']) {
    const permissionId = randomUUID();
    await table(tenantId, 'permissions').insert({
      tenant: tenantId,
      permission_id: permissionId,
      resource: 'asset',
      action,
      msp: true,
      client: false,
    });
    await table(tenantId, 'role_permissions').insert({
      tenant: tenantId,
      role_id: actorRoleId,
      permission_id: permissionId,
    });
  }

  const apiKey = await createTestApiKey(db, actorUserId, tenantId, `s26-key-${tenantId.slice(0, 8)}`);

  const clientId = randomUUID();
  const mspClientId = randomUUID();
  const borrowerClientId = randomUUID();
  await table(tenantId, 'clients').insert([
    { tenant: tenantId, client_id: clientId, client_name: 'Acme Widgets' },
    { tenant: tenantId, client_id: mspClientId, client_name: 'Nine Minds MSP' },
    { tenant: tenantId, client_id: borrowerClientId, client_name: 'Borrower Labs' },
  ]);
  await table(tenantId, 'tenant_companies').insert({
    tenant: tenantId,
    client_id: mspClientId,
    is_default: true,
  });

  const contactId = randomUUID();
  const borrowerContactId = randomUUID();
  await table(tenantId, 'contacts').insert([
    { tenant: tenantId, contact_name_id: contactId, client_id: clientId, full_name: 'Jane Doe' },
    {
      tenant: tenantId,
      contact_name_id: borrowerContactId,
      client_id: borrowerClientId,
      full_name: 'Sam Borrower',
    },
  ]);

  const clientLocationId = randomUUID();
  await table(tenantId, 'client_locations').insert({
    tenant: tenantId,
    location_id: clientLocationId,
    client_id: clientId,
    location_name: 'Acme HQ',
    address_line1: '100 Main St',
    city: 'Austin',
    state_province: 'TX',
    country_code: 'US',
    country_name: 'United States',
    is_active: true,
  });

  const stockLocationAId = randomUUID();
  const stockLocationBId = randomUUID();
  await table(tenantId, 'stock_locations').insert([
    { tenant: tenantId, location_id: stockLocationAId, name: 'Main Office' },
    { tenant: tenantId, location_id: stockLocationBId, name: 'Repair Annex' },
  ]);

  await table(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0 },
    { tenant: tenantId, slug: 'in_stock', label: 'In stock', kind: 'deployable', is_builtin: true, is_active: true, display_order: 1 },
    { tenant: tenantId, slug: 'held_by_msp', label: 'Held by MSP', kind: 'pending', is_builtin: true, is_active: true, display_order: 2 },
  ]);

  const ticketId = randomUUID();
  await table(tenantId, 'tickets').insert({
    tenant: tenantId,
    ticket_id: ticketId,
    ticket_number: `TKT-S26-${ticketId.slice(0, 6)}`,
    title: 'Laptop keyboard repair',
    client_id: clientId,
    entered_by: actorUserId,
    is_closed: false,
  });

  const assetId = randomUUID();
  const secondAssetId = randomUUID();
  const mspAssetId = randomUUID();
  const holderLaptopAssetId = randomUUID();
  const dockAssetId = randomUUID();
  const userHeldAssetId = randomUUID();
  const locationHeldAssetId = randomUUID();
  const clientHeldAssetId = randomUUID();

  await table(tenantId, 'assets').insert([
    {
      tenant: tenantId,
      asset_id: assetId,
      client_id: clientId,
      asset_type: 'workstation',
      asset_tag: `S26-LAP-${assetId.slice(0, 6)}`,
      name: 'Jane Laptop',
      status: 'active',
      ownership: 'client',
      location_id: clientLocationId,
      location: 'Acme HQ, Austin, TX',
    },
    {
      tenant: tenantId,
      asset_id: secondAssetId,
      client_id: clientId,
      asset_type: 'workstation',
      asset_tag: `S26-RCV-${secondAssetId.slice(0, 6)}`,
      name: 'Ticket Intake Laptop',
      status: 'active',
      ownership: 'client',
      location_id: clientLocationId,
      location: 'Acme HQ, Austin, TX',
    },
    {
      tenant: tenantId,
      asset_id: mspAssetId,
      client_id: mspClientId,
      asset_type: 'workstation',
      asset_tag: `S26-MSP-${mspAssetId.slice(0, 6)}`,
      name: 'MSP Loaner 01',
      status: 'active',
      ownership: 'msp',
      location_id: null,
      location: 'MSP Loaner Pool',
    },
    {
      tenant: tenantId,
      asset_id: holderLaptopAssetId,
      client_id: clientId,
      asset_type: 'workstation',
      asset_tag: `S26-HLD-${holderLaptopAssetId.slice(0, 6)}`,
      name: 'Host MacBook',
      status: 'active',
      ownership: 'client',
    },
    {
      tenant: tenantId,
      asset_id: dockAssetId,
      client_id: clientId,
      asset_type: 'unknown',
      asset_tag: `S26-DCK-${dockAssetId.slice(0, 6)}`,
      name: 'USB-C Dock',
      status: 'active',
      ownership: 'client',
    },
    {
      tenant: tenantId,
      asset_id: userHeldAssetId,
      client_id: clientId,
      asset_type: 'workstation',
      asset_tag: `S26-USR-${userHeldAssetId.slice(0, 6)}`,
      name: 'Tech Field Laptop',
      status: 'active',
      ownership: 'client',
      location_id: clientLocationId,
      location: 'Acme HQ, 100 Main St, Austin, TX, United States',
    },
    {
      tenant: tenantId,
      asset_id: locationHeldAssetId,
      client_id: clientId,
      asset_type: 'unknown',
      asset_tag: `S26-LOC-${locationHeldAssetId.slice(0, 6)}`,
      name: 'Board Room Display',
      status: 'active',
      ownership: 'client',
    },
    {
      tenant: tenantId,
      asset_id: clientHeldAssetId,
      client_id: mspClientId,
      asset_type: 'workstation',
      asset_tag: `S26-CLI-${clientHeldAssetId.slice(0, 6)}`,
      name: 'Client Loaner Kit',
      status: 'active',
      ownership: 'msp',
    },
  ]);

  return {
    tenantId,
    actorUserId,
    holderUserId,
    actorApiKey: apiKey.api_key,
    actorApiKeyId: apiKey.api_key_id,
    actorRoleId,
    clientId,
    mspClientId,
    borrowerClientId,
    contactId,
    borrowerContactId,
    clientLocationId,
    stockLocationAId,
    stockLocationBId,
    ticketId,
    assetId,
    secondAssetId,
    mspAssetId,
    holderLaptopAssetId,
    dockAssetId,
    userHeldAssetId,
    locationHeldAssetId,
    clientHeldAssetId,
  };
}

describe('S26 (F094 / T043): Owner, accountable holder, and derived physical location', () => {
  let world: WorldFixture;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    connection.db = db;
    columns.tenants = await db('tenants').columnInfo();

    const serviceMod = await import('../../lib/api/services/AssetService');
    AssetServiceCtor = serviceMod.AssetService;
    assetListGet = (await import('../../app/api/v1/assets/route')).GET;
    assetItemGet = (await import('../../app/api/v1/assets/[id]/route')).GET;

    world = await seedWorld();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (db) {
      for (const tenantId of cleanupTenants) {
        await db.raw('DELETE FROM tenants WHERE tenant = ?', [tenantId]).catch(() => undefined);
      }
      await db.destroy().catch(() => undefined);
    }
  });

  function serviceContext() {
    return {
      tenant: world.tenantId,
      userId: world.actorUserId,
      apiKeyId: world.actorApiKeyId,
      user: {
        user_id: world.actorUserId,
        user_type: 'internal',
        roles: [{ role_id: world.actorRoleId }],
      },
    };
  }

  it('T043: physical location tracks open custody (in_office -> moved -> with_vendor) then reverts on close while checkout stays open', async () => {
    const assetService = new AssetServiceCtor();
    const ctx = serviceContext();

    // 1. Check out asset to Jane Doe.
    const checkoutResult = await db.transaction(async (trx) =>
      checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.assetId },
        { kind: 'contact', id: world.contactId },
        { actorUserId: world.actorUserId, source: 'manual', note: 'Primary workstation' }
      )
    );
    const checkoutId = checkoutResult.checkout.checkout_id;

    // Helper verifying the checkout and denormalised holder columns are untouched.
    const assertCheckoutIntact = async () => {
      const open = await getOpenAssetCheckout(db, world.tenantId, world.assetId);
      expect(open?.checkout_id).toBe(checkoutId);
      expect(open?.state).toBe('open');
      expect(open?.checked_in_at).toBeNull();
      const row = await table(world.tenantId, 'assets')
        .where({ asset_id: world.assetId })
        .first('holder_kind', 'holder_id', 'contact_name_id', 'location_id');
      expect(row).toEqual({
        holder_kind: 'contact',
        holder_id: world.contactId,
        contact_name_id: world.contactId,
        location_id: world.clientLocationId,
      });
    };

    // 2. Before custody: physical_location derives from assets.location_id (client_locations).
    const beforeApi = await assetService.getWithDetails(world.assetId, ctx);
    expect(beforeApi.owner).toEqual({
      kind: 'client',
      client_id: world.clientId,
      name: 'Acme Widgets',
    });
    expect(beforeApi.holder).toEqual({
      kind: 'contact',
      id: world.contactId,
      name: 'Jane Doe',
      client_id: world.clientId,
    });
    expect(beforeApi.physical_location).toEqual({
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: world.clientLocationId,
      location_name: 'Acme HQ',
      label: 'Acme HQ, 100 Main St, Austin, TX, United States',
    });

    // Also verify getAssetWithExtensions + formatAssetForOutput + assetSchema validation.
    const beforeActionAsset = validateData(
      assetSchema,
      formatAssetForOutput(
        await getAssetWithExtensions(db, world.tenantId, world.assetId, ctx.user as any)
      )
    );
    expect(beforeActionAsset.owner).toEqual(beforeApi.owner);
    expect(beforeActionAsset.holder).toEqual(beforeApi.holder);
    expect(beforeActionAsset.physical_location).toEqual(beforeApi.physical_location);

    // Also verify GET /api/v1/assets/{id} HTTP route returns all three distinctly.
    const httpBeforeRes = await assetItemGet(
      new NextRequest(`http://localhost/api/v1/assets/${world.assetId}`, {
        headers: { 'x-api-key': world.actorApiKey },
      }),
      { params: Promise.resolve({ id: world.assetId }) }
    );
    expect(httpBeforeRes.status).toBe(200);
    const httpBeforeBody = await httpBeforeRes.json();
    expect(httpBeforeBody.data.owner).toEqual(beforeApi.owner);
    expect(httpBeforeBody.data.holder).toEqual(beforeApi.holder);
    expect(httpBeforeBody.data.physical_location).toEqual(beforeApi.physical_location);

    // 3. Open MSP custody episode (in_office + bin).
    const opened = await db.transaction(async (trx) =>
      openCustody(trx, world.tenantId, world.actorUserId, {
        asset_id: world.assetId,
        ticket_id: null,
        purpose: 'repair',
        location_id: world.stockLocationAId,
        bin: 'Shelf B3',
        holder_user_id: world.holderUserId,
        next_action_party: 'msp',
        next_action_note: null,
        follow_up_on: null,
        condition_note: null,
        accessories: [],
        document_ids: [],
        note: 'Dropped off for screen repair',
      })
    );
    const custodyId = opened.custody.custody_id;

    await assertCheckoutIntact();

    const inCustodyApi = await assetService.getById(world.assetId, ctx);
    expect(inCustodyApi.owner).toEqual({
      kind: 'client',
      client_id: world.clientId,
      name: 'Acme Widgets',
    });
    expect(inCustodyApi.holder).toEqual({
      kind: 'contact',
      id: world.contactId,
      name: 'Jane Doe',
      client_id: world.clientId,
    });
    expect(inCustodyApi.physical_location).toEqual({
      source: 'custody',
      custody_id: custodyId,
      custody_state: 'in_office',
      stock_location_id: world.stockLocationAId,
      stock_location_name: 'Main Office',
      bin: 'Shelf B3',
      location_id: null,
      location_name: null,
      label: 'Main Office / Shelf B3',
    });

    // 4. Move custody to a new stock location and bin.
    await db.transaction(async (trx) =>
      recordCustodyEvent(trx, world.tenantId, world.actorUserId, custodyId, {
        event_type: 'moved',
        location_id: world.stockLocationBId,
        bin: 'Bench 2',
        document_ids: [],
        note: 'Moved to repair bench',
      })
    );

    await assertCheckoutIntact();

    const movedApi = await assetService.getById(world.assetId, ctx);
    expect(movedApi.physical_location).toEqual({
      source: 'custody',
      custody_id: custodyId,
      custody_state: 'in_office',
      stock_location_id: world.stockLocationBId,
      stock_location_name: 'Repair Annex',
      bin: 'Bench 2',
      location_id: null,
      location_name: null,
      label: 'Repair Annex / Bench 2',
    });

    // 5. Ship to vendor -> physical_location must stay source:'custody', state:'with_vendor' (no fallback!).
    await db.transaction(async (trx) =>
      recordCustodyEvent(trx, world.tenantId, world.actorUserId, custodyId, {
        event_type: 'shipped',
        counterparty: 'Dell RMA Depot',
        document_ids: [],
        note: 'Shipped for warranty repair',
      })
    );

    await assertCheckoutIntact();

    const withVendorApi = await assetService.getById(world.assetId, ctx);
    expect(withVendorApi.physical_location).toEqual({
      source: 'custody',
      custody_id: custodyId,
      custody_state: 'with_vendor',
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: null,
      location_name: null,
      label: 'With vendor',
    });

    // 6. Return to client (closes episode) -> physical_location reverts to assets.location_id, checkout still open.
    await db.transaction(async (trx) =>
      recordCustodyEvent(trx, world.tenantId, world.actorUserId, custodyId, {
        event_type: 'returned',
        counterparty: 'Jane Doe',
        document_ids: [],
        note: 'Returned after repair',
      })
    );

    await assertCheckoutIntact();

    const afterReturnApi = await assetService.getById(world.assetId, ctx);
    expect(afterReturnApi.owner).toEqual(beforeApi.owner);
    expect(afterReturnApi.holder).toEqual(beforeApi.holder);
    expect(afterReturnApi.physical_location).toEqual(beforeApi.physical_location);
  });

  it('T043: receiveEquipmentForTicket and closeCustodyEpisode preserve open checkouts while updating and reverting physical_location', async () => {
    const assetService = new AssetServiceCtor();
    const ctx = serviceContext();

    const checkoutResult = await db.transaction(async (trx) =>
      checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.secondAssetId },
        { kind: 'contact', id: world.contactId },
        { actorUserId: world.actorUserId, source: 'manual' }
      )
    );

    const received = await db.transaction(async (trx) =>
      receiveEquipmentForTicket(
        trx,
        world.tenantId,
        world.actorUserId,
        {
          ticket_id: world.ticketId,
          asset_id: world.secondAssetId,
          purpose: 'repair',
          location_id: world.stockLocationAId,
          bin: 'Intake 1',
          holder_user_id: world.holderUserId,
          next_action_party: 'msp',
          next_action_note: null,
          follow_up_on: null,
          condition_note: null,
          accessories: [],
          document_ids: [],
          note: null,
        },
        async () => undefined
      )
    );

    // Checkout remains open and holder columns unchanged.
    const openAfterReceive = await getOpenAssetCheckout(db, world.tenantId, world.secondAssetId);
    expect(openAfterReceive?.checkout_id).toBe(checkoutResult.checkout.checkout_id);
    expect(openAfterReceive?.checked_in_at).toBeNull();

    const duringIntake = await assetService.getById(world.secondAssetId, ctx);
    expect(duringIntake.holder).toEqual({
      kind: 'contact',
      id: world.contactId,
      name: 'Jane Doe',
      client_id: world.clientId,
    });
    expect(duringIntake.physical_location).toMatchObject({
      source: 'custody',
      custody_id: received.custody.custody_id,
      custody_state: 'in_office',
      stock_location_id: world.stockLocationAId,
      stock_location_name: 'Main Office',
      bin: 'Intake 1',
      label: 'Main Office / Intake 1',
    });

    // Close via closeCustodyEpisode -> physical_location reverts and checkout remains open.
    await db.transaction(async (trx) =>
      closeCustodyEpisode(
        trx,
        world.tenantId,
        world.actorUserId,
        received.custody.custody_id,
        'disposed'
      )
    );

    const openAfterClose = await getOpenAssetCheckout(db, world.tenantId, world.secondAssetId);
    expect(openAfterClose?.checkout_id).toBe(checkoutResult.checkout.checkout_id);
    expect(openAfterClose?.checked_in_at).toBeNull();

    const afterClose = await assetService.getById(world.secondAssetId, ctx);
    expect(afterClose.physical_location).toMatchObject({
      source: 'asset',
      location_id: world.clientLocationId,
      location_name: 'Acme HQ',
      label: 'Acme HQ, 100 Main St, Austin, TX, United States',
    });
  });

  it('T043: MSP-owned asset returns owner.kind === msp separately from borrower holder and physical_location', async () => {
    const assetService = new AssetServiceCtor();
    const ctx = serviceContext();

    await db.transaction(async (trx) =>
      checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.mspAssetId },
        { kind: 'contact', id: world.borrowerContactId },
        { actorUserId: world.actorUserId, source: 'manual', note: 'MSP loaner to Borrower Labs' }
      )
    );

    const mspApi = await assetService.getWithDetails(world.mspAssetId, ctx);
    expect(mspApi.ownership).toBe('msp');
    expect(mspApi.owner).toEqual({
      kind: 'msp',
      client_id: world.mspClientId,
      name: 'Nine Minds MSP',
    });
    expect(mspApi.holder).toEqual({
      kind: 'contact',
      id: world.borrowerContactId,
      name: 'Sam Borrower',
      client_id: world.borrowerClientId,
    });
    expect(mspApi.physical_location).toEqual({
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: null,
      location_name: 'MSP Loaner Pool',
      label: 'MSP Loaner Pool',
    });
  });

  it('T043: GET /api/v1/assets batches all 5 holder kinds and redacts unauthorized holding asset names', async () => {
    await db.transaction(async (trx) => {
      await checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.userHeldAssetId },
        { kind: 'user', id: world.holderUserId },
        { actorUserId: world.actorUserId, source: 'manual' }
      );
      await checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.locationHeldAssetId },
        { kind: 'location', id: world.clientLocationId },
        { actorUserId: world.actorUserId, source: 'manual' }
      );
      await checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.dockAssetId },
        { kind: 'asset', id: world.holderLaptopAssetId },
        { actorUserId: world.actorUserId, source: 'manual' }
      );
      await checkOut(
        trx,
        world.tenantId,
        { kind: 'asset', id: world.clientHeldAssetId },
        { kind: 'client', id: world.borrowerClientId },
        { actorUserId: world.actorUserId, source: 'manual' }
      );
    });

    const listRes = await assetListGet(
      new NextRequest('http://localhost/api/v1/assets?limit=50', {
        headers: { 'x-api-key': world.actorApiKey },
      })
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const byId = new Map<string, any>(
      (listBody.data as any[]).map((row) => [row.asset_id, row])
    );

    expect(byId.get(world.userHeldAssetId)?.holder).toEqual({
      kind: 'user',
      id: world.holderUserId,
      name: 'Morgan Bench',
      client_id: null,
    });
    expect(byId.get(world.locationHeldAssetId)?.holder).toEqual({
      kind: 'location',
      id: world.clientLocationId,
      name: 'Acme HQ',
      client_id: world.clientId,
    });
    expect(byId.get(world.dockAssetId)?.holder).toEqual({
      kind: 'asset',
      id: world.holderLaptopAssetId,
      name: 'Host MacBook',
      client_id: world.clientId,
    });
    expect(byId.get(world.clientHeldAssetId)?.holder).toEqual({
      kind: 'client',
      id: world.borrowerClientId,
      name: 'Borrower Labs',
      client_id: world.borrowerClientId,
    });
    expect(byId.get(world.clientHeldAssetId)?.owner).toEqual({
      kind: 'msp',
      client_id: world.mspClientId,
      name: 'Nine Minds MSP',
    });

    // Restrict a caller via an authorization bundle that hides `location_id` and `ownership`,
    // proving REST projection nulls `physical_location` and `owner` while keeping `holder`.
    const restrictedUserId = randomUUID();
    await table(world.tenantId, 'users').insert({
      tenant: world.tenantId,
      user_id: restrictedUserId,
      username: `s26-restricted-${restrictedUserId.slice(0, 8)}`,
      email: `s26-restricted-${restrictedUserId.slice(0, 8)}@example.test`,
      first_name: 'Scoped',
      last_name: 'Reader',
      hashed_password: 'not-used',
      user_type: 'internal',
      is_inactive: false,
    });
    await table(world.tenantId, 'user_roles').insert({
      tenant: world.tenantId,
      user_id: restrictedUserId,
      role_id: world.actorRoleId,
    });
    const restrictedKey = await createTestApiKey(
      db,
      restrictedUserId,
      world.tenantId,
      `s26-restricted-key-${restrictedUserId.slice(0, 8)}`
    );
    const bundle = await createAuthorizationBundle(db, {
      tenant: world.tenantId,
      name: `S26 Redact ${randomUUID().slice(0, 8)}`,
      actorUserId: world.actorUserId,
    });
    await upsertBundleRule(db, {
      tenant: world.tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: world.actorUserId,
      resourceType: 'asset',
      action: 'read',
      templateKey: 'selected_clients',
      config: {
        selectedClientIds: [world.clientId],
        redactedFields: ['ownership', 'location_id'],
      },
    });
    await publishBundleRevision(db as any, {
      tenant: world.tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: world.actorUserId,
    });
    await createBundleAssignment(db, {
      tenant: world.tenantId,
      bundleId: bundle.bundleId,
      targetType: 'api_key',
      targetId: restrictedKey.api_key_id,
      actorUserId: world.actorUserId,
    });

    // Also verify in real Postgres that batched GET /api/v1/assets fails closed on
    // `holder_kind === 'asset'` when a bundle-scoped caller can read the held asset
    // (`world.dockAssetId`) but is denied read access to its holding asset
    // (`world.holderLaptopAssetId`).
    const assignedOnlyUserId = randomUUID();
    await table(world.tenantId, 'users').insert({
      tenant: world.tenantId,
      user_id: assignedOnlyUserId,
      username: `s26-assigned-${assignedOnlyUserId.slice(0, 8)}`,
      email: `s26-assigned-${assignedOnlyUserId.slice(0, 8)}@example.test`,
      first_name: 'Assigned',
      last_name: 'Reader',
      hashed_password: 'not-used',
      user_type: 'internal',
      is_inactive: false,
    });
    await table(world.tenantId, 'user_roles').insert({
      tenant: world.tenantId,
      user_id: assignedOnlyUserId,
      role_id: world.actorRoleId,
    });
    const assignedOnlyKey = await createTestApiKey(
      db,
      assignedOnlyUserId,
      world.tenantId,
      `s26-assigned-key-${assignedOnlyUserId.slice(0, 8)}`
    );
    await table(world.tenantId, 'asset_associations').insert({
      tenant: world.tenantId,
      asset_id: world.dockAssetId,
      entity_id: assignedOnlyUserId,
      entity_type: 'user',
      created_by: world.actorUserId,
    });
    const assignedOnlyBundle = await createAuthorizationBundle(db, {
      tenant: world.tenantId,
      name: `S26 Assigned Assets ${randomUUID().slice(0, 8)}`,
      actorUserId: world.actorUserId,
    });
    await upsertBundleRule(db, {
      tenant: world.tenantId,
      bundleId: assignedOnlyBundle.bundleId,
      revisionId: assignedOnlyBundle.revisionId,
      actorUserId: world.actorUserId,
      resourceType: 'asset',
      action: 'read',
      templateKey: 'assigned',
      config: {},
    });
    await publishBundleRevision(db as any, {
      tenant: world.tenantId,
      bundleId: assignedOnlyBundle.bundleId,
      revisionId: assignedOnlyBundle.revisionId,
      actorUserId: world.actorUserId,
    });
    await createBundleAssignment(db, {
      tenant: world.tenantId,
      bundleId: assignedOnlyBundle.bundleId,
      targetType: 'api_key',
      targetId: assignedOnlyKey.api_key_id,
      actorUserId: world.actorUserId,
    });

    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import(
      '../../../../ee/server/src/lib/authorization/kernel'
    );
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const restrictedRes = await assetItemGet(
        new NextRequest(`http://localhost/api/v1/assets/${world.userHeldAssetId}`, {
          headers: { 'x-api-key': restrictedKey.api_key },
        }),
        { params: Promise.resolve({ id: world.userHeldAssetId }) }
      );
      expect(restrictedRes.status).toBe(200);
      const restrictedBody = await restrictedRes.json();
      expect(restrictedBody.data.owner).toBeNull();
      expect(restrictedBody.data.physical_location).toBeNull();
      expect(restrictedBody.data.holder).toEqual({
        kind: 'user',
        id: world.holderUserId,
        name: 'Morgan Bench',
        client_id: null,
      });

      const scopedListRes = await assetListGet(
        new NextRequest('http://localhost/api/v1/assets?limit=50', {
          headers: { 'x-api-key': assignedOnlyKey.api_key },
        })
      );
      expect(scopedListRes.status).toBe(200);
      const scopedListBody = await scopedListRes.json();
      const scopedById = new Map<string, any>(
        (scopedListBody.data as any[]).map((row) => [row.asset_id, row])
      );
      expect(scopedById.has(world.dockAssetId)).toBe(true);
      expect(scopedById.has(world.holderLaptopAssetId)).toBe(false);
      expect(scopedById.get(world.dockAssetId)?.holder).toEqual({
        kind: 'asset',
        id: world.holderLaptopAssetId,
        name: null,
        client_id: null,
      });
    } finally {
      globalThis.__algaAuthorizationKernelSingleton = previousKernel;
    }
  });
});
