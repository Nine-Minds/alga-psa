/**
 * PostgreSQL integration tests for Slice S17 (T017):
 *   - Unauthorized reads & writes across Entra shared-directory API routes
 *     (401 unauthenticated, 403 client-portal, 403 missing system_settings:read/update,
 *      403 missing client:create, 403 missing tier access, and foreign-tenant
 *      client/mapping rejection against real PostgreSQL).
 *   - Two distinct PSA tenants sharing identical external Entra identifiers
 *     (entra_tenant_id, entra_object_id, group IDs, domains), verifying:
 *       1. Completely isolated per-client license-holder projections
 *       2. Confirmed departure/deactivation in Tenant A leaves Tenant B untouched
 *       3. Incomplete/failed Graph read in Tenant A defers Tenant A decisions
 *          with zero inferred departures and marks Tenant A's projection incomplete
 *          while Tenant B's healthy read completes and projects normally.
 *
 * Covers plan pl-f9418610 features F016, F019, F024, F027, F044 and test T017.
 * Runs against a throwaway PostgreSQL database with full CE + EE migrations.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({
  conn: null as unknown as Knex,
  activeTenantId: '' as string,
  currentUser: null as Record<string, unknown> | null,
  hasPermissionImpl: vi.fn(async () => true),
  assertTierAccessImpl: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => state.currentUser,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: unknown[]) => state.hasPermissionImpl(...args),
}));

vi.mock('server/src/lib/tier-gating/assertTierAccess', () => {
  class TierAccessError extends Error {
    public readonly status = 403;
    public readonly feature: string;
    public readonly requiredTier: string;
    public readonly currentTier: string;
    constructor(feature = 'entra_sync', requiredTier = 'pro', currentTier = 'solo') {
      super(`Feature "${feature}" requires ${requiredTier} tier (current: ${currentTier}).`);
      this.name = 'TierAccessError';
      this.feature = feature;
      this.requiredTier = requiredTier;
      this.currentTier = currentTier;
    }
  }
  return {
    TierAccessError,
    assertTierAccess: (...args: unknown[]) => state.assertTierAccessImpl(...args),
  };
});

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => state.conn,
}));

vi.mock('@alga-psa/db/tenant', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/db/tenant');
  return {
    ...actual,
    getConnection: async () => state.conn,
    createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
    requireTenantId: async () => state.activeTenantId,
    runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
    withTransaction: async (
      tenantIdOrKnexOrTrx: string | Knex | Knex.Transaction,
      callback: (trx: Knex.Transaction) => Promise<unknown>
    ) => {
      if (typeof tenantIdOrKnexOrTrx === 'string') {
        return actual.withTransaction(state.conn, callback);
      }
      return actual.withTransaction(tenantIdOrKnexOrTrx, callback);
    },
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/db');
  return {
    ...actual,
    getConnection: async () => state.conn,
    createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
    requireTenantId: async () => state.activeTenantId,
    runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
    withTransaction: async (
      tenantIdOrKnexOrTrx: string | Knex | Knex.Transaction,
      callback: (trx: Knex.Transaction) => Promise<unknown>
    ) => {
      if (typeof tenantIdOrKnexOrTrx === 'string') {
        return actual.withTransaction(state.conn, callback);
      }
      return actual.withTransaction(tenantIdOrKnexOrTrx, callback);
    },
  };
});

vi.mock('server-only', () => ({}));

import { TIER_FEATURES } from '@alga-psa/types';
import { TierAccessError } from 'server/src/lib/tier-gating/assertTierAccess';
import { confirmEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import { listConfirmedEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmedMappingsService';
import {
  inspectEntraMappingAffectedLinksWithDb,
  remapEntraMappingWithDb,
  unmapEntraMappingWithDb,
} from '@ee/lib/integrations/entra/mapping/mappingLifecycleCommands';
import { EntraMappingValidationError } from '@ee/lib/integrations/entra/mapping/validation';
import { readDirectoryLicenseHoldersWithDb } from '@ee/lib/integrations/entra/projection';
import { runManagedDirectorySyncWithDb } from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { loadProposedDirectorySyncContextWithDb } from '@ee/lib/integrations/entra/sync/preflightService';
import type {
  EntraDirectorySnapshot,
  EntraDirectorySnapshotUser,
} from '@ee/lib/integrations/entra/snapshot/types';

const require = createRequire(import.meta.url);
const repoRoot = fs.existsSync(path.resolve(process.cwd(), 'server'))
  ? process.cwd()
  : path.resolve(process.cwd(), '..', '..');

loadDotEnv({ path: path.join(repoRoot, 'server', '.env.local'), override: false });

function readPostgresPassword(): string {
  const composeSecret = process.env.POSTGRES_PASSWORD_FILE?.startsWith('/run/secrets/')
    ? path.resolve(repoRoot, 'secrets', process.env.POSTGRES_PASSWORD_FILE.split('/').at(-1)!)
    : undefined;
  const configured = process.env.DB_PASSWORD_ADMIN;
  const secretPath = configured?.startsWith('/run/secrets/')
    ? path.resolve(repoRoot, 'secrets', configured.split('/').at(-1)!)
    : configured;
  const configuredFile = secretPath?.startsWith('/') ? secretPath : undefined;
  const candidates = [
    composeSecret,
    path.join(repoRoot, 'secrets', 'postgres_password'),
    configuredFile,
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      return fs.readFileSync(candidate, 'utf8').trim();
    } catch {
      /* try next fallback */
    }
  }
  if (configured && !configured.startsWith('/')) {
    return configured;
  }
  return 'postpass123';
}

const POSTGRES_PORT = Number(process.env.DB_PORT_ADMIN || process.env.DB_PORT || '5432');

function connectTo(database: string, maxPool = 8): Knex {
  return knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: POSTGRES_PORT,
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: readPostgresPassword(),
      database,
    },
    pool: { min: 1, max: maxPool },
  });
}

class OverlayMigrationSource {
  private readonly directories: string[];

  constructor(directories: string[]) {
    this.directories = directories;
  }

  async getMigrations(loadExtensions?: string[]): Promise<string[]> {
    const exts = loadExtensions && loadExtensions.length > 0 ? loadExtensions : ['.cjs', '.js'];
    const extSet = new Set(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)));
    const byName = new Map<string, string>();
    for (const directory of this.directories) {
      const files = await fsp.readdir(directory).catch(() => [] as string[]);
      for (const file of files) {
        if (extSet.has(path.extname(file))) {
          byName.set(file, path.join(directory, file));
        }
      }
    }
    return [...byName.values()].sort((a, b) =>
      path.basename(a).localeCompare(path.basename(b))
    );
  }

  getMigrationName(migration: string): string {
    return path.basename(migration);
  }

  getMigration(migration: string): unknown {
    return require(migration);
  }
}

function buildSnapshotUser(
  entraTenantId: string,
  entraObjectId: string,
  email: string,
  overrides: Partial<EntraDirectorySnapshotUser> = {}
): EntraDirectorySnapshotUser {
  return {
    entraTenantId,
    entraObjectId,
    userPrincipalName: overrides.userPrincipalName ?? email,
    email,
    displayName: overrides.displayName ?? `Synthetic User ${entraObjectId.slice(0, 8)}`,
    givenName: overrides.givenName ?? 'Synthetic',
    surname: overrides.surname ?? 'User',
    accountEnabled: overrides.accountEnabled ?? true,
    userType: overrides.userType ?? 'Member',
    assignedLicenseCount: overrides.assignedLicenseCount ?? 1,
    jobTitle: overrides.jobTitle ?? 'Analyst',
    mobilePhone: null,
    businessPhones: [],
    department: overrides.department ?? null,
    companyName: overrides.companyName ?? null,
    assignedLicenseSkuIds: overrides.assignedLicenseSkuIds ?? ['sku-m365-e3'],
    directoryStatus: overrides.directoryStatus ?? 'active',
    completeness: overrides.completeness ?? { status: 'complete' },
    raw: {},
    ...overrides,
  };
}

function buildSnapshot(
  managedTenantId: string,
  entraTenantId: string,
  users: EntraDirectorySnapshotUser[],
  overrides: Partial<EntraDirectorySnapshot> = {}
): EntraDirectorySnapshot {
  return {
    snapshotId: `snap-${randomUUID().slice(0, 8)}`,
    revision: `snap_v1_${randomUUID().slice(0, 8)}`,
    collectedAt: new Date().toISOString(),
    entraTenantId,
    managedTenantId,
    connectionType: 'direct',
    readMode: 'full',
    membershipMode: 'transitive',
    deltaLink: null,
    priorSnapshotRevision: null,
    requestedGroupIds: [],
    users: {
      status: 'complete',
      pages: 1,
      reasons: [],
      items: users,
    },
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships: {},
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete: true,
    incompleteReasons: [],
    freshReadIdentityIds: [],
    ...overrides,
  };
}

describe('S17 — T017: Unauthorized Entra API access & two-PSA-tenant isolation with shared external IDs', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  async function seedPsaTenant(params: {
    label: string;
    sharedEntraTenantId: string;
    clientNames: string[];
  }) {
    const tenantId = randomUUID();
    const adminUserId = randomUUID();
    const managedTenantId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `T017 MSP ${params.label}`,
      email: `t017-${params.label}-${tenantId.slice(0, 6)}@example.test`,
      plan: 'enterprise',
    });

    await db('users').insert({
      tenant: tenantId,
      user_id: adminUserId,
      username: `t017-admin-${params.label}-${randomUUID().slice(0, 8)}`,
      email: `t017-admin-${params.label}-${tenantId.slice(0, 6)}@example.test`,
      hashed_password: 'hashed_password_placeholder',
      first_name: 'MSP',
      last_name: params.label,
      user_type: 'internal',
      is_inactive: false,
    });

    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: params.sharedEntraTenantId,
      display_name: `Shared External Directory (${params.label})`,
      primary_domain: 'shared-external.example.test',
      source_user_count: 10,
    });

    await db('entra_sync_settings').insert({
      tenant: tenantId,
      field_sync_config: JSON.stringify({ email: true, displayName: true }),
      user_filter_config: JSON.stringify({
        deactivateExcludedContacts: true,
        memberUsersOnly: false,
        licensedUsersOnly: false,
        importSharedMailboxes: false,
        exclusionPatterns: [],
        includeGroupIds: [],
        excludeGroupIds: [],
      }),
    });

    const clientIds: string[] = [];
    for (const clientName of params.clientNames) {
      const clientId = randomUUID();
      await db('clients').insert({
        tenant: tenantId,
        client_id: clientId,
        client_name: clientName,
        is_inactive: false,
      });
      clientIds.push(clientId);
    }

    return { tenantId, adminUserId, managedTenantId, clientIds };
  }

  beforeAll(async () => {
    admin = connectTo('postgres', 2);
    dbName = `entra_s17_t017_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    await admin.raw(`CREATE DATABASE "${dbName}"`);
    db = connectTo(dbName, 8);
    state.conn = db;
    await db.raw('select 1');

    const ceMigrationsDir = path.resolve(repoRoot, 'server', 'migrations');
    const eeMigrationsDir = path.resolve(repoRoot, 'ee', 'server', 'migrations');
    await db.migrate.latest({
      migrationSource: new OverlayMigrationSource([ceMigrationsDir, eeMigrationsDir]) as never,
    });
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    state.currentUser = null;
    state.activeTenantId = '';
    state.hasPermissionImpl.mockReset();
    state.hasPermissionImpl.mockResolvedValue(true);
    state.assertTierAccessImpl.mockReset();
    state.assertTierAccessImpl.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    await admin
      ?.raw(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`)
      .catch(() => undefined);
    await admin?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('1. Rejects unauthenticated (401), client-portal (403), missing system_settings read/update (403), missing client:create (403), and missing tier access (403) across Entra shared-directory API routes', async () => {
    const statusRoute = await import('../../app/api/integrations/entra/route');
    const mappingsRoute = await import('../../app/api/integrations/entra/mappings/route');
    const previewRoute = await import('../../app/api/integrations/entra/mappings/preview/route');
    const groupsRoute = await import('../../app/api/integrations/entra/mappings/groups/route');
    const confirmRoute = await import('../../app/api/integrations/entra/mappings/confirm/route');
    const unmapRoute = await import('../../app/api/integrations/entra/mappings/unmap/route');
    const remapRoute = await import('../../app/api/integrations/entra/mappings/remap/route');
    const preflightRoute = await import('../../app/api/integrations/entra/sync/preflight/route');

    const invokeAllReads = async () => [
      await statusRoute.GET(),
      await mappingsRoute.GET(new Request('http://localhost/api/integrations/entra/mappings')),
      await previewRoute.GET(),
      await groupsRoute.GET(
        new Request('http://localhost/api/integrations/entra/mappings/groups?managedTenantId=mt-1')
      ),
    ];

    const invokeAllWrites = async () => [
      await confirmRoute.POST(
        new Request('http://localhost/api/integrations/entra/mappings/confirm', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mappings: [] }),
        })
      ),
      await unmapRoute.POST(
        new Request('http://localhost/api/integrations/entra/mappings/unmap', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mappingId: randomUUID(), expectedRevision: 1 }),
        })
      ),
      await remapRoute.POST(
        new Request('http://localhost/api/integrations/entra/mappings/remap', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mappingId: randomUUID(),
            targetClientId: randomUUID(),
            expectedRevision: 1,
          }),
        })
      ),
      await preflightRoute.POST(
        new Request('http://localhost/api/integrations/entra/sync/preflight', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ managedTenantId: randomUUID() }),
        })
      ),
    ];

    // 1a. Unauthenticated -> 401 across every read & write route
    state.currentUser = null;
    for (const res of [...(await invokeAllReads()), ...(await invokeAllWrites())]) {
      expect(res.status).toBe(401);
    }

    // 1b. Client portal user -> 403 across every read & write route
    state.currentUser = {
      user_id: randomUUID(),
      tenant: randomUUID(),
      user_type: 'client',
    };
    for (const res of [...(await invokeAllReads()), ...(await invokeAllWrites())]) {
      expect(res.status).toBe(403);
    }

    // 1c. Internal user missing system_settings:read -> 403 on all read routes
    state.currentUser = {
      user_id: randomUUID(),
      tenant: randomUUID(),
      user_type: 'internal',
    };
    state.hasPermissionImpl.mockImplementation(
      async (_user: unknown, resource: unknown, action: unknown) =>
        !(resource === 'system_settings' && action === 'read')
    );
    for (const res of await invokeAllReads()) {
      expect(res.status).toBe(403);
    }

    // 1d. Internal user with system_settings:read but missing system_settings:update -> 403 on all write & preflight routes
    state.hasPermissionImpl.mockImplementation(
      async (_user: unknown, resource: unknown, action: unknown) =>
        !(resource === 'system_settings' && action === 'update')
    );
    for (const res of await invokeAllWrites()) {
      expect(res.status).toBe(403);
    }

    // 1e. Internal user with system_settings:update but missing client:create -> 403 on confirm with mappingState='create_new'
    state.hasPermissionImpl.mockImplementation(
      async (_user: unknown, resource: unknown, action: unknown) =>
        !(resource === 'client' && action === 'create')
    );
    const noClientCreateRes = await confirmRoute.POST(
      new Request('http://localhost/api/integrations/entra/mappings/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mappings: [{ managedTenantId: randomUUID(), mappingState: 'create_new' }],
        }),
      })
    );
    expect(noClientCreateRes.status).toBe(403);

    // 1f. Missing Enterprise tier entitlement -> 403 across reads & writes
    state.hasPermissionImpl.mockResolvedValue(true);
    state.assertTierAccessImpl.mockRejectedValue(
      new TierAccessError(TIER_FEATURES.ENTRA_SYNC, 'pro', 'solo')
    );
    for (const res of [...(await invokeAllReads()), ...(await invokeAllWrites())]) {
      expect(res.status).toBe(403);
    }
  });

  it('2. Rejects foreign-tenant clients and mappings against real PostgreSQL with zero cross-tenant mutations', async () => {
    const sharedEntraTenantId = `entra-foreign-${randomUUID()}`;
    const tenantA = await seedPsaTenant({
      label: 'foreign-a',
      sharedEntraTenantId,
      clientNames: ['Tenant A Alpha', 'Tenant A Beta'],
    });
    const tenantB = await seedPsaTenant({
      label: 'foreign-b',
      sharedEntraTenantId,
      clientNames: ['Tenant B Gamma', 'Tenant B Delta'],
    });

    // Seed live multi-client mappings in Tenant B using default live capability gate
    const tenantBConfirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantB.tenantId,
      userId: tenantB.adminUserId,
      mappings: [
        {
          managedTenantId: tenantB.managedTenantId,
          clientId: tenantB.clientIds[0],
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['gamma.shared.test'] },
        },
        {
          managedTenantId: tenantB.managedTenantId,
          clientId: tenantB.clientIds[1],
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['delta.shared.test'] },
        },
      ],
    });
    expect(tenantBConfirmed.confirmedMappings).toBe(2);
    const tenantBMapping0 = tenantBConfirmed.mappings![0];

    const tenantBBefore = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantB.tenantId })
      .orderBy('mapping_id');

    // Tenant A cannot confirm using Tenant B's clientId
    await expect(
      confirmEntraMappingsWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.adminUserId,
        mappings: [
          {
            managedTenantId: tenantA.managedTenantId,
            clientId: tenantB.clientIds[0],
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['alpha.shared.test'] },
          },
          {
            managedTenantId: tenantA.managedTenantId,
            clientId: tenantA.clientIds[0],
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['beta.shared.test'] },
          },
        ],
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof EntraMappingValidationError && err.code === 'CLIENT_NOT_FOUND'
    );

    // Tenant A cannot confirm targeting Tenant B's managedTenantId
    await expect(
      confirmEntraMappingsWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.adminUserId,
        mappings: [
          {
            managedTenantId: tenantB.managedTenantId,
            clientId: tenantA.clientIds[0],
            mappingState: 'mapped',
          },
        ],
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EntraMappingValidationError && err.code === 'MANAGED_TENANT_NOT_FOUND'
    );

    // Tenant A cannot inspect, unmap, or remap Tenant B's mappingId
    await expect(
      inspectEntraMappingAffectedLinksWithDb(db, {
        tenant: tenantA.tenantId,
        mappingId: tenantBMapping0.mappingId,
      })
    ).rejects.toMatchObject({ code: 'MAPPING_NOT_FOUND', status: 400 });

    await expect(
      unmapEntraMappingWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.adminUserId,
        mappingId: tenantBMapping0.mappingId,
        expectedRevision: tenantBMapping0.revision,
      })
    ).rejects.toMatchObject({ code: 'MAPPING_NOT_FOUND', status: 400 });

    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantA.tenantId,
        userId: tenantA.adminUserId,
        mappingId: tenantBMapping0.mappingId,
        targetClientId: tenantA.clientIds[0],
        expectedRevision: tenantBMapping0.revision,
      })
    ).rejects.toMatchObject({ code: 'MAPPING_NOT_FOUND', status: 400 });

    // Tenant A cannot run proposed preflight referencing Tenant B's clientId
    await expect(
      loadProposedDirectorySyncContextWithDb(db, {
        tenantId: tenantA.tenantId,
        managedTenantId: tenantA.managedTenantId,
        allowSharedDirectoryWrites: true,
        proposedMappings: [
          {
            clientId: tenantB.clientIds[0],
            partitionCriteria: { version: 1, emailDomains: ['alpha.shared.test'] },
          },
          {
            clientId: tenantA.clientIds[0],
            partitionCriteria: { version: 1, emailDomains: ['beta.shared.test'] },
          },
        ],
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof EntraMappingValidationError && err.code === 'CLIENT_NOT_FOUND'
    );

    // Tenant B rows remain completely untouched
    const tenantBAfter = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantB.tenantId })
      .orderBy('mapping_id');
    expect(tenantBAfter).toEqual(tenantBBefore);
  });

  it('3. Isolates two PSA tenants sharing identical external Entra IDs across license projections, confirmed departures, and single-tenant incomplete Graph reads', async () => {
    const sharedEntraTenantId = `entra-shared-external-${randomUUID()}`;
    const sharedGroupAlpha = randomUUID();
    const sharedGroupBeta = randomUUID();
    const sharedObjAlice = randomUUID();
    const sharedObjBob = randomUUID();
    const sharedObjCarol = randomUUID();

    const tenantA = await seedPsaTenant({
      label: 'iso-a',
      sharedEntraTenantId,
      clientNames: ['MSP-A Alpha Co', 'MSP-A Beta Co'],
    });
    const tenantB = await seedPsaTenant({
      label: 'iso-b',
      sharedEntraTenantId,
      clientNames: ['MSP-B Alpha Co', 'MSP-B Beta Co'],
    });

    // Both PSA tenants persist multi-client mappings using the DEFAULT live capability gate
    // sharing the exact same external group IDs and email domains.
    const confirmedA = await confirmEntraMappingsWithDb(db, {
      tenant: tenantA.tenantId,
      userId: tenantA.adminUserId,
      mappings: [
        {
          managedTenantId: tenantA.managedTenantId,
          clientId: tenantA.clientIds[0],
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [sharedGroupAlpha],
            emailDomains: ['alpha.shared-iso.test'],
          },
          deactivateExcludedContacts: true,
        },
        {
          managedTenantId: tenantA.managedTenantId,
          clientId: tenantA.clientIds[1],
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [sharedGroupBeta],
            emailDomains: ['beta.shared-iso.test'],
          },
          deactivateExcludedContacts: true,
        },
      ],
    });
    expect(confirmedA.confirmedMappings).toBe(2);

    const confirmedB = await confirmEntraMappingsWithDb(db, {
      tenant: tenantB.tenantId,
      userId: tenantB.adminUserId,
      mappings: [
        {
          managedTenantId: tenantB.managedTenantId,
          clientId: tenantB.clientIds[0],
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [sharedGroupAlpha],
            emailDomains: ['alpha.shared-iso.test'],
          },
          deactivateExcludedContacts: true,
        },
        {
          managedTenantId: tenantB.managedTenantId,
          clientId: tenantB.clientIds[1],
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [sharedGroupBeta],
            emailDomains: ['beta.shared-iso.test'],
          },
          deactivateExcludedContacts: true,
        },
      ],
    });
    expect(confirmedB.confirmedMappings).toBe(2);

    // Verify non-collapsing readers stay tenant-scoped
    const listedA = await listConfirmedEntraMappingsWithDb(db, tenantA.tenantId);
    const listedB = await listConfirmedEntraMappingsWithDb(db, tenantB.tenantId);
    expect(listedA.map((m) => m.clientId).sort()).toEqual([...tenantA.clientIds].sort());
    expect(listedB.map((m) => m.clientId).sort()).toEqual([...tenantB.clientIds].sort());

    const makeHealthySnapshot = (managedTenantId: string, extraUsers: EntraDirectorySnapshotUser[] = []) => {
      const alice = buildSnapshotUser(
        sharedEntraTenantId,
        sharedObjAlice,
        'alice@alpha.shared-iso.test',
        {
          displayName: 'Alice Shared',
          assignedLicenseSkuIds: ['sku-e5', 'sku-teams'],
        }
      );
      const bob = buildSnapshotUser(
        sharedEntraTenantId,
        sharedObjBob,
        'bob@beta.shared-iso.test',
        {
          displayName: 'Bob Shared',
          assignedLicenseSkuIds: ['sku-e3'],
        }
      );
      return buildSnapshot(managedTenantId, sharedEntraTenantId, [alice, bob, ...extraUsers], {
        requestedGroupIds: [sharedGroupAlpha, sharedGroupBeta],
        groupMemberships: {
          [sharedGroupAlpha]: {
            groupId: sharedGroupAlpha,
            status: 'known',
            pages: 1,
            memberObjectIds: [sharedObjAlice, ...extraUsers.map((u) => u.entraObjectId)],
          },
          [sharedGroupBeta]: {
            groupId: sharedGroupBeta,
            status: 'known',
            pages: 1,
            memberObjectIds: [sharedObjBob],
          },
        },
      });
    };

    // 3a. Initial healthy sync in both PSA tenants using the exact same external object IDs
    const snapAInitial = makeHealthySnapshot(tenantA.managedTenantId);
    const snapBInitial = makeHealthySnapshot(tenantB.managedTenantId, [
      buildSnapshotUser(sharedEntraTenantId, sharedObjCarol, 'carol@alpha.shared-iso.test', {
        displayName: 'Carol Only In B',
        assignedLicenseSkuIds: ['sku-e5'],
      }),
    ]);

    state.activeTenantId = tenantA.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenantA.tenantId,
      managedTenantId: tenantA.managedTenantId,
      collectSnapshot: async () => snapAInitial,
    });

    state.activeTenantId = tenantB.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenantB.tenantId,
      managedTenantId: tenantB.managedTenantId,
      collectSnapshot: async () => snapBInitial,
    });

    // 3b. Per-client license-holder projections are strictly isolated per PSA tenant
    const projA = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: tenantA.tenantId,
      managedTenantId: tenantA.managedTenantId,
      snapshot: snapAInitial,
    });
    const projB = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: tenantB.tenantId,
      managedTenantId: tenantB.managedTenantId,
      snapshot: snapBInitial,
    });

    expect(projA.complete).toBe(true);
    expect(projB.complete).toBe(true);
    expect(projA.clients.map((c) => c.clientId).sort()).toEqual([...tenantA.clientIds].sort());
    expect(projB.clients.map((c) => c.clientId).sort()).toEqual([...tenantB.clientIds].sort());

    const projAAlpha = projA.clients.find((c) => c.clientId === tenantA.clientIds[0])!;
    const projBAlpha = projB.clients.find((c) => c.clientId === tenantB.clientIds[0])!;
    expect(projAAlpha.holders.map((h) => h.entraObjectId)).toEqual([sharedObjAlice]);
    expect(projBAlpha.holders.map((h) => h.entraObjectId).sort()).toEqual(
      [sharedObjAlice, sharedObjCarol].sort()
    );

    // 3c. Confirmed departure of sharedObjAlice in Tenant A ONLY deactivates Tenant A's contact/link,
    // leaving Tenant B's contact, link, and projection completely untouched.
    const snapADeparted = buildSnapshot(
      tenantA.managedTenantId,
      sharedEntraTenantId,
      [
        buildSnapshotUser(sharedEntraTenantId, sharedObjAlice, 'alice@alpha.shared-iso.test', {
          displayName: 'Alice Shared',
          accountEnabled: false,
          directoryStatus: 'deleted',
          assignedLicenseSkuIds: [],
          assignedLicenseCount: 0,
        }),
        buildSnapshotUser(sharedEntraTenantId, sharedObjBob, 'bob@beta.shared-iso.test', {
          displayName: 'Bob Shared',
          assignedLicenseSkuIds: ['sku-e3'],
        }),
      ],
      {
        requestedGroupIds: [sharedGroupAlpha, sharedGroupBeta],
        groupMemberships: {
          [sharedGroupAlpha]: { groupId: sharedGroupAlpha, status: 'known', pages: 1, memberObjectIds: [] },
          [sharedGroupBeta]: {
            groupId: sharedGroupBeta,
            status: 'known',
            pages: 1,
            memberObjectIds: [sharedObjBob],
          },
        },
      }
    );

    state.activeTenantId = tenantA.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenantA.tenantId,
      managedTenantId: tenantA.managedTenantId,
      collectSnapshot: async () => snapADeparted,
    });

    const tenantAAliceLink = await db('entra_contact_links')
      .where({ tenant: tenantA.tenantId, entra_object_id: sharedObjAlice })
      .first();
    expect(tenantAAliceLink).toBeDefined();
    expect(tenantAAliceLink.is_active).toBe(false);

    const tenantAAliceContact = await db('contacts')
      .where({ tenant: tenantA.tenantId, contact_name_id: tenantAAliceLink.contact_name_id })
      .first();
    expect(tenantAAliceContact.is_inactive).toBe(true);

    // Tenant B's link & contact for the EXACT same entra_object_id are untouched & active
    const tenantBAliceLink = await db('entra_contact_links')
      .where({ tenant: tenantB.tenantId, entra_object_id: sharedObjAlice })
      .first();
    expect(tenantBAliceLink).toBeDefined();
    expect(tenantBAliceLink.is_active).toBe(true);
    expect(tenantBAliceLink.client_id).toBe(tenantB.clientIds[0]);

    const tenantBAliceContact = await db('contacts')
      .where({ tenant: tenantB.tenantId, contact_name_id: tenantBAliceLink.contact_name_id })
      .first();
    expect(tenantBAliceContact.is_inactive).toBe(false);

    // Tenant A projection excludes departed Alice; Tenant B projection still counts Alice
    const projAAfterDepart = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: tenantA.tenantId,
      managedTenantId: tenantA.managedTenantId,
      snapshot: snapADeparted,
    });
    expect(
      projAAfterDepart.clients.find((c) => c.clientId === tenantA.clientIds[0])!.holders
    ).toEqual([]);

    const projBAfterTenantADepart = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: tenantB.tenantId,
      managedTenantId: tenantB.managedTenantId,
      snapshot: snapBInitial,
    });
    expect(
      projBAfterTenantADepart.clients
        .find((c) => c.clientId === tenantB.clientIds[0])!
        .holders.map((h) => h.entraObjectId)
        .sort()
    ).toEqual([sharedObjAlice, sharedObjCarol].sort());

    // 3d. Incomplete / failed Graph read in Tenant A ONLY:
    // Tenant A defers decisions with ZERO inferred departures (Bob stays active) and marks
    // Tenant A's projection incomplete, while Tenant B's healthy read completes normally.
    const snapAIncomplete = buildSnapshot(tenantA.managedTenantId, sharedEntraTenantId, [], {
      users: {
        status: 'incomplete',
        pages: 1,
        reasons: ['page_fetch_failed'],
        items: [],
      },
      requestedGroupIds: [sharedGroupAlpha, sharedGroupBeta],
      groupMemberships: {
        [sharedGroupAlpha]: {
          groupId: sharedGroupAlpha,
          status: 'unknown',
          reason: 'group_read_failed',
        },
        [sharedGroupBeta]: {
          groupId: sharedGroupBeta,
          status: 'unknown',
          reason: 'group_read_failed',
        },
      },
      complete: false,
      incompleteReasons: ['page_fetch_failed', 'group_read_failed'],
    });

    state.activeTenantId = tenantA.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenantA.tenantId,
      managedTenantId: tenantA.managedTenantId,
      collectSnapshot: async () => snapAIncomplete,
    });

    // Zero inferred departures in Tenant A: Bob's active link & contact stay active
    const tenantABobLink = await db('entra_contact_links')
      .where({ tenant: tenantA.tenantId, entra_object_id: sharedObjBob })
      .first();
    expect(tenantABobLink).toBeDefined();
    expect(tenantABobLink.is_active).toBe(true);
    const tenantABobContact = await db('contacts')
      .where({ tenant: tenantA.tenantId, contact_name_id: tenantABobLink.contact_name_id })
      .first();
    expect(tenantABobContact.is_inactive).toBe(false);

    // Tenant A projection is explicitly marked incomplete
    const projAIncomplete = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: tenantA.tenantId,
      managedTenantId: tenantA.managedTenantId,
      snapshot: snapAIncomplete,
    });
    expect(projAIncomplete.complete).toBe(false);
    expect(projAIncomplete.incompleteReasons.length).toBeGreaterThan(0);
    for (const clientProj of projAIncomplete.clients) {
      expect(clientProj.complete).toBe(false);
    }

    // Tenant B's healthy read completes and projects normally
    const snapBHealthyFollowup = makeHealthySnapshot(tenantB.managedTenantId, [
      buildSnapshotUser(sharedEntraTenantId, sharedObjCarol, 'carol@alpha.shared-iso.test', {
        displayName: 'Carol Only In B',
        assignedLicenseSkuIds: ['sku-e5'],
      }),
    ]);
    state.activeTenantId = tenantB.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenantB.tenantId,
      managedTenantId: tenantB.managedTenantId,
      collectSnapshot: async () => snapBHealthyFollowup,
    });

    const projBHealthy = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: tenantB.tenantId,
      managedTenantId: tenantB.managedTenantId,
      snapshot: snapBHealthyFollowup,
    });
    expect(projBHealthy.complete).toBe(true);
    expect(projBHealthy.incompleteReasons).toEqual([]);
    expect(
      projBHealthy.clients.find((c) => c.clientId === tenantB.clientIds[0])!.holders
    ).toHaveLength(2);
    expect(
      projBHealthy.clients.find((c) => c.clientId === tenantB.clientIds[1])!.holders
    ).toHaveLength(1);
  });
});
