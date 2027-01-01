/**
 * Plan 2026-11-09-asset-checkout-parity — S22 (F086 / F087).
 *
 * Real-Postgres + real authorization kernel DB integration test covering:
 * - Creating an MSP-owned asset via `createAsset` (both omitting `client_id` and passing
 *   the tenant's own client) stores `client_id = tenant_companies.is_default` and `ownership = 'msp'`.
 * - Rejecting MSP-owned asset creation with a mismatched customer `client_id`, and rejecting
 *   cleanly when a tenant has no active default company in `tenant_companies`.
 * - Preserving MSP ownership invariants on `updateAsset` (switching to `'msp'` moves to own
 *   company; attempting to move an `'msp'` asset to a customer client is rejected).
 * - Checking an MSP-owned asset out to an MSP user, atomically transferring (`transfer: true`)
 *   to another client's contact, checking out to a cross-client location, and checking out to
 *   a `client` holder through `checkOutAsset`, verifying persisted ledger stays and resolved
 *   display names / `holder_client_id` in `getAssetCheckouts`.
 * - Enforcing record-level `asset:read` scope on cross-client `client`, `contact`, and `location`
 *   holders so restricted users cannot probe unreadable clients.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const holder = vi.hoisted(() => ({
  knex: undefined as unknown as Knex,
  tenant: '',
  userId: '',
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      fn(
        { user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' },
        { tenant: holder.tenant },
        ...args
      ),
    hasPermission: async () => true,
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

import { createAsset, updateAsset } from '../../../../packages/assets/src/actions/assetActions';
import { checkOutAsset, getAssetCheckouts } from '../../../../packages/assets/src/actions/assetCheckoutActions';
import { isAssetActionError } from '../../../../packages/assets/src/actions/assetActionErrors';
import {
  ASSET_MSP_CLIENT_MISMATCH_MESSAGE,
  ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE,
} from '../../../../packages/assets/src/lib/assetValidationMessages';

const database = (tenant = holder.tenant) => tenantDb(holder.knex, tenant);

describe('S22 — MSP-owned asset invariants, cross-client loaner checkout/transfer, and holder authz (F086/F087)', () => {
  let baseAdminUserId: string;
  let ownMspClientId: string;
  let authorizedClientId: string;
  let excludedClientId: string;
  let mspStaffUserId: string;
  let authorizedContactId: string;
  let authorizedLocationId: string;
  let excludedContactId: string;
  let excludedLocationId: string;
  let tenantWithoutCompany: string;
  let tenantWithoutCompanyUserId: string;

  async function installSelectedClientReadScope(
    targetUserId: string,
    allowedClientIds: string[]
  ): Promise<void> {
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    await database().table('authorization_bundles').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      bundle_key: `s22-scope-${bundleId.slice(0, 8)}`,
      name: `S22 Selected Clients Scope ${bundleId.slice(0, 8)}`,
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
    await database()
      .table('authorization_bundles')
      .where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await database().table('authorization_bundle_rules').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      revision_id: revisionId,
      resource_type: 'asset',
      action: 'read',
      template_key: 'selected_clients',
      effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: allowedClientIds }),
      position: 0,
    });
    await database().table('authorization_bundle_assignments').insert({
      tenant: holder.tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: targetUserId,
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
    const baseUser = await database().table('users').first<{ user_id: string }>('user_id');
    baseAdminUserId = baseUser!.user_id;
    holder.userId = baseAdminUserId;

    // Seed an active MSP staff user to serve as a checkout user holder
    mspStaffUserId = randomUUID();
    await database().table('users').insert({
      tenant: holder.tenant,
      user_id: mspStaffUserId,
      username: `s22-staff-${mspStaffUserId.slice(0, 8)}`,
      email: `s22-staff-${mspStaffUserId.slice(0, 8)}@example.invalid`,
      hashed_password: 'not-a-login-credential',
      user_type: 'internal',
      is_inactive: false,
      first_name: 'Morgan',
      last_name: 'FieldTech',
    });

    // Seed tenant's own MSP client + tenant_companies.is_default = true
    ownMspClientId = randomUUID();
    await database().table('clients').insert({
      tenant: holder.tenant,
      client_id: ownMspClientId,
      client_name: 'Nine Minds Internal MSP',
      billing_cycle: 'monthly',
      billing_email: `own-${holder.tenant}@example.invalid`,
    });
    await database().table('tenant_companies').insert({
      tenant: holder.tenant,
      client_id: ownMspClientId,
      is_default: true,
    });

    // Authorized customer client with contact & active location
    authorizedClientId = (await database().table('clients').whereNot({ client_id: ownMspClientId }).first<{ client_id: string }>('client_id'))!.client_id;
    await database()
      .table('clients')
      .where({ client_id: authorizedClientId })
      .update({ client_name: 'Acme Borrower Corp' });

    authorizedContactId = randomUUID();
    await database().table('contacts').insert({
      tenant: holder.tenant,
      contact_name_id: authorizedContactId,
      client_id: authorizedClientId,
      full_name: 'Dana Borrower',
      email: `dana-${authorizedContactId.slice(0, 8)}@example.invalid`,
      contact_kind: 'person',
      is_inactive: false,
    });

    authorizedLocationId = randomUUID();
    await database().table('client_locations').insert({
      tenant: holder.tenant,
      location_id: authorizedLocationId,
      client_id: authorizedClientId,
      location_name: 'Acme Downtown Suite',
      address_line1: '100 Main St',
      city: 'Seattle',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
      is_default: true,
    });

    // Excluded customer client with contact & active location
    excludedClientId = randomUUID();
    await database().table('clients').insert({
      tenant: holder.tenant,
      client_id: excludedClientId,
      client_name: 'Secret Excluded Corp',
      billing_cycle: 'monthly',
      billing_email: `excluded-${holder.tenant}@example.invalid`,
    });

    excludedContactId = randomUUID();
    await database().table('contacts').insert({
      tenant: holder.tenant,
      contact_name_id: excludedContactId,
      client_id: excludedClientId,
      full_name: 'Eve Excluded',
      email: `eve-${excludedContactId.slice(0, 8)}@example.invalid`,
      contact_kind: 'person',
      is_inactive: false,
    });

    excludedLocationId = randomUUID();
    await database().table('client_locations').insert({
      tenant: holder.tenant,
      location_id: excludedLocationId,
      client_id: excludedClientId,
      location_name: 'Secret Vault Room',
      address_line1: '200 Vault Way',
      city: 'Tacoma',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
      is_default: true,
    });

    // Second tenant without any tenant_companies.is_default row
    tenantWithoutCompany = await createInventoryTestTenant(holder.knex);
    const otherUser = await database(tenantWithoutCompany).table('users').first<{ user_id: string }>('user_id');
    tenantWithoutCompanyUserId = otherUser!.user_id;
  });

  beforeEach(async () => {
    holder.userId = baseAdminUserId;
  });

  afterAll(async () => {
    await holder.knex?.destroy();
  });

  it('creates MSP-owned assets on tenant_companies.is_default, rejects mismatched customer client, and errors if default company is missing', async () => {
    // Omitting client_id with ownership: 'msp' resolves tenant_companies.is_default
    const createdWithoutClient = await createAsset({
      asset_type: 'workstation',
      name: 'MSP Loaner Pool #1',
      status: 'active',
      ownership: 'msp',
    });
    expect(isAssetActionError(createdWithoutClient)).toBe(false);
    const asset1 = createdWithoutClient as { asset_id: string; client_id: string; ownership?: string };
    expect(asset1.client_id).toBe(ownMspClientId);
    expect(asset1.ownership).toBe('msp');

    const persisted1 = await database()
      .table('assets')
      .where({ asset_id: asset1.asset_id })
      .first<{ client_id: string; ownership: string }>('client_id', 'ownership');
    expect(persisted1).toEqual({ client_id: ownMspClientId, ownership: 'msp' });

    // Explicitly passing a customer client_id for ownership: 'msp' is rejected
    const mismatched = await createAsset({
      asset_type: 'workstation',
      client_id: authorizedClientId,
      name: 'Invalid Customer MSP Asset',
      status: 'active',
      ownership: 'msp',
    });
    expect(isAssetActionError(mismatched)).toBe(true);
    expect((mismatched as { actionError?: string }).actionError).toContain(ASSET_MSP_CLIENT_MISMATCH_MESSAGE);

    // Tenant without tenant_companies.is_default fails cleanly (never falls back to a customer client)
    const savedTenant = holder.tenant;
    const savedUser = holder.userId;
    try {
      holder.tenant = tenantWithoutCompany;
      holder.userId = tenantWithoutCompanyUserId;
      const missingCompany = await createAsset({
        asset_type: 'workstation',
        name: 'Orphan MSP Asset',
        status: 'active',
        ownership: 'msp',
      });
      expect(isAssetActionError(missingCompany)).toBe(true);
      expect((missingCompany as { actionError?: string }).actionError).toContain(
        ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE
      );
    } finally {
      holder.tenant = savedTenant;
      holder.userId = savedUser;
    }
  });

  it('preserves MSP ownership invariants on updateAsset', async () => {
    // Create a client-owned asset on customer client
    const created = await createAsset({
      asset_type: 'workstation',
      client_id: authorizedClientId,
      name: 'Convertible Laptop',
      status: 'active',
      ownership: 'client',
    });
    expect(isAssetActionError(created)).toBe(false);
    const assetId = (created as { asset_id: string }).asset_id;

    // Switching ownership to 'msp' without client_id moves it onto the tenant's own default client
    const switched = await updateAsset(assetId, { ownership: 'msp' });
    expect(isAssetActionError(switched)).toBe(false);
    expect((switched as { client_id: string; ownership?: string }).client_id).toBe(ownMspClientId);
    expect((switched as { ownership?: string }).ownership).toBe('msp');

    // Trying to move an MSP-owned asset onto a customer client is rejected
    const badMove = await updateAsset(assetId, { client_id: authorizedClientId });
    expect(isAssetActionError(badMove)).toBe(true);
    expect((badMove as { actionError?: string }).actionError).toContain(ASSET_MSP_CLIENT_MISMATCH_MESSAGE);
  });

  it('denies switching a client-owned asset to ownership=msp when caller is not authorized on the tenant own client', async () => {
    const created = await createAsset({
      asset_type: 'workstation',
      client_id: authorizedClientId,
      name: 'Client-Scoped Laptop',
      status: 'active',
      ownership: 'client',
    });
    expect(isAssetActionError(created)).toBe(false);
    const assetId = (created as { asset_id: string }).asset_id;

    // Create a user whose asset:read scope covers authorizedClientId ONLY (excluding ownMspClientId)
    const clientOnlyUserId = randomUUID();
    await database().table('users').insert({
      tenant: holder.tenant,
      user_id: clientOnlyUserId,
      username: `s22-client-only-${clientOnlyUserId.slice(0, 8)}`,
      email: `s22-client-only-${clientOnlyUserId.slice(0, 8)}@example.invalid`,
      hashed_password: 'not-a-login-credential',
      user_type: 'internal',
      is_inactive: false,
      first_name: 'Client',
      last_name: 'Scoped',
    });
    await installSelectedClientReadScope(clientOnlyUserId, [authorizedClientId]);

    holder.userId = clientOnlyUserId;
    try {
      const deniedSwitch = await updateAsset(assetId, { ownership: 'msp' });
      expect(isAssetActionError(deniedSwitch)).toBe(true);
      expect((deniedSwitch as { permissionError?: string }).permissionError).toMatch(/permission denied/i);

      const persisted = await database()
        .table('assets')
        .where({ asset_id: assetId })
        .first<{ client_id: string; ownership: string }>('client_id', 'ownership');
      expect(persisted).toEqual({ client_id: authorizedClientId, ownership: 'client' });
    } finally {
      holder.userId = baseAdminUserId;
    }
  });

  it('checks out MSP-owned asset to MSP user, transfers atomically to another client contact, and checks out to client holder with resolved display names', async () => {
    const created = await createAsset({
      asset_type: 'workstation',
      client_id: ownMspClientId,
      name: 'ThinkPad Loaner S22',
      status: 'active',
      ownership: 'msp',
    });
    expect(isAssetActionError(created)).toBe(false);
    const assetId = (created as { asset_id: string }).asset_id;

    // 1. Check out to MSP user
    const userOut = await checkOutAsset(
      assetId,
      { kind: 'user', id: mspStaffUserId },
      { note: 'Issued to field tech', source: 'manual' }
    );
    expect(isAssetActionError(userOut)).toBe(false);

    // 2. Atomic transfer to another client's contact
    const contactTransfer = await checkOutAsset(
      assetId,
      { kind: 'contact', id: authorizedContactId },
      { note: 'Loaned to Acme contact', source: 'manual', transfer: true }
    );
    expect(isAssetActionError(contactTransfer)).toBe(false);
    expect((contactTransfer as { previousCheckout: { holder_kind: string } | null }).previousCheckout?.holder_kind).toBe('user');

    // Verify assets.client_id stayed on ownMspClientId while holder_kind/holder_id updated
    const assetAfterTransfer = await database()
      .table('assets')
      .where({ asset_id: assetId })
      .first<{ client_id: string; holder_kind: string; holder_id: string }>(
        'client_id',
        'holder_kind',
        'holder_id'
      );
    expect(assetAfterTransfer).toEqual({
      client_id: ownMspClientId,
      holder_kind: 'contact',
      holder_id: authorizedContactId,
    });

    // 3. Atomic transfer to a cross-client `client` holder
    const clientTransfer = await checkOutAsset(
      assetId,
      { kind: 'client', id: authorizedClientId },
      { note: 'Lent to Acme company pool', source: 'manual', transfer: true }
    );
    expect(isAssetActionError(clientTransfer)).toBe(false);

    // 4. Verify getAssetCheckouts resolves all 3 stays with display names & holder_client_id
    const ledger = await getAssetCheckouts(assetId);
    expect(isAssetActionError(ledger)).toBe(false);
    const result = ledger as {
      open_checkout: {
        holder_kind: string;
        holder_id: string;
        holder_name: string | null;
        holder_client_id: string | null;
      } | null;
      checkouts: Array<{
        holder_kind: string;
        holder_id: string;
        holder_name: string | null;
        holder_client_id: string | null;
        state: string;
      }>;
    };

    expect(result.open_checkout).toMatchObject({
      holder_kind: 'client',
      holder_id: authorizedClientId,
      holder_name: 'Acme Borrower Corp',
      holder_client_id: authorizedClientId,
    });
    expect(result.checkouts).toHaveLength(3);

    const byKind = Object.fromEntries(result.checkouts.map((row) => [row.holder_kind, row]));
    expect(byKind.client).toMatchObject({
      state: 'open',
      holder_name: 'Acme Borrower Corp',
      holder_client_id: authorizedClientId,
    });
    expect(byKind.contact).toMatchObject({
      state: 'closed',
      holder_name: 'Dana Borrower',
      holder_client_id: authorizedClientId,
    });
    expect(byKind.user).toMatchObject({
      state: 'closed',
      holder_name: 'Morgan FieldTech',
      holder_client_id: null,
    });
  });

  it('enforces read-scope authorization on cross-client client, contact, and location holders', async () => {
    const created = await createAsset({
      asset_type: 'workstation',
      client_id: ownMspClientId,
      name: 'Scoped Loaner S22',
      status: 'active',
      ownership: 'msp',
    });
    expect(isAssetActionError(created)).toBe(false);
    const assetId = (created as { asset_id: string }).asset_id;

    // Create a restricted internal user who can read ownMspClientId + authorizedClientId, NOT excludedClientId
    const restrictedUserId = randomUUID();
    await database().table('users').insert({
      tenant: holder.tenant,
      user_id: restrictedUserId,
      username: `s22-scoped-${restrictedUserId.slice(0, 8)}`,
      email: `s22-scoped-${restrictedUserId.slice(0, 8)}@example.invalid`,
      hashed_password: 'not-a-login-credential',
      user_type: 'internal',
      is_inactive: false,
      first_name: 'Scoped',
      last_name: 'Tech',
    });
    await installSelectedClientReadScope(restrictedUserId, [ownMspClientId, authorizedClientId]);

    holder.userId = restrictedUserId;

    // Excluded client / contact / location holders all fail closed as holder_not_found with zero ledger writes
    for (const badHolder of [
      { kind: 'client' as const, id: excludedClientId },
      { kind: 'contact' as const, id: excludedContactId },
      { kind: 'location' as const, id: excludedLocationId },
    ]) {
      const denied = await checkOutAsset(assetId, badHolder, { source: 'manual' });
      expect(isAssetActionError(denied)).toBe(true);
      expect((denied as { actionError?: string }).actionError).toContain('Selected holder was not found');
    }

    const countAfterDenied = await database()
      .table('checkouts')
      .where({ item_kind: 'asset', item_id: assetId })
      .count<{ count: string }>('* as count')
      .first();
    expect(Number(countAfterDenied?.count ?? 0)).toBe(0);

    // Authorized cross-client location, contact, and client holders all succeed
    const locOut = await checkOutAsset(
      assetId,
      { kind: 'location', id: authorizedLocationId },
      { source: 'manual' }
    );
    expect(isAssetActionError(locOut)).toBe(false);

    const contactOut = await checkOutAsset(
      assetId,
      { kind: 'contact', id: authorizedContactId },
      { source: 'manual', transfer: true }
    );
    expect(isAssetActionError(contactOut)).toBe(false);

    const clientOut = await checkOutAsset(
      assetId,
      { kind: 'client', id: authorizedClientId },
      { source: 'manual', transfer: true }
    );
    expect(isAssetActionError(clientOut)).toBe(false);
  });
  it('S25 A12 / F092: an MSP-owned asset checks out to a contractor contact of the tenant own company, holder kind contact, no user account needed', async () => {
    const contractorContactId = randomUUID();
    await database().table('contacts').insert({
      tenant: holder.tenant,
      contact_name_id: contractorContactId,
      client_id: ownMspClientId,
      full_name: 'Casey Contractor',
      email: `casey-${contractorContactId.slice(0, 8)}@example.invalid`,
      contact_kind: 'person',
      is_inactive: false,
    });
    expect(
      await database().table('users').where({ email: `casey-${contractorContactId.slice(0, 8)}@example.invalid` }).first()
    ).toBeUndefined();

    const created = await createAsset({
      asset_type: 'workstation',
      client_id: ownMspClientId,
      name: 'Contractor Loaner S25',
      status: 'active',
      ownership: 'msp',
    });
    expect(isAssetActionError(created)).toBe(false);
    const assetId = (created as { asset_id: string }).asset_id;

    const out = await checkOutAsset(
      assetId,
      { kind: 'contact', id: contractorContactId },
      { note: 'Contract engagement', source: 'manual' }
    );
    expect(isAssetActionError(out)).toBe(false);

    const ledger = (await getAssetCheckouts(assetId)) as {
      open_checkout: { state: string; holder_kind: string; holder_id: string; holder_name: string | null; holder_client_id: string | null } | null;
      viewer?: { user_id: string; can_approve: boolean; strict_custody: boolean };
    };
    expect(ledger.open_checkout).toMatchObject({
      state: 'open',
      holder_kind: 'contact',
      holder_id: contractorContactId,
      holder_name: 'Casey Contractor',
      holder_client_id: ownMspClientId,
    });
    // S25: the viewer block is derived from the session, never from the client.
    expect(ledger.viewer).toEqual({ user_id: baseAdminUserId, can_approve: true, strict_custody: false });

    const asset = await database()
      .table('assets')
      .where({ asset_id: assetId })
      .first<{ client_id: string; holder_kind: string; holder_id: string }>('client_id', 'holder_kind', 'holder_id');
    expect(asset).toEqual({ client_id: ownMspClientId, holder_kind: 'contact', holder_id: contractorContactId });
  });
});
