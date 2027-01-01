/**
 * T049 / F106 (FR-K K7, FR-J J8):
 * Imported assets show their source system and source ID (read from
 * `migration_identity_mappings` + `migration_jobs`), and the asset list finds
 * them by source ID via both free-text `search` and the explicit `source_id`
 * filter — tenant-isolated and without duplicating rows when an asset has
 * multiple identity mappings.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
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
    withAuth: (action: any) => async (...args: unknown[]) =>
      action(
        { user_id: actionAuth.userId },
        { tenant: actionAuth.tenant },
        ...args
      ),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: actionAuth.tenant }),
    withTransaction: async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      knex.transaction(callback),
  };
});

let db: Knex;
let createAsset: typeof import('@alga-psa/assets/actions/assetActions').createAsset;
let getAsset: typeof import('@alga-psa/assets/actions/assetActions').getAsset;
let getAssetDetailBundle: typeof import('@alga-psa/assets/actions/assetActions').getAssetDetailBundle;
let listAssets: typeof import('@alga-psa/assets/actions/assetActions').listAssets;

const cleanupTenants = new Set<string>();

function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__asset_import_source_fixture__').unscoped(
    name,
    'asset import source integration fixture'
  );
}

const BUILTIN_STATUSES = [
  { slug: 'active', label: 'Active', kind: 'deployable', display_order: 0 },
];

type Fixture = {
  tenantId: string;
  userId: string;
  clientId: string;
};

async function seedTenant(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name')
      ? { company_name: `Import Source PSA ${label}` }
      : { client_name: `Import Source PSA ${label}` }),
    email: `${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const userId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `imp-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    first_name: 'Maya',
    last_name: 'Importer',
    ...(hasColumn('users', 'email') ? { email: `imp-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const clientId = randomUUID();
  await table(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Acme ${label}`,
    ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await table(tenantId, 'asset_statuses').insert(
    BUILTIN_STATUSES.map((status) => ({
      tenant: tenantId,
      ...status,
      is_builtin: true,
      is_active: true,
    }))
  );

  actionAuth.tenant = tenantId;
  actionAuth.userId = userId;
  return { tenantId, userId, clientId };
}

async function seedMigrationJob(
  fx: Fixture,
  sourceSystem: string | null
): Promise<string> {
  const migrationJobId = randomUUID();
  await table(fx.tenantId, 'migration_jobs').insert({
    tenant: fx.tenantId,
    migration_job_id: migrationJobId,
    owner_user_id: fx.userId,
    source_file_name: `${sourceSystem ?? 'unknown'}.amp`,
    package_sha256: randomUUID().replace(/-/g, ''),
    source_system: sourceSystem,
    state: 'completed',
  });
  return migrationJobId;
}

async function seedIdentityMapping(
  fx: Fixture,
  input: {
    namespace: string;
    entityType?: string;
    sourceRecordId: string;
    targetEntityType?: string;
    targetEntityId: string;
    migrationJobId?: string | null;
    createdAt?: string;
  }
): Promise<string> {
  const mappingId = randomUUID();
  await table(fx.tenantId, 'migration_identity_mappings').insert({
    tenant: fx.tenantId,
    migration_identity_mapping_id: mappingId,
    namespace: input.namespace,
    entity_type: input.entityType ?? 'assets',
    source_record_id: input.sourceRecordId,
    target_entity_type: input.targetEntityType ?? 'asset',
    target_entity_id: input.targetEntityId,
    migration_job_id: input.migrationJobId ?? null,
    ...(input.createdAt ? { created_at: input.createdAt } : {}),
  });
  return mappingId;
}

async function cleanupTenant(tenant: string): Promise<void> {
  const del = async (name: string) => table(tenant, name).del().catch(() => undefined);
  for (const name of [
    'migration_identity_mappings',
    'migration_jobs',
    'asset_history',
    'assets',
    'asset_statuses',
    'clients',
    'users',
  ]) {
    await del(name);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

const makeAssetInput = (clientId: string, name: string, assetType = 'workstation') => ({
  asset_type: assetType,
  client_id: clientId,
  asset_tag: `TAG-${randomUUID().slice(0, 8)}`,
  name,
  status: 'active',
  location_id: null,
});

describe('asset import provenance and source ID search/filter (T049)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients']) {
      columns[name] = await tenantDb(db, '__asset_import_source_schema__')
        .unscoped(name, 'schema introspection')
        .columnInfo();
    }
    ({ createAsset, getAsset, getAssetDetailBundle, listAssets } = await import(
      '@alga-psa/assets/actions/assetActions'
    ));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) {
      await cleanupTenant(tenant);
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('returns import source metadata from migration_jobs and namespace fallback, and omits it for non-imported assets', async () => {
    const fx = await seedTenant('A');
    const snipeAsset: any = await createAsset(makeAssetInput(fx.clientId, 'Snipe Laptop') as any);
    const fallbackAsset: any = await createAsset(makeAssetInput(fx.clientId, 'Fallback Switch', 'network_device') as any);
    const manualAsset: any = await createAsset(makeAssetInput(fx.clientId, 'Manual Server', 'server') as any);

    const snipeJobId = await seedMigrationJob(fx, 'snipe-it');
    const snipeMappingId = await seedIdentityMapping(fx, {
      namespace: 'snipe-it:hq',
      sourceRecordId: 'SNIPE-9001',
      targetEntityId: snipeAsset.asset_id,
      migrationJobId: snipeJobId,
    });

    // Null migration_job_id -> falls back to namespace prefix before ':'
    await seedIdentityMapping(fx, {
      namespace: 'connectwise-psa:acme',
      sourceRecordId: 'CW-442',
      targetEntityId: fallbackAsset.asset_id,
      migrationJobId: null,
      createdAt: '2026-10-02T12:00:00.000Z',
    });

    // Non-asset mapping pointing at the same UUID must be ignored
    await seedIdentityMapping(fx, {
      namespace: 'generic-csv:contacts',
      entityType: 'contacts',
      sourceRecordId: 'CONTACT-999',
      targetEntityType: 'contact',
      targetEntityId: manualAsset.asset_id,
      migrationJobId: null,
    });

    // getAsset
    const loadedSnipe: any = await getAsset(snipeAsset.asset_id);
    expect(loadedSnipe.import_sources).toHaveLength(1);
    expect(loadedSnipe.import_sources[0]).toMatchObject({
      source_system: 'snipe-it',
      source_system_label: 'Snipe-IT',
      source_id: 'SNIPE-9001',
      namespace: 'snipe-it:hq',
    });
    expect(loadedSnipe.import_sources[0].source_id).not.toBe(snipeAsset.asset_id);
    expect(loadedSnipe.import_sources[0].source_id).not.toBe(snipeMappingId);
    expect(loadedSnipe.import_sources[0].imported_at).toBeTruthy();

    // getAssetDetailBundle
    const bundle: any = await getAssetDetailBundle(fallbackAsset.asset_id);
    expect(bundle.asset.import_sources).toHaveLength(1);
    expect(bundle.asset.import_sources[0]).toMatchObject({
      source_system: 'connectwise-psa',
      source_system_label: 'ConnectWise PSA',
      source_id: 'CW-442',
      namespace: 'connectwise-psa:acme',
    });

    // Manual asset has no import source (and ignored the contact mapping)
    const loadedManual: any = await getAsset(manualAsset.asset_id);
    expect(loadedManual.import_sources).toEqual([]);

    // listAssets batches import_sources per page
    const listed: any = await listAssets({ page: 1, limit: 10 });
    const byId = new Map<string, any>(listed.assets.map((a: any) => [a.asset_id, a]));
    expect(byId.get(snipeAsset.asset_id)?.import_sources).toEqual([
      expect.objectContaining({
        source_system: 'snipe-it',
        source_system_label: 'Snipe-IT',
        source_id: 'SNIPE-9001',
      }),
    ]);
    expect(byId.get(fallbackAsset.asset_id)?.import_sources).toEqual([
      expect.objectContaining({
        source_system: 'connectwise-psa',
        source_system_label: 'ConnectWise PSA',
        source_id: 'CW-442',
      }),
    ]);
    expect(byId.get(manualAsset.asset_id)?.import_sources).toEqual([]);
  });

  it('finds imported assets via search and source_id, isolates across tenants, and never duplicates multi-mapping assets', async () => {
    const fxA = await seedTenant('TenantA');
    const sharedSourceId = `SNIPE-${randomUUID().slice(0, 8).toUpperCase()}`;

    const multiAsset: any = await createAsset(makeAssetInput(fxA.clientId, 'Dual-Imported MacBook', 'workstation') as any);
    const otherAsset: any = await createAsset(makeAssetInput(fxA.clientId, 'Unrelated Printer', 'printer') as any);

    const snipeJobA = await seedMigrationJob(fxA, 'snipe-it');
    const nullSourceJobA = await seedMigrationJob(fxA, null);

    await seedIdentityMapping(fxA, {
      namespace: 'snipe-it:corp',
      sourceRecordId: sharedSourceId,
      targetEntityId: multiAsset.asset_id,
      migrationJobId: snipeJobA,
      createdAt: '2026-10-05T10:00:00.000Z',
    });
    await seedIdentityMapping(fxA, {
      namespace: 'legacy-inventory',
      sourceRecordId: `${sharedSourceId}-LEGACY`,
      targetEntityId: multiAsset.asset_id,
      migrationJobId: nullSourceJobA,
      createdAt: '2026-10-01T10:00:00.000Z',
    });

    // Seed a second tenant with an asset carrying the exact same source_record_id
    const fxB = await seedTenant('TenantB');
    const tenantBAsset: any = await createAsset(makeAssetInput(fxB.clientId, 'Other Tenant Laptop', 'workstation') as any);
    const snipeJobB = await seedMigrationJob(fxB, 'snipe-it');
    await seedIdentityMapping(fxB, {
      namespace: 'snipe-it:other',
      sourceRecordId: sharedSourceId,
      targetEntityId: tenantBAsset.asset_id,
      migrationJobId: snipeJobB,
    });

    // Switch back to Tenant A for queries
    actionAuth.tenant = fxA.tenantId;
    actionAuth.userId = fxA.userId;

    // 1. Explicit source_id filter matches multiAsset ONCE with accurate total & facet counts
    const bySourceId: any = await listAssets({ page: 1, limit: 10, source_id: sharedSourceId.toLowerCase() });
    expect(bySourceId.total).toBe(1);
    expect(bySourceId.assets).toHaveLength(1);
    expect(bySourceId.assets[0].asset_id).toBe(multiAsset.asset_id);
    expect(bySourceId.asset_type_counts).toEqual({ workstation: 1 });
    expect(bySourceId.assets[0].import_sources).toHaveLength(2);
    // Deterministic ordering: most recent first
    expect(bySourceId.assets[0].import_sources[0]).toMatchObject({
      source_system: 'snipe-it',
      source_system_label: 'Snipe-IT',
      source_id: sharedSourceId,
    });
    expect(bySourceId.assets[0].import_sources[1]).toMatchObject({
      source_system: 'legacy-inventory',
      source_system_label: 'legacy-inventory',
      source_id: `${sharedSourceId}-LEGACY`,
    });

    // 2. Free-text search also finds the asset by source ID without duplicating rows
    const bySearch: any = await listAssets({ page: 1, limit: 10, search: sharedSourceId });
    expect(bySearch.total).toBe(1);
    expect(bySearch.assets).toHaveLength(1);
    expect(bySearch.assets[0].asset_id).toBe(multiAsset.asset_id);
    expect(bySearch.asset_type_counts).toEqual({ workstation: 1 });

    // 3. Unfiltered list has exact counts (2 assets total: 1 workstation, 1 printer) despite 2 mappings on multiAsset
    const unfiltered: any = await listAssets({ page: 1, limit: 10 });
    expect(unfiltered.total).toBe(2);
    expect(unfiltered.assets.map((a: any) => a.asset_id).sort()).toEqual(
      [multiAsset.asset_id, otherAsset.asset_id].sort()
    );
    expect(unfiltered.asset_type_counts).toEqual({ workstation: 1, printer: 1 });

    // 4. Tenant B only sees its own asset for the same source ID
    actionAuth.tenant = fxB.tenantId;
    actionAuth.userId = fxB.userId;
    const tenantBResult: any = await listAssets({ page: 1, limit: 10, source_id: sharedSourceId });
    expect(tenantBResult.total).toBe(1);
    expect(tenantBResult.assets.map((a: any) => a.asset_id)).toEqual([tenantBAsset.asset_id]);
  });
});
