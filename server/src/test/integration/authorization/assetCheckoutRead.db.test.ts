/**
 * Plan 2026-11-09-asset-checkout-parity — S13 (`getAssetCheckouts`).
 *
 * Real-Postgres + real authorization kernel DB test for `getAssetCheckouts`:
 * - Resolves display names across all 5 holder kinds (`contact`, `user`, `location`, `asset`, `client`)
 *   plus actor names (`checked_out_by_name`, `checked_in_by_name`) — never raw UUIDs.
 * - Computes `is_overdue` accurately (true for open past-due, false for closed past-due or future due).
 * - Orders rows newest-first and surfaces `open_checkout`.
 * - Enforces tenant isolation (another tenant's asset fails closed as `AssetActionError`).
 * - Enforces coarse `asset:read` and record-level read authorization (fails closed).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { checkIn, checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

const holder = vi.hoisted(() => ({
  knex: undefined as unknown as Knex,
  tenant: '',
  otherTenant: '',
  userId: '',
  otherActorId: '',
  coarseRead: true,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      fn({ user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' }, { tenant: holder.tenant }, ...args),
    hasPermission: async (_user: unknown, _resource: string, action: string) =>
      action === 'read' ? holder.coarseRead : true,
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
    withTransaction: (db: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(db as Knex, callback),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { getAssetCheckouts } from '../../../../../packages/assets/src/actions/assetCheckoutActions';

const dbFor = (tenant = holder.tenant) => tenantDb(holder.knex, tenant);

describe('getAssetCheckouts — ledger enrichment, ordering, overdue & read authorization (S13)', () => {
  let authorizedClientId: string;
  let excludedClientId: string;
  let contactId: string;
  let locationId: string;
  let holderAssetId: string;
  let otherTenantAssetId: string;

  async function seedAsset(tenant: string, clientId: string, name: string): Promise<string> {
    const assetId = randomUUID();
    await insertTestAssets(holder.knex, {
      tenant,
      asset_id: assetId,
      asset_type: 'workstation',
      client_id: clientId,
      asset_tag: `S13-${assetId.slice(0, 8)}`,
      name,
      serial_number: `SN-${assetId.slice(0, 8)}`,
      status: 'active',
      location: '',
      location_id: null,
      contact_name_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    return assetId;
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    holder.knex = knexLib({
      client: 'pg',
      connection: getInventoryTestDatabaseConnection(),
      pool: { min: 1, max: 4 },
    });

    holder.tenant = await createInventoryTestTenant(holder.knex);
    holder.otherTenant = await createInventoryTestTenant(holder.knex);

    holder.userId = randomUUID();
    holder.otherActorId = randomUUID();
    await dbFor().table('users').insert([
      {
        tenant: holder.tenant,
        user_id: holder.userId,
        username: `s13-reader-${holder.userId.slice(0, 8)}`,
        email: `s13-reader-${holder.userId.slice(0, 8)}@example.invalid`,
        hashed_password: 'not-a-login-credential',
        user_type: 'internal',
        is_inactive: false,
        first_name: 'Alice',
        last_name: 'Reader',
      },
      {
        tenant: holder.tenant,
        user_id: holder.otherActorId,
        username: `s13-checker-${holder.otherActorId.slice(0, 8)}`,
        email: `s13-checker-${holder.otherActorId.slice(0, 8)}@example.invalid`,
        hashed_password: 'not-a-login-credential',
        user_type: 'internal',
        is_inactive: false,
        first_name: 'Bob',
        last_name: 'Checker',
      },
    ]);

    const firstClient = await dbFor().table('clients').first<{ client_id: string; client_name: string }>('client_id', 'client_name');
    authorizedClientId = firstClient!.client_id;

    excludedClientId = randomUUID();
    await dbFor().table('clients').insert({
      tenant: holder.tenant,
      client_id: excludedClientId,
      client_name: 'Restricted Client',
    });

    contactId = randomUUID();
    await dbFor().table('contacts').insert({
      tenant: holder.tenant,
      contact_name_id: contactId,
      client_id: authorizedClientId,
      full_name: 'Clara Contact',
      contact_kind: 'person',
      email: `clara-${contactId.slice(0, 6)}@example.invalid`,
    });

    locationId = randomUUID();
    await dbFor().table('client_locations').insert({
      tenant: holder.tenant,
      location_id: locationId,
      client_id: authorizedClientId,
      location_name: 'Main Conference Room',
      address_line1: '100 Main St',
      city: 'Seattle',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });

    holderAssetId = await seedAsset(holder.tenant, authorizedClientId, 'Host Workstation 9000');

    const otherTenantClient = await dbFor(holder.otherTenant).table('clients').first<{ client_id: string }>('client_id');
    otherTenantAssetId = await seedAsset(holder.otherTenant, otherTenantClient!.client_id, 'Other Tenant Laptop');

    // Narrow read scope to authorizedClientId only
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    await dbFor().table('authorization_bundles').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      bundle_key: `asset-checkout-read-s13-${bundleId.slice(0, 8)}`,
      name: 'S13 Scoped Reader',
      is_system: false,
      status: 'active',
    });
    await dbFor().table('authorization_bundle_revisions').insert({
      tenant: holder.tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await dbFor().table('authorization_bundles')
      .where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await dbFor().table('authorization_bundle_rules').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      revision_id: revisionId,
      resource_type: 'asset',
      action: 'read',
      template_key: 'selected_clients',
      effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [authorizedClientId] }),
      position: 0,
    });
    await dbFor().table('authorization_bundle_assignments').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: holder.userId,
      status: 'active',
    });
  }, 180_000);

  beforeEach(() => {
    holder.coarseRead = true;
  });

  afterAll(async () => {
    await holder.knex?.destroy();
  }, 180_000);

  it('resolves holder & actor display names across all 5 holder kinds, orders newest-first, and derives is_overdue', async () => {
    const targetAssetId = await seedAsset(holder.tenant, authorizedClientId, 'Docking Station S13');

    // 1. Contact checkout (past due, then closed -> is_overdue must be false)
    const c1 = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: targetAssetId },
      { kind: 'contact', id: contactId },
      {
        actorUserId: holder.userId,
        source: 'manual',
        checkedOutAt: '2026-01-01T10:00:00.000Z',
        expectedCheckinAt: '2026-01-05T00:00:00.000Z',
        note: 'First stay to contact',
      }
    );
    await checkIn(holder.knex, holder.tenant, c1.checkout.checkout_id, {
      actorUserId: holder.otherActorId,
      checkedInAt: '2026-01-06T12:00:00.000Z',
      note: 'Returned by contact',
    });

    // 2. Location checkout (closed)
    const c2 = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: targetAssetId },
      { kind: 'location', id: locationId },
      {
        actorUserId: holder.userId,
        source: 'manual',
        checkedOutAt: '2026-02-01T10:00:00.000Z',
      }
    );
    await checkIn(holder.knex, holder.tenant, c2.checkout.checkout_id, {
      actorUserId: holder.userId,
      checkedInAt: '2026-02-02T10:00:00.000Z',
    });

    // 3. Asset holder checkout (closed)
    const c3 = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: targetAssetId },
      { kind: 'asset', id: holderAssetId },
      {
        actorUserId: holder.userId,
        source: 'manual',
        checkedOutAt: '2026-03-01T10:00:00.000Z',
      }
    );
    await checkIn(holder.knex, holder.tenant, c3.checkout.checkout_id, {
      actorUserId: holder.userId,
      checkedInAt: '2026-03-02T10:00:00.000Z',
    });

    // 4. Client holder checkout (closed)
    const c4 = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: targetAssetId },
      { kind: 'client', id: authorizedClientId },
      {
        actorUserId: holder.userId,
        source: 'import',
        checkedOutAt: '2026-04-01T10:00:00.000Z',
      }
    );
    await checkIn(holder.knex, holder.tenant, c4.checkout.checkout_id, {
      actorUserId: holder.userId,
      checkedInAt: '2026-04-02T10:00:00.000Z',
    });

    // 5. User holder checkout (currently OPEN and overdue)
    const c5 = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: targetAssetId },
      { kind: 'user', id: holder.otherActorId },
      {
        actorUserId: holder.userId,
        source: 'manual',
        checkedOutAt: '2026-05-01T10:00:00.000Z',
        expectedCheckinAt: '2026-05-05T00:00:00.000Z',
        note: 'Loaned to technician',
      }
    );

    const result = await getAssetCheckouts(targetAssetId);
    expect(result).not.toHaveProperty('actionError');
    expect(result).not.toHaveProperty('permissionError');

    const data = result as { open_checkout: any; checkouts: any[] };
    expect(data.checkouts).toHaveLength(5);

    // Newest first ordering
    expect(data.checkouts.map((r) => r.checkout_id)).toEqual([
      c5.checkout.checkout_id,
      c4.checkout.checkout_id,
      c3.checkout.checkout_id,
      c2.checkout.checkout_id,
      c1.checkout.checkout_id,
    ]);

    // Open checkout matches newest open stay and is overdue
    expect(data.open_checkout).toMatchObject({
      checkout_id: c5.checkout.checkout_id,
      holder_kind: 'user',
      holder_id: holder.otherActorId,
      holder_name: 'Bob Checker',
      holder_client_id: null,
      checked_out_by_name: 'Alice Reader',
      checked_in_by_name: null,
      checkout_note: 'Loaned to technician',
      state: 'open',
      is_overdue: true,
    });

    // Client holder resolved
    expect(data.checkouts[1]).toMatchObject({
      holder_kind: 'client',
      holder_client_id: authorizedClientId,
      is_overdue: false,
    });
    expect(data.checkouts[1].holder_name).toBeTruthy();
    expect(data.checkouts[1].holder_name).not.toBe(authorizedClientId);

    // Asset holder resolved
    expect(data.checkouts[2]).toMatchObject({
      holder_kind: 'asset',
      holder_name: 'Host Workstation 9000',
      holder_client_id: authorizedClientId,
    });

    // Location holder resolved
    expect(data.checkouts[3]).toMatchObject({
      holder_kind: 'location',
      holder_name: 'Main Conference Room',
      holder_client_id: authorizedClientId,
    });

    // Contact holder resolved + closed past-due is NOT overdue
    expect(data.checkouts[4]).toMatchObject({
      holder_kind: 'contact',
      holder_name: 'Clara Contact',
      holder_client_id: authorizedClientId,
      checked_out_by_name: 'Alice Reader',
      checked_in_by_name: 'Bob Checker',
      checkout_note: 'First stay to contact',
      checkin_note: 'Returned by contact',
      is_overdue: false,
    });
  });

  it('refuses getAssetCheckouts without coarse asset:read permission', async () => {
    const targetAssetId = await seedAsset(holder.tenant, authorizedClientId, 'Permission Check Asset');
    holder.coarseRead = false;

    const result = await getAssetCheckouts(targetAssetId);
    expect(result).toHaveProperty('permissionError');
  });

  it('fails closed as AssetActionError for assets outside record-level read scope or in another tenant', async () => {
    const excludedAssetId = await seedAsset(holder.tenant, excludedClientId, 'Restricted Client Asset');

    const excludedResult = await getAssetCheckouts(excludedAssetId);
    expect(excludedResult).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });

    const crossTenantResult = await getAssetCheckouts(otherTenantAssetId);
    expect(crossTenantResult).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
  });
});
