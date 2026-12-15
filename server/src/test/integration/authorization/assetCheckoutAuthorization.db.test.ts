/**
 * Plan 2026-11-09-asset-checkout-parity — S4 (F072 / T010).
 *
 * Real-Postgres + real authorization kernel DB test for `assignAssetContact`,
 * `checkOutAsset`, and `checkInAsset`:
 * - Refused without coarse `asset:update` permission (returns `permissionError`,
 *   zero DB writes).
 * - Refused when user has coarse `asset:update` AND record-level `asset:read`,
 *   but is outside record-level `asset:update` scope (`read = selected_clients`,
 *   `update = same_team`) — returns `permissionError`, zero DB writes.
 * - Refused (fails closed as not found) when asset is outside record-level
 *   `asset:read` scope — zero DB writes.
 * - Refused (fails closed as holder not found) when `checkOutAsset` targets an
 *   unreadable holder asset — zero DB writes.
 * - Succeeds when user has coarse `asset:update` + record-level `asset:update` scope.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { checkOut, getOpenAssetCheckout } from '@alga-psa/shared/models/assetCheckoutModel';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

const holder = vi.hoisted(() => ({
  knex: undefined as unknown as Knex,
  tenant: '',
  userId: '',
  coarseUpdate: true,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      fn({ user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' }, { tenant: holder.tenant }, ...args),
    hasPermission: async (_user: unknown, _resource: string, action: string) =>
      action === 'update' ? holder.coarseUpdate : true,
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
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
}));

import { assignAssetContact } from '../../../../../packages/assets/src/actions/assetAssignmentActions';
import { checkInAsset, checkOutAsset } from '../../../../../packages/assets/src/actions/assetCheckoutActions';

const database = (tenant = holder.tenant) => tenantDb(holder.knex, tenant);

describe('T010 — asset checkout and check-in record-level update authorization (F072)', () => {
  let authorizedClientId: string;
  let excludedClientId: string;
  let teamId: string;
  let contactId: string;
  let excludedContactId: string;

  async function seedAsset(name: string, clientId = authorizedClientId, onTeam = false): Promise<string> {
    const assetId = randomUUID();
    await insertTestAssets(holder.knex, {
      tenant: holder.tenant,
      asset_id: assetId,
      asset_type: 'unknown',
      client_id: clientId,
      asset_tag: `T010-${assetId.slice(0, 8)}`,
      name,
      serial_number: `S-${assetId.slice(0, 8)}`,
      status: 'active',
      location: '',
      location_id: null,
      contact_name_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    if (onTeam) {
      await database().table('asset_associations').insert({
        tenant: holder.tenant,
        asset_id: assetId,
        entity_type: 'team',
        entity_id: teamId,
        created_by: holder.userId,
      });
    }
    return assetId;
  }

  async function installNarrowingPolicy(): Promise<void> {
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    await database().table('authorization_bundles').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      bundle_key: `asset-checkout-t010-${bundleId.slice(0, 8)}`,
      name: 'Checkout Restricted Operator',
      is_system: false,
      status: 'active',
    });
    await database().table('authorization_bundle_revisions').insert({
      tenant: holder.tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await database().table('authorization_bundles')
      .where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await database().table('authorization_bundle_rules').insert([
      {
        tenant: holder.tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'asset',
        action: 'read',
        template_key: 'selected_clients',
        effect: 'narrow',
        config: JSON.stringify({ selectedClientIds: [authorizedClientId] }),
        position: 0,
      },
      {
        tenant: holder.tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'asset',
        action: 'update',
        template_key: 'same_team',
        effect: 'narrow',
        config: '{}',
        position: 1,
      },
    ]);
    await database().table('authorization_bundle_assignments').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: holder.userId,
      status: 'active',
    });
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    holder.knex = knexLib({
      client: 'pg',
      connection: getInventoryTestDatabaseConnection(),
      pool: { min: 1, max: 4 },
    });
    holder.tenant = await createInventoryTestTenant(holder.knex);
    holder.userId = randomUUID();
    await database().table('users').insert({
      tenant: holder.tenant,
      user_id: holder.userId,
      username: `t010-${holder.userId.slice(0, 8)}`,
      email: `t010-${holder.userId.slice(0, 8)}@example.invalid`,
      hashed_password: 'not-a-login-credential',
      user_type: 'internal',
      first_name: 'Scoped',
      last_name: 'Tech',
    });

    authorizedClientId = (await database().table('clients').first('client_id')).client_id;
    excludedClientId = randomUUID();
    await database().table('clients').insert({
      tenant: holder.tenant,
      client_id: excludedClientId,
      client_name: 'Excluded Client',
    });

    teamId = randomUUID();
    await database().table('teams').insert({
      tenant: holder.tenant,
      team_id: teamId,
      team_name: 'Authorized Asset Team',
      manager_id: holder.userId,
    });
    await database().table('team_members').insert({
      tenant: holder.tenant,
      team_id: teamId,
      user_id: holder.userId,
    });

    contactId = randomUUID();
    excludedContactId = randomUUID();
    await database().table('contacts').insert([
      {
        tenant: holder.tenant,
        contact_name_id: contactId,
        client_id: authorizedClientId,
        full_name: 'Allowed Contact',
        contact_kind: 'person',
        email: `allowed-${contactId.slice(0, 6)}@example.invalid`,
      },
      {
        tenant: holder.tenant,
        contact_name_id: excludedContactId,
        client_id: excludedClientId,
        full_name: 'Excluded Contact',
        contact_kind: 'person',
        email: `excluded-${excludedContactId.slice(0, 6)}@example.invalid`,
      },
    ]);

    await installNarrowingPolicy();
  }, 180_000);

  beforeEach(() => {
    holder.coarseUpdate = true;
  });

  afterAll(async () => {
    await holder.knex?.destroy();
  }, 180_000);

  it('refuses assignAssetContact, checkOutAsset, and checkInAsset without coarse asset:update and leaves DB untouched', async () => {
    const assetId = await seedAsset('Coarse Denied Asset', authorizedClientId, true);
    const existing = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: assetId },
      { kind: 'contact', id: contactId },
      { actorUserId: holder.userId, source: 'system' },
    );

    holder.coarseUpdate = false;

    expect(await assignAssetContact(assetId, null)).toHaveProperty('permissionError');
    expect(await checkOutAsset(assetId, { kind: 'contact', id: contactId }, { transfer: true })).toHaveProperty('permissionError');
    expect(await checkInAsset(existing.checkout.checkout_id)).toHaveProperty('permissionError');

    expect(await getOpenAssetCheckout(holder.knex, holder.tenant, assetId)).toMatchObject({
      checkout_id: existing.checkout.checkout_id,
      state: 'open',
    });
  });

  it('refuses assignAssetContact, checkOutAsset, and checkInAsset when asset is readable (selected client) but outside record-level update scope (not on team)', async () => {
    const readOnlyAsset = await seedAsset('Readable Not Updatable', authorizedClientId, false);

    // assignAssetContact and checkOutAsset must be refused with permissionError
    expect(await assignAssetContact(readOnlyAsset, contactId)).toMatchObject({
      permissionError: expect.stringContaining('Cannot update assets'),
    });
    expect(await checkOutAsset(readOnlyAsset, { kind: 'contact', id: contactId })).toMatchObject({
      permissionError: expect.stringContaining('Cannot update assets'),
    });

    expect(await database().table('checkouts').where({ item_id: readOnlyAsset })).toHaveLength(0);
    expect(await database().table('asset_assignments').where({ asset_id: readOnlyAsset })).toHaveLength(0);
    expect((await database().table('assets').where({ asset_id: readOnlyAsset }).first()).contact_name_id).toBeNull();

    // Seed an open checkout directly via engine, then verify checkInAsset refuses with permissionError
    const seeded = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: readOnlyAsset },
      { kind: 'contact', id: contactId },
      { actorUserId: holder.userId, source: 'system' },
    );

    expect(await checkInAsset(seeded.checkout.checkout_id)).toMatchObject({
      permissionError: expect.stringContaining('Cannot update assets'),
    });
    expect(await getOpenAssetCheckout(holder.knex, holder.tenant, readOnlyAsset)).toMatchObject({
      checkout_id: seeded.checkout.checkout_id,
      state: 'open',
    });
  });

  it('conceals assets outside record-level read scope (excluded client) and blocks probing unreadable holder assets', async () => {
    const excludedAsset = await seedAsset('Excluded Client Asset', excludedClientId, true);
    const inScopeAsset = await seedAsset('In Scope Asset', authorizedClientId, true);

    expect(await assignAssetContact(excludedAsset, excludedContactId)).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(await checkOutAsset(excludedAsset, { kind: 'contact', id: excludedContactId })).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(await checkOutAsset(inScopeAsset, { kind: 'asset', id: excludedAsset })).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });

    const seeded = await checkOut(
      holder.knex,
      holder.tenant,
      { kind: 'asset', id: excludedAsset },
      { kind: 'contact', id: excludedContactId },
      { actorUserId: holder.userId, source: 'system' },
    );
    expect(await checkInAsset(seeded.checkout.checkout_id)).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(await getOpenAssetCheckout(holder.knex, holder.tenant, excludedAsset)).toMatchObject({
      checkout_id: seeded.checkout.checkout_id,
      state: 'open',
    });
    expect(await getOpenAssetCheckout(holder.knex, holder.tenant, inScopeAsset)).toBeNull();
  });

  it('permits assignAssetContact, checkOutAsset, and checkInAsset when asset is inside record-level update scope', async () => {
    const allowedAsset = await seedAsset('Team Asset', authorizedClientId, true);

    const assigned = await assignAssetContact(allowedAsset, contactId);
    expect(assigned).toEqual({ contact_name_id: contactId, contact_name: 'Allowed Contact' });
    const firstOpen = await getOpenAssetCheckout(holder.knex, holder.tenant, allowedAsset);
    expect(firstOpen).toMatchObject({ holder_kind: 'contact', holder_id: contactId, state: 'open' });

    const checkedIn = await checkInAsset(firstOpen!.checkout_id, { note: 'Returned in scope' }) as any;
    expect(checkedIn.checkout).toMatchObject({ checkout_id: firstOpen!.checkout_id, state: 'closed' });
    expect(await getOpenAssetCheckout(holder.knex, holder.tenant, allowedAsset)).toBeNull();

    const checkedOut = await checkOutAsset(allowedAsset, { kind: 'contact', id: contactId }, { note: 'Re-issued' }) as any;
    expect(checkedOut.checkout).toMatchObject({
      item_id: allowedAsset,
      holder_kind: 'contact',
      holder_id: contactId,
      state: 'open',
    });
  });
});
