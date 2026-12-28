/**
 * Plan 2026-11-09-asset-checkout-parity — S4 (F011, F026 / T007).
 *
 * Real-Postgres integration coverage verifying that every existing asset
 * assignment caller routes through the checkout engine (`checkouts` ledger +
 * `assets.{holder_kind,holder_id,contact_name_id,status}` + compatibility mirror
 * in `asset_assignments`) with the right `source`, preserves `assets.status` on
 * legacy unassign, and does not clobber backfilled non-contact checkouts.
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
let updateAsset: typeof import('@alga-psa/assets/actions/assetActions').updateAsset;
let bulkUpdateAssets: typeof import('@alga-psa/assets/actions/assetActions').bulkUpdateAssets;
let assignAssetContact: typeof import('@alga-psa/assets/actions/assetAssignmentActions').assignAssetContact;
let assetActionErrorFrom: typeof import('@alga-psa/assets/actions/assetActionErrors').assetActionErrorFrom;
let createGroup: typeof import('@alga-psa/assets/lib/assetGroups').createGroup;
let addAssetsToGroupRows: typeof import('@alga-psa/assets/lib/assetGroups').addAssetsToGroupRows;
let setGroupOwner: typeof import('@alga-psa/assets/lib/assetGroups').setGroupOwner;
let updateGroupRow: typeof import('@alga-psa/assets/lib/assetGroups').updateGroupRow;
let executeClientMerge: typeof import('@alga-psa/clients/lib/clientMergeEngine').executeClientMerge;
let setAssetAssignee: typeof import('@alga-psa/shared/models/assetAssignmentModel').setAssetAssignee;
let checkOut: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkOut;
let getOpenAssetCheckout: typeof import('@alga-psa/shared/models/assetCheckoutModel').getOpenAssetCheckout;
let clearContactLinksBeforeDelete: typeof import('@alga-psa/shared/models/contactModel').clearContactLinksBeforeDelete;
let applyRmmSignedInUserAssignment: typeof import('@alga-psa/shared/rmm/autoAssignFromSignedInUser').applyRmmSignedInUserAssignment;
let mapSignedInUserToContact: typeof import('@alga-psa/shared/rmm/signedInUserMappings').mapSignedInUserToContact;
let moveRmmOrganizationAssets: typeof import('@alga-psa/shared/rmm/moveRmmOrganizationAssets').moveRmmOrganizationAssets;
let AssetService: typeof import('../../lib/api/services/AssetService').AssetService;
let ValidationError: typeof import('../../lib/api/middleware/apiMiddleware').ValidationError;
let AssetMigrationApplier: typeof import('../../lib/migrations/appliers/entityAppliers').AssetMigrationApplier;
let applyQuietCore: typeof import('../../lib/migrations/appliers/quietCoreApplier').applyQuietCore;
let ApplierContext: typeof import('../../lib/migrations/appliers/context').ApplierContext;
let MigrationLedger: typeof import('../../lib/migrations/MigrationLedger').MigrationLedger;

const cleanupTenants = new Set<string>();

function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__s4_checkout_ledger_fixture__').unscoped(name, 'S4 checkout ledger integration fixture');
}

type Fixture = {
  tenantId: string;
  userId: string;
  mspClientId: string;
  clientA: string;
  clientB: string;
  contactA1: string;
  contactA2: string;
  contactB1: string;
  locationA: string;
};

async function seedTenant(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name') ? { company_name: 'S4 Ledger PSA' } : { client_name: 'S4 Ledger PSA' }),
    email: `s4-${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const userId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `s4-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    first_name: 'Alex',
    last_name: 'Operator',
    ...(hasColumn('users', 'email') ? { email: `s4-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const mspClientId = randomUUID();
  const clientA = randomUUID();
  const clientB = randomUUID();
  for (const [id, name] of [
    [mspClientId, 'Internal MSP Co'],
    [clientA, 'Acme Corp'],
    [clientB, 'Beacon LLC'],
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
    location_name: 'HQ Conference Room',
    address_line1: '100 Main St',
    city: 'Austin',
    country_code: 'US',
    country_name: 'United States',
    is_active: true,
  });

  const makeContact = async (clientId: string, fullName: string, email: string) => {
    const id = randomUUID();
    await table(tenantId, 'contacts').insert({
      tenant: tenantId,
      contact_name_id: id,
      client_id: clientId,
      full_name: fullName,
      email,
      contact_kind: 'person',
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
    return id;
  };

  const contactA1 = await makeContact(clientA, 'Jane Doe', 'jdoe@acme.example');
  const contactA2 = await makeContact(clientA, 'Sam Patel', 'spatel@acme.example');
  const contactB1 = await makeContact(clientB, 'Nina Roy', 'nroy@beacon.example');

  await table(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
    { tenant: tenantId, slug: 'in_stock', label: 'In stock', kind: 'deployable', display_order: 1, is_builtin: true, is_active: true },
    { tenant: tenantId, slug: 'maintenance', label: 'In maintenance', kind: 'pending', display_order: 2, is_builtin: true, is_active: true },
    { tenant: tenantId, slug: 'retired', label: 'Retired', kind: 'archived', display_order: 4, is_builtin: true, is_active: true },
  ]);

  actionAuth.tenant = tenantId;
  actionAuth.userId = userId;
  return { tenantId, userId, mspClientId, clientA, clientB, contactA1, contactA2, contactB1, locationA };
}

async function cleanupTenant(tenant: string): Promise<void> {
  const tables = [
    'migration_staged_records',
    'migration_identity_mappings',
    'migration_jobs',
    'client_merges',
    'checkouts',
    'asset_assignments',
    'asset_group_contacts',
    'asset_group_members',
    'asset_groups',
    'asset_history',
    'workstation_assets',
    'server_assets',
    'assets',
    'asset_tag_claims',
    'asset_number_reservations',
    'asset_statuses',
    'tenant_external_entity_mappings',
    'rmm_organization_mappings',
    'rmm_integrations',
    'client_billing_profiles',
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
  asset_tag: `S4-${randomUUID().slice(0, 8)}`,
  name: 'Ledger Device',
  status: 'active',
  location_id: null,
  ...overrides,
});

async function ledgerFor(tenant: string, assetId: string) {
  return table(tenant, 'checkouts')
    .where({ item_kind: 'asset', item_id: assetId })
    .orderBy('checked_out_at', 'asc');
}

async function assignmentsFor(tenant: string, assetId: string) {
  return table(tenant, 'asset_assignments')
    .where({ asset_id: assetId })
    .orderBy('assigned_at', 'asc');
}

describe('T007 — every existing assignment path writes the checkout ledger through the engine', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients', 'contacts']) {
      columns[name] = await tenantDb(db, '__s4_schema__').unscoped(name, 'schema introspection').columnInfo();
    }
    ({ createAsset, updateAsset, bulkUpdateAssets } = await import('@alga-psa/assets/actions/assetActions'));
    ({ assignAssetContact } = await import('@alga-psa/assets/actions/assetAssignmentActions'));
    ({ assetActionErrorFrom } = await import('@alga-psa/assets/actions/assetActionErrors'));
    ({ createGroup, addAssetsToGroupRows, setGroupOwner, updateGroupRow } = await import('@alga-psa/assets/lib/assetGroups'));
    ({ executeClientMerge } = await import('@alga-psa/clients/lib/clientMergeEngine'));
    ({ setAssetAssignee } = await import('@alga-psa/shared/models/assetAssignmentModel'));
    ({ checkOut, getOpenAssetCheckout } = await import('@alga-psa/shared/models/assetCheckoutModel'));
    ({ clearContactLinksBeforeDelete } = await import('@alga-psa/shared/models/contactModel'));
    ({ applyRmmSignedInUserAssignment } = await import('@alga-psa/shared/rmm/autoAssignFromSignedInUser'));
    ({ mapSignedInUserToContact } = await import('@alga-psa/shared/rmm/signedInUserMappings'));
    ({ moveRmmOrganizationAssets } = await import('@alga-psa/shared/rmm/moveRmmOrganizationAssets'));
    ({ AssetService } = await import('../../lib/api/services/AssetService'));
    ({ ValidationError } = await import('../../lib/api/middleware/apiMiddleware'));
    ({ AssetMigrationApplier } = await import('../../lib/migrations/appliers/entityAppliers'));
    ({ applyQuietCore } = await import('../../lib/migrations/appliers/quietCoreApplier'));
    ({ ApplierContext } = await import('../../lib/migrations/appliers/context'));
    ({ MigrationLedger } = await import('../../lib/migrations/MigrationLedger'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('routes form create, form update, client move, Identity tile, RMM suggestion accept (F026), and bulk update through the engine', async () => {
    const fx = await seedTenant();

    // 1. Form create with contact -> source 'manual'
    const a1: any = await createAsset(baseAsset(fx.clientA, { contact_name_id: fx.contactA1 }) as any);
    expect(assetActionErrorFrom(a1)).toBeNull();
    let rows = await ledgerFor(fx.tenantId, a1.asset_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ holder_kind: 'contact', holder_id: fx.contactA1, source: 'manual', state: 'open' });
    expect(await assignmentsFor(fx.tenantId, a1.asset_id)).toHaveLength(1);

    // 2. Form update reassign -> closes old, opens new with source 'manual'
    const updated: any = await updateAsset(a1.asset_id, { contact_name_id: fx.contactA2 } as any);
    expect(assetActionErrorFrom(updated)).toBeNull();
    rows = await ledgerFor(fx.tenantId, a1.asset_id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ state: 'closed', holder_id: fx.contactA1 });
    expect(rows[1]).toMatchObject({ state: 'open', holder_id: fx.contactA2, source: 'manual' });
    const assigns = await assignmentsFor(fx.tenantId, a1.asset_id);
    expect(assigns).toHaveLength(2);
    expect(assigns[0].unassigned_at).not.toBeNull();
    expect(assigns[1]).toMatchObject({ contact_name_id: fx.contactA2, unassigned_at: null, source: 'manual' });

    // 3. Identity tile assign -> source 'manual'
    const tileRes = await assignAssetContact(a1.asset_id, fx.contactA1);
    expect(assetActionErrorFrom(tileRes)).toBeNull();
    expect(await getOpenAssetCheckout(db, fx.tenantId, a1.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      source: 'manual',
    });

    // 4. F026: Accepting RMM signed-in-user suggestion -> source 'rmm' with provider & note
    const suggestRes = await assignAssetContact(a1.asset_id, fx.contactA2, {
      source: 'rmm',
      provider: 'tacticalrmm',
      note: 'CORP\\spatel',
    });
    expect(assetActionErrorFrom(suggestRes)).toBeNull();
    const openSuggestion = await getOpenAssetCheckout(db, fx.tenantId, a1.asset_id);
    expect(openSuggestion).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      source: 'rmm',
      checkout_note: 'CORP\\spatel',
    });
    const historyRow = await table(fx.tenantId, 'asset_history')
      .where({ asset_id: a1.asset_id, change_type: 'checked_out' })
      .orderBy('changed_at', 'desc')
      .first();
    expect(historyRow.changes).toMatchObject({
      source: 'rmm',
      provider: 'tacticalrmm',
      note: 'CORP\\spatel',
    });

    // 5. Bulk update -> source 'manual' on multiple assets
    const a2: any = await createAsset(baseAsset(fx.clientA) as any);
    const bulk: any = await bulkUpdateAssets([a1.asset_id, a2.asset_id], { contact_name_id: fx.contactA1 } as any);
    expect(bulk.succeeded).toBe(2);
    for (const id of [a1.asset_id, a2.asset_id]) {
      const open = await getOpenAssetCheckout(db, fx.tenantId, id);
      expect(open).toMatchObject({ holder_kind: 'contact', holder_id: fx.contactA1, source: 'manual', state: 'open' });
      const openAssigns = await table(fx.tenantId, 'asset_assignments').where({ asset_id: id }).whereNull('unassigned_at');
      expect(openAssigns).toHaveLength(1);
      expect(openAssigns[0]).toMatchObject({ contact_name_id: fx.contactA1, source: 'manual' });
    }

    // 6. Client move via form update -> closes open checkout without changing status
    await table(fx.tenantId, 'assets').where({ asset_id: a2.asset_id }).update({ status: 'maintenance' });
    const moved: any = await updateAsset(a2.asset_id, { client_id: fx.clientB } as any);
    expect(assetActionErrorFrom(moved)).toBeNull();
    expect(await getOpenAssetCheckout(db, fx.tenantId, a2.asset_id)).toBeNull();
    const movedAsset = await table(fx.tenantId, 'assets').where({ asset_id: a2.asset_id }).first();
    expect(movedAsset).toMatchObject({
      client_id: fx.clientB,
      contact_name_id: null,
      holder_kind: null,
      holder_id: null,
      status: 'maintenance',
    });
  });

  it('routes REST AssetService create/update (source api) and preserves 400 ValidationError on shared workspace', async () => {
    const fx = await seedTenant();
    const service = new AssetService();
    const ctx = { tenant: fx.tenantId, userId: fx.userId, db } as any;

    const created = await service.create(
      {
        asset_type: 'unknown',
        client_id: fx.clientA,
        asset_tag: `API-${randomUUID().slice(0, 8)}`,
        name: 'REST Laptop',
        status: 'active',
        contact_name_id: fx.contactA1,
      } as any,
      ctx,
    );

    expect(await getOpenAssetCheckout(db, fx.tenantId, created.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      source: 'api',
      state: 'open',
    });
    expect(await assignmentsFor(fx.tenantId, created.asset_id)).toMatchObject([
      { contact_name_id: fx.contactA1, source: 'api', unassigned_at: null },
    ]);

    await service.update(created.asset_id, { contact_name_id: fx.contactA2 } as any, ctx);
    expect(await getOpenAssetCheckout(db, fx.tenantId, created.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      source: 'api',
      state: 'open',
    });

    // Shared workspace member rejected with ValidationError (HTTP 400)
    await db.transaction(async (trx) => {
      const ws = await createGroup(trx, fx.tenantId, {
        clientId: fx.clientA,
        name: 'Kiosk Desk',
        kind: 'shared_workspace',
      });
      await addAssetsToGroupRows(trx, fx.tenantId, ws.group_id, [created.asset_id], { actorUserId: fx.userId });
    });
    expect(await getOpenAssetCheckout(db, fx.tenantId, created.asset_id)).toBeNull();
    await expect(service.update(created.asset_id, { contact_name_id: fx.contactA1 } as any, ctx))
      .rejects.toThrow(ValidationError);
  });

  it('routes RMM auto-assign, signed-in-user mappings, and org move through the engine and respects non-contact checkouts', async () => {
    const fx = await seedTenant();
    const integrationId = randomUUID();
    await table(fx.tenantId, 'rmm_integrations').insert({
      tenant: fx.tenantId,
      integration_id: integrationId,
      provider: 'tacticalrmm',
      is_active: true,
    });
    await table(fx.tenantId, 'rmm_organization_mappings').insert({
      tenant: fx.tenantId,
      integration_id: integrationId,
      external_organization_id: 'org-acme',
      client_id: fx.clientA,
      contact_assignment_mode: 'auto',
    });

    const aAuto: any = await createAsset(baseAsset(fx.clientA, { asset_type: 'workstation', status: 'in_stock' }) as any);
    const aFollow: any = await createAsset(baseAsset(fx.clientA, { asset_type: 'workstation' }) as any);
    const aLocationHeld: any = await createAsset(baseAsset(fx.clientA, { asset_type: 'workstation' }) as any);

    await table(fx.tenantId, 'assets')
      .whereIn('asset_id', [aAuto.asset_id, aFollow.asset_id, aLocationHeld.asset_id])
      .update({ rmm_provider: 'tacticalrmm', rmm_organization_id: 'org-acme' });
    await table(fx.tenantId, 'workstation_assets').insert([
      { tenant: fx.tenantId, asset_id: aAuto.asset_id, current_user: 'CORP\\jdoe' },
      { tenant: fx.tenantId, asset_id: aFollow.asset_id, current_user: 'CORP\\customuser' },
      { tenant: fx.tenantId, asset_id: aLocationHeld.asset_id, current_user: 'CORP\\jdoe' },
    ]);

    // 1. RMM auto-assign writes checkout with source 'rmm'
    const autoRes = await db.transaction((trx) => applyRmmSignedInUserAssignment(trx, {
      tenant: fx.tenantId,
      assetId: aAuto.asset_id,
      clientId: fx.clientA,
      integrationId,
      provider: 'tacticalrmm',
      mode: 'auto',
      currentUser: 'CORP\\jdoe',
    }));
    expect(autoRes).toMatchObject({ assigned: true, contactId: fx.contactA1 });
    expect(await getOpenAssetCheckout(db, fx.tenantId, aAuto.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      source: 'rmm',
    });

    // 2. Non-contact checkout (location holder) is NOT overridden by RMM auto-assign
    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: aLocationHeld.asset_id },
      { kind: 'location', id: fx.locationA },
      { actorUserId: fx.userId, source: 'rmm' },
    );
    const blockedRes = await db.transaction((trx) => applyRmmSignedInUserAssignment(trx, {
      tenant: fx.tenantId,
      assetId: aLocationHeld.asset_id,
      clientId: fx.clientA,
      integrationId,
      provider: 'tacticalrmm',
      mode: 'auto',
      currentUser: 'CORP\\jdoe',
    }));
    expect(blockedRes).toMatchObject({ assigned: false, reason: 'manual_assignment' });
    expect(await getOpenAssetCheckout(db, fx.tenantId, aLocationHeld.asset_id)).toMatchObject({
      holder_kind: 'location',
      holder_id: fx.locationA,
    });

    // 3. RMM signed-in-user mapping: auto follow-along writes source 'rmm'
    const mapped = await db.transaction((trx) => mapSignedInUserToContact(trx, fx.tenantId, {
      integrationId,
      provider: 'tacticalrmm',
      rawUser: 'CORP\\customuser',
      contactId: fx.contactA2,
      actorUserId: fx.userId,
      authorize: async () => undefined,
    }));
    expect(mapped.assignedAssetIds).toEqual([aFollow.asset_id]);
    expect(await getOpenAssetCheckout(db, fx.tenantId, aFollow.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      source: 'rmm',
    });

    // 4. RMM org move closes open checkout + asset_assignments and preserves assets.status
    await db.transaction((trx) => moveRmmOrganizationAssets(trx, fx.tenantId, {
      authorizedAssetIds: [aAuto.asset_id, aFollow.asset_id],
      integrationId,
      provider: 'tacticalrmm',
      externalOrganizationId: 'org-acme',
      newClientId: fx.clientB,
      actorUserId: fx.userId,
    }));
    expect(await getOpenAssetCheckout(db, fx.tenantId, aAuto.asset_id)).toBeNull();
    const movedAuto = await table(fx.tenantId, 'assets').where({ asset_id: aAuto.asset_id }).first();
    expect(movedAuto).toMatchObject({
      client_id: fx.clientB,
      status: 'in_stock',
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
    });
    const openAssigns = await table(fx.tenantId, 'asset_assignments')
      .where({ asset_id: aAuto.asset_id })
      .whereNull('unassigned_at');
    expect(openAssigns).toHaveLength(0);
  });

  it('routes bundle owner cascade, bundle->workspace conversion, and contact deletion cleanup (with descendants) through the engine', async () => {
    const fx = await seedTenant();
    const laptop: any = await createAsset(baseAsset(fx.clientA, { status: 'maintenance' }) as any);
    const monitor: any = await createAsset(baseAsset(fx.clientA) as any);
    const dock: any = await createAsset(baseAsset(fx.clientA) as any);

    const group = await db.transaction(async (trx) => {
      const g = await createGroup(trx, fx.tenantId, { clientId: fx.clientA, name: 'Desk 1', kind: 'bundle' });
      await setGroupOwner(trx, fx.tenantId, g.group_id, fx.contactA1, { actorUserId: fx.userId });
      await addAssetsToGroupRows(trx, fx.tenantId, g.group_id, [laptop.asset_id, monitor.asset_id], { actorUserId: fx.userId });
      return g;
    });

    for (const id of [laptop.asset_id, monitor.asset_id]) {
      expect(await getOpenAssetCheckout(db, fx.tenantId, id)).toMatchObject({
        holder_kind: 'contact',
        holder_id: fx.contactA1,
        source: 'bundle',
        state: 'open',
      });
    }

    // Check dock out to laptop -> dock inherits effective contactA1
    await checkOut(db, fx.tenantId, { kind: 'asset', id: dock.asset_id }, { kind: 'asset', id: laptop.asset_id }, {
      actorUserId: fx.userId,
      source: 'manual',
    });
    expect((await table(fx.tenantId, 'assets').where({ asset_id: dock.asset_id }).first()).contact_name_id).toBe(fx.contactA1);

    // Bundle owner change cascades to members AND propagates effective contact to dock
    await db.transaction((trx) => setGroupOwner(trx, fx.tenantId, group.group_id, fx.contactA2, { actorUserId: fx.userId }));
    expect(await getOpenAssetCheckout(db, fx.tenantId, laptop.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      source: 'bundle',
    });
    expect((await table(fx.tenantId, 'assets').where({ asset_id: dock.asset_id }).first()).contact_name_id).toBe(fx.contactA2);

    // Contact deletion cleanup closes bundle owner's checkouts, clears dock effective contact, preserves status
    await db.transaction((trx) => clearContactLinksBeforeDelete(trx, fx.tenantId, fx.contactA2));
    expect(await getOpenAssetCheckout(db, fx.tenantId, laptop.asset_id)).toBeNull();
    expect(await getOpenAssetCheckout(db, fx.tenantId, monitor.asset_id)).toBeNull();
    expect(await table(fx.tenantId, 'assets').where({ asset_id: laptop.asset_id }).first()).toMatchObject({
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
      status: 'maintenance',
    });
    // Dock stays held by laptop, but its effective contact propagated to null
    expect(await getOpenAssetCheckout(db, fx.tenantId, dock.asset_id)).toMatchObject({
      holder_kind: 'asset',
      holder_id: laptop.asset_id,
      state: 'open',
    });
    expect((await table(fx.tenantId, 'assets').where({ asset_id: dock.asset_id }).first()).contact_name_id).toBeNull();

    // Bundle -> shared_workspace closes open checkouts and keeps members holder-less
    await db.transaction(async (trx) => {
      await setGroupOwner(trx, fx.tenantId, group.group_id, fx.contactA1, { actorUserId: fx.userId });
      await updateGroupRow(trx, fx.tenantId, group.group_id, { kind: 'shared_workspace', actorUserId: fx.userId });
    });
    expect(await getOpenAssetCheckout(db, fx.tenantId, laptop.asset_id)).toBeNull();
    expect(await getOpenAssetCheckout(db, fx.tenantId, monitor.asset_id)).toBeNull();
  });

  it('re-keys checkouts and transfers open client-held asset checkouts with source merge in executeClientMerge', async () => {
    const fx = await seedTenant();

    // Client-owned asset of clientA assigned to contactA1
    const contactHeld: any = await createAsset(baseAsset(fx.clientA, { contact_name_id: fx.contactA1 }) as any);

    // MSP-owned loaner asset lent to clientA (holder_kind = 'client')
    const mspLoaner: any = await createAsset(baseAsset(fx.mspClientId, { ownership: 'msp' }) as any);
    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: mspLoaner.asset_id },
      { kind: 'client', id: fx.clientA },
      { actorUserId: fx.userId, source: 'manual', expectedCheckinAt: '2026-12-31T00:00:00.000Z', note: 'Loaner unit' },
    );

    // Non-asset product checkout held by clientA
    const fakeProductId = randomUUID();
    const [productCheckout] = await table(fx.tenantId, 'checkouts')
      .insert({
        tenant: fx.tenantId,
        item_kind: 'product',
        item_id: fakeProductId,
        quantity: 1,
        holder_kind: 'client',
        holder_id: fx.clientA,
        client_id: fx.mspClientId,
        checked_out_at: new Date().toISOString(),
        checked_out_by: fx.userId,
        source: 'system',
        state: 'open',
        acceptance_state: 'not_required',
      })
      .returning('*');

    await db.transaction((trx) => executeClientMerge(trx, fx.tenantId, fx.userId, {
      sourceClientId: fx.clientA,
      targetClientId: fx.clientB,
    }));

    // 1. contactHeld checkout re-keyed client_id -> clientB
    const contactCheckout = await getOpenAssetCheckout(db, fx.tenantId, contactHeld.asset_id);
    expect(contactCheckout).toMatchObject({
      client_id: fx.clientB,
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      state: 'open',
    });

    // 2. mspLoaner transferred through engine with source 'merge'
    const loanerLedger = await ledgerFor(fx.tenantId, mspLoaner.asset_id);
    expect(loanerLedger).toHaveLength(2);
    expect(loanerLedger[0]).toMatchObject({ holder_kind: 'client', holder_id: fx.clientA, state: 'closed' });
    expect(loanerLedger[1]).toMatchObject({
      client_id: fx.mspClientId,
      holder_kind: 'client',
      holder_id: fx.clientB,
      source: 'merge',
      state: 'open',
      checkout_note: 'Loaner unit',
    });
    expect(await table(fx.tenantId, 'assets').where({ asset_id: mspLoaner.asset_id }).first()).toMatchObject({
      holder_kind: 'client',
      holder_id: fx.clientB,
    });

    // 3. Non-asset open client checkout re-keyed holder_id -> clientB
    const updatedProductCo = await table(fx.tenantId, 'checkouts')
      .where({ checkout_id: productCheckout.checkout_id })
      .first();
    expect(updatedProductCo).toMatchObject({ holder_kind: 'client', holder_id: fx.clientB, state: 'open' });
  });

  it('routes Migration AssetMigrationApplier create and matched enrichment through the engine with source import', async () => {
    const fx = await seedTenant();
    const jobId = randomUUID();
    const namespace = 'snipeit:s4';
    await table(fx.tenantId, 'migration_jobs').insert({
      tenant: fx.tenantId,
      migration_job_id: jobId,
      owner_user_id: fx.userId,
      source_file_name: 'snipeit-s4.zip',
      source_system: 'snipeit',
      state: 'applying',
    });

    await table(fx.tenantId, 'migration_staged_records').insert([
      {
        tenant: fx.tenantId,
        migration_job_id: jobId,
        entity_type: 'organizations',
        package_record_id: 'pkg-client-a',
        source_record_id: 'ext-client-a',
        namespace,
        payload: JSON.stringify({ record_id: 'ext-client-a', name: 'Acme Corp' }),
      },
      {
        tenant: fx.tenantId,
        migration_job_id: jobId,
        entity_type: 'contacts',
        package_record_id: 'pkg-contact-a1',
        source_record_id: 'ext-contact-a1',
        namespace,
        payload: JSON.stringify({ record_id: 'ext-contact-a1', full_name: 'Jane Doe' }),
      },
      {
        tenant: fx.tenantId,
        migration_job_id: jobId,
        entity_type: 'contacts',
        package_record_id: 'pkg-contact-a2',
        source_record_id: 'ext-contact-a2',
        namespace,
        payload: JSON.stringify({ record_id: 'ext-contact-a2', full_name: 'Sam Patel' }),
      },
    ]);

    await table(fx.tenantId, 'migration_identity_mappings').insert([
      {
        tenant: fx.tenantId,
        namespace,
        entity_type: 'organizations',
        source_record_id: 'ext-client-a',
        target_entity_type: 'client',
        target_entity_id: fx.clientA,
        migration_job_id: jobId,
      },
      {
        tenant: fx.tenantId,
        namespace,
        entity_type: 'contacts',
        source_record_id: 'ext-contact-a1',
        target_entity_type: 'contact',
        target_entity_id: fx.contactA1,
        migration_job_id: jobId,
      },
      {
        tenant: fx.tenantId,
        namespace,
        entity_type: 'contacts',
        source_record_id: 'ext-contact-a2',
        target_entity_type: 'contact',
        target_entity_id: fx.contactA2,
        migration_job_id: jobId,
      },
    ]);

    const ledger = new MigrationLedger(fx.tenantId);
    const applier = new AssetMigrationApplier();
    const context = new ApplierContext(
      fx.tenantId,
      jobId,
      1,
      fx.userId,
      { assets: { assetTypeMapping: { workstation: 'unknown' } } },
      ledger,
    );

    // 1. Create path -> source 'import'
    const created = await db.transaction((trx) => applier.apply(trx, context, {
      record_id: 'ext-asset-new',
      organization_package_record_id: 'pkg-client-a',
      name: 'Imported Laptop',
      asset_type_name: 'workstation',
      status: 'active',
      assignee_package_record_id: 'pkg-contact-a1',
    }));

    expect(await getOpenAssetCheckout(db, fx.tenantId, created.targetEntityId)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      source: 'import',
      state: 'open',
    });
    expect(await assignmentsFor(fx.tenantId, created.targetEntityId)).toMatchObject([
      { contact_name_id: fx.contactA1, source: 'import', unassigned_at: null },
    ]);

    // 2. Matched enrichment path -> source 'import'
    const existing: any = await createAsset(baseAsset(fx.clientA) as any);
    const stagedId = randomUUID();
    const matchPayload = {
      record_id: 'ext-asset-match',
      organization_package_record_id: 'pkg-client-a',
      name: 'Matched Laptop',
      assignee_package_record_id: 'pkg-contact-a2',
    };
    await table(fx.tenantId, 'migration_staged_records').insert({
      tenant: fx.tenantId,
      migration_staged_record_id: stagedId,
      migration_job_id: jobId,
      entity_type: 'assets',
      package_record_id: 'pkg-asset-match',
      source_record_id: 'ext-asset-match',
      namespace,
      payload: JSON.stringify(matchPayload),
      planned_outcome: 'matched',
      planned_target_entity_id: existing.asset_id,
    });

    await db.transaction((trx) => applier.apply(
      trx,
      context,
      matchPayload,
      {
        migrationStagedRecordId: stagedId,
        plannedOutcome: 'matched',
        plannedTargetEntityId: existing.asset_id,
      },
    ));

    expect(await getOpenAssetCheckout(db, fx.tenantId, existing.asset_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      source: 'import',
      state: 'open',
    });
    expect(await assignmentsFor(fx.tenantId, existing.asset_id)).toMatchObject([
      { contact_name_id: fx.contactA2, source: 'import', unassigned_at: null },
    ]);

    // 3. Quiet core workspace-import path (applyQuietCore) -> routes through checkout engine with source 'import'
    const sharedMailboxId = randomUUID();
    await table(fx.tenantId, 'contacts').insert({
      tenant: fx.tenantId,
      contact_name_id: sharedMailboxId,
      client_id: fx.clientA,
      full_name: 'Support Shared Mailbox',
      email: 'support-mbx@acme.example',
      contact_kind: 'shared_mailbox',
    });
    await table(fx.tenantId, 'migration_staged_records').insert([
      {
        tenant: fx.tenantId,
        migration_job_id: jobId,
        entity_type: 'contacts',
        package_record_id: 'pkg-contact-b1',
        source_record_id: 'ext-contact-b1',
        namespace,
        payload: JSON.stringify({ record_id: 'ext-contact-b1', full_name: 'Nina Roy' }),
      },
      {
        tenant: fx.tenantId,
        migration_job_id: jobId,
        entity_type: 'contacts',
        package_record_id: 'pkg-contact-mailbox',
        source_record_id: 'ext-contact-mailbox',
        namespace,
        payload: JSON.stringify({ record_id: 'ext-contact-mailbox', full_name: 'Support Shared Mailbox' }),
      },
    ]);
    await table(fx.tenantId, 'migration_identity_mappings').insert([
      {
        tenant: fx.tenantId,
        namespace,
        entity_type: 'contacts',
        source_record_id: 'ext-contact-b1',
        target_entity_type: 'contact',
        target_entity_id: fx.contactB1,
        migration_job_id: jobId,
      },
      {
        tenant: fx.tenantId,
        namespace,
        entity_type: 'contacts',
        source_record_id: 'ext-contact-mailbox',
        target_entity_type: 'contact',
        target_entity_id: sharedMailboxId,
        migration_job_id: jobId,
      },
    ]);

    const quietPkg = await db.transaction((trx) => applyQuietCore(trx, context, 'assets', {
      organization_package_record_id: 'pkg-client-a',
      name: 'Quiet Imported Laptop',
      asset_type_name: 'workstation',
      status: 'active',
      assignee_package_record_id: 'pkg-contact-a1',
    }));
    expect(quietPkg.warnings).toBeUndefined();
    expect(await getOpenAssetCheckout(db, fx.tenantId, quietPkg.targetEntityId)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      source: 'import',
      state: 'open',
    });
    expect(await assignmentsFor(fx.tenantId, quietPkg.targetEntityId)).toMatchObject([
      { contact_name_id: fx.contactA1, source: 'import', unassigned_at: null },
    ]);
    expect(await table(fx.tenantId, 'assets').where({ asset_id: quietPkg.targetEntityId }).first()).toMatchObject({
      contact_name_id: fx.contactA1,
      holder_kind: 'contact',
      holder_id: fx.contactA1,
    });

    const quietExt = await db.transaction((trx) => applyQuietCore(trx, context, 'assets', {
      organization_package_record_id: 'pkg-client-a',
      name: 'Quiet External Ref Laptop',
      asset_type_name: 'workstation',
      status: 'active',
      assignee_external_identifier: 'pkg-contact-a2',
    }));
    expect(quietExt.warnings).toBeUndefined();
    expect(await getOpenAssetCheckout(db, fx.tenantId, quietExt.targetEntityId)).toMatchObject({
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      source: 'import',
      state: 'open',
    });
    expect(await assignmentsFor(fx.tenantId, quietExt.targetEntityId)).toMatchObject([
      { contact_name_id: fx.contactA2, source: 'import', unassigned_at: null },
    ]);

    // Incompatible assignees (cross-client contact and shared mailbox) warn and leave unassigned
    for (const [name, assigneeRef] of [
      ['Quiet Cross-Client Laptop', 'pkg-contact-b1'],
      ['Quiet Shared Mailbox Laptop', 'pkg-contact-mailbox'],
    ] as const) {
      const quietInvalid = await db.transaction((trx) => applyQuietCore(trx, context, 'assets', {
        organization_package_record_id: 'pkg-client-a',
        name,
        asset_type_name: 'workstation',
        status: 'active',
        assignee_package_record_id: assigneeRef,
      }));
      expect(quietInvalid.warnings).toEqual([
        `Assignee "${assigneeRef}" is not a contact of this client; the asset was imported unassigned.`,
      ]);
      expect(await getOpenAssetCheckout(db, fx.tenantId, quietInvalid.targetEntityId)).toBeNull();
      expect(await assignmentsFor(fx.tenantId, quietInvalid.targetEntityId)).toHaveLength(0);
      expect(await table(fx.tenantId, 'assets').where({ asset_id: quietInvalid.targetEntityId }).first()).toMatchObject({
        contact_name_id: null,
        holder_kind: null,
        holder_id: null,
      });
    }
  });

  it('preserves assets.status on legacy unassign and never clobbers backfilled client loaner checkouts', async () => {
    const fx = await seedTenant();

    // 1. Legacy unassign preserves maintenance / in_stock status across all three entry points
    for (const [status, unassignFn] of [
      ['maintenance', (id: string) => db.transaction((trx) => setAssetAssignee(trx, fx.tenantId, id, null, { actorUserId: fx.userId, source: 'manual' }))],
      ['in_stock', (id: string) => updateAsset(id, { contact_name_id: null } as any)],
      ['maintenance', (id: string) => assignAssetContact(id, null)],
    ] as const) {
      const a: any = await createAsset(baseAsset(fx.clientA, { status, contact_name_id: fx.contactA1 }) as any);
      expect(await getOpenAssetCheckout(db, fx.tenantId, a.asset_id)).not.toBeNull();

      await unassignFn(a.asset_id);

      expect(await getOpenAssetCheckout(db, fx.tenantId, a.asset_id)).toBeNull();
      const after = await table(fx.tenantId, 'assets').where({ asset_id: a.asset_id }).first();
      expect(after).toMatchObject({
        status,
        contact_name_id: null,
        holder_kind: null,
        holder_id: null,
      });
    }

    // 2. Backfilled client loaner safety: saving contact_name_id: null is a no-op
    const loaner: any = await createAsset(baseAsset(fx.mspClientId, { ownership: 'msp' }) as any);
    const { checkout: loanerCo } = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: loaner.asset_id },
      { kind: 'client', id: fx.clientA },
      { actorUserId: fx.userId, source: 'system' },
    );

    const directRes = await db.transaction((trx) => setAssetAssignee(trx, fx.tenantId, loaner.asset_id, null, {
      actorUserId: fx.userId,
      source: 'manual',
    }));
    expect(directRes).toEqual({ changed: false, previousContactId: null, contactId: null });

    const formRes: any = await updateAsset(loaner.asset_id, { name: 'Renamed Loaner', contact_name_id: null } as any);
    expect(assetActionErrorFrom(formRes)).toBeNull();

    const stillOpen = await getOpenAssetCheckout(db, fx.tenantId, loaner.asset_id);
    expect(stillOpen).toMatchObject({
      checkout_id: loanerCo.checkout_id,
      holder_kind: 'client',
      holder_id: fx.clientA,
      state: 'open',
    });
  });
});
