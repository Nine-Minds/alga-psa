/**
 * PostgreSQL integration tests for Slice S17 (T018):
 *   1. Legacy single-client regression unchanged (both with explicit
 *      `allowSharedDirectoryWrites: false` rollback posture and with default
 *      live writes): unpartitioned single-client mapping confirms, updates,
 *      syncs, and reloads without requiring partition selectors.
 *   2. Live four-client acceptance flow against real PostgreSQL with a
 *      simulated Graph directory using the DEFAULT live capability gate (zero
 *      `allowSharedDirectoryWrites: true` overrides):
 *      - Persist 4 clients under 1 managed directory with explicit positive
 *        selectors and per-row exclusion + portal policies; reload via readers.
 *      - Dry-run preflight writes zero domain/queue rows and matches real sync
 *        outcomes.
 *      - Real sync: joins across all 4 clients, update with email rename.
 *      - Overlap conflict queued once across repeated syncs, prior link held,
 *        then cleared after rule/membership correction.
 *      - Transfers with both `deactivateExcludedContacts: true` and `false`.
 *      - Isolated leaver leaves sibling clients untouched.
 *      - Per-client license-holder projection with zero double-counting across
 *        all 4 clients.
 *      - Microsoft portal sign-in & denial per client (including post-transfer).
 *
 * Covers plan pl-f9418610 features F045, F046 and test T018.
 * Runs against a throwaway PostgreSQL database with full CE + EE migrations.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({
  nextAuthSecret: 't018-acceptance-nextauth-secret',
  conn: null as unknown as Knex,
  activeTenantId: '' as string,
  activeSnapshot: null as any,
  cookies: new Map<string, string>(),
}));
const T018_NEXTAUTH_SECRET = state.nextAuthSecret;

vi.mock('next-auth/providers/credentials', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/keycloak', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/google', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/azure-ad', () => ({
  default: (config: Record<string, unknown>) => ({ id: 'azure-ad', ...config }),
}));

vi.mock('next/headers.js', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = state.cookies.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (
      nameOrObj: string | { name: string; value: string; maxAge?: number },
      value?: string
    ) => {
      if (typeof nameOrObj === 'string') {
        state.cookies.set(nameOrObj, value ?? '');
      } else if (nameOrObj && typeof nameOrObj.name === 'string') {
        if (nameOrObj.maxAge === 0) {
          state.cookies.delete(nameOrObj.name);
        } else {
          state.cookies.set(nameOrObj.name, nameOrObj.value ?? '');
        }
      }
    },
    delete: (name: string) => {
      state.cookies.delete(name);
    },
  }),
  headers: async () => new Headers(),
}));

vi.mock('server/src/lib/auth/sessionCookies', () => ({
  getNextAuthSecret: async () => state.nextAuthSecret,
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, isEnterprise: true };
});

vi.mock('@alga-psa/core/secrets', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const appSecrets: Record<string, string> = {
    NEXTAUTH_SECRET: state.nextAuthSecret,
    MICROSOFT_OAUTH_CLIENT_ID: 't018-microsoft-client-id',
    MICROSOFT_OAUTH_CLIENT_SECRET: 't018-microsoft-client-secret',
    MICROSOFT_OAUTH_TENANT_ID: 'common',
  };
  return {
    ...actual,
    getSecretProviderInstance: async () => ({
      getAppSecret: async (key: string) => appSecrets[key],
      getTenantSecret: async () => undefined,
    }),
  };
});

vi.mock('@alga-psa/auth/session', () => ({
  getNextAuthSecret: async () => state.nextAuthSecret,
  getNextAuthSecretSync: () => state.nextAuthSecret,
  getSessionCookieConfig: () => ({ name: 'authjs.session-token', options: {} }),
  getSessionMaxAge: () => 60 * 60,
  isSecureCookieEnvironment: () => false,
  withDevPortSuffix: (value: string) => value,
}));

vi.mock('@alga-psa/auth/lib/sso/enterpriseRegistryEntry', () => ({
  loadEnterpriseSsoProviderRegistryImpl: async () => null,
}));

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
    getTenantSlugForTenant: async (tenantId: string) => {
      const hex = tenantId.replace(/-/g, '').toLowerCase();
      return `${hex.slice(0, 6)}-${hex.slice(-6)}`;
    },
  };
});

vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: () => ({
    connectionType: 'direct',
    collectDirectorySnapshot: async () => state.activeSnapshot,
    listSecurityGroupMemberIds: async () => new Set<string>(),
  }),
}));

vi.mock('server-only', () => ({}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishUnregisteredEventType: async () => undefined,
  publishEvent: async () => undefined,
  publishWorkflowEvent: async () => undefined,
}));

import {
  ENTRA_SHARED_DIRECTORY_WRITES_ENABLED,
  isEntraSharedDirectoryWritesEnabled,
} from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import { confirmEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import { listConfirmedEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmedMappingsService';
import { readDirectoryLicenseHoldersWithDb } from '@ee/lib/integrations/entra/projection';
import {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  listOpenEntraReconciliationQueue,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import { runManagedDirectorySyncWithDb } from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { runEntraPreflight } from '@ee/lib/integrations/entra/sync/preflightService';
import {
  EntraTransitionEffectRegistry,
  registerEntraClientPortalTransitionEffect,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import {
  findOAuthAccountLink,
  listOAuthAccountLinksForUser,
  upsertOAuthAccountLink,
} from '@ee/lib/auth/oauthAccountLinks';
import {
  applyOAuthAccountHints,
  decodeOAuthJwtPayload,
  mapOAuthProfileToExtendedUser,
} from '@ee/lib/auth/ssoProviders';
import { isAutoLinkEnabledForTenant } from '@ee/lib/auth/ssoAutoLink';
import { registerSSOProvider, resetSSORegistry } from '@alga-psa/auth/lib/sso/registry';
import {
  CLIENT_PORTAL_SSO_RESOLUTION_COOKIE,
  createSignedClientPortalSsoResolutionCookie,
} from '@alga-psa/auth/lib/sso/clientPortalSsoResolution';
import { buildAuthOptions } from '@alga-psa/auth/nextAuthOptions';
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
    displayName: overrides.displayName ?? `User ${entraObjectId.slice(0, 8)}`,
    givenName: overrides.givenName ?? 'Test',
    surname: overrides.surname ?? 'User',
    accountEnabled: overrides.accountEnabled ?? true,
    userType: overrides.userType ?? 'Member',
    assignedLicenseCount: overrides.assignedLicenseCount ?? 1,
    jobTitle: overrides.jobTitle ?? 'Specialist',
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

function buildUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' }), 'utf8').toString(
    'base64url'
  );
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${header}.${body}.sig`;
}

describe('S17 — T018: Single-client regression & live four-client acceptance flow', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    vi.stubEnv('NEXTAUTH_SECRET', T018_NEXTAUTH_SECRET);
    admin = connectTo('postgres', 2);
    dbName = `entra_s17_t018_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    await admin.raw(`CREATE DATABASE "${dbName}"`);
    db = connectTo(dbName, 8);
    state.conn = db;
    await db.raw('select 1');

    const ceMigrationsDir = path.resolve(repoRoot, 'server', 'migrations');
    const eeMigrationsDir = path.resolve(repoRoot, 'ee', 'server', 'migrations');
    await db.migrate.latest({
      migrationSource: new OverlayMigrationSource([ceMigrationsDir, eeMigrationsDir]) as never,
    });

    resetSSORegistry();
    registerSSOProvider({
      mapOAuthProfileToExtendedUser,
      applyOAuthAccountHints,
      decodeOAuthJwtPayload,
      findOAuthAccountLink,
      listOAuthAccountLinksForUser,
      upsertOAuthAccountLink,
      isAutoLinkEnabledForTenant,
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    resetSSORegistry();
    await db?.destroy().catch(() => undefined);
    await admin
      ?.raw(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`)
      .catch(() => undefined);
    await admin?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  async function seedWorkspace(label: string, clientNames: string[]) {
    const tenantId = randomUUID();
    const adminUserId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-${label}-${randomUUID().slice(0, 8)}`;

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `T018 MSP ${label}`,
      email: `t018-${label}-${tenantId.slice(0, 6)}@example.test`,
      plan: 'enterprise',
    });

    await db('tenant_settings').insert({
      tenant: tenantId,
      settings: JSON.stringify({
        supportEmail: `support-${label}@example.test`,
        sso: {
          clientPortalEntraProvisioningMode: 'disabled',
          clientPortalDefaultRoleName: 'User',
          deactivateEntraManagedPortalUsersOnEntitlementRemoval: true,
        },
      }),
    });

    await db('roles').insert([
      {
        tenant: tenantId,
        role_id: randomUUID(),
        role_name: 'User',
        description: 'Client portal user',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: randomUUID(),
        role_name: 'Approver',
        description: 'Client portal approver',
        client: true,
      },
    ]);

    await db('users').insert({
      tenant: tenantId,
      user_id: adminUserId,
      username: `t018-admin-${label}-${randomUUID().slice(0, 8)}`,
      email: `t018-admin-${label}@example.test`,
      hashed_password: 'hashed_password_placeholder',
      first_name: 'MSP',
      last_name: 'Admin',
      user_type: 'internal',
      is_inactive: false,
    });

    await db('entra_partner_connections').insert({
      tenant: tenantId,
      connection_id: randomUUID(),
      connection_type: 'direct',
      status: 'connected',
      is_active: true,
    });

    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: `Managed Directory (${label})`,
      primary_domain: `${label}.example.test`,
      source_user_count: 20,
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
    for (const name of clientNames) {
      const clientId = randomUUID();
      await db('clients').insert({
        tenant: tenantId,
        client_id: clientId,
        client_name: name,
        is_inactive: false,
      });
      clientIds.push(clientId);
    }

    return { tenantId, adminUserId, managedTenantId, entraTenantId, clientIds };
  }

  async function runMicrosoftClientSignIn(params: {
    email: string;
    tenantId: string;
    oid: string;
    tid: string;
  }) {
    state.cookies.clear();
    const portalCookie = createSignedClientPortalSsoResolutionCookie({
      tenantId: params.tenantId,
      provider: 'azure-ad',
      secret: T018_NEXTAUTH_SECRET,
    });
    state.cookies.set(CLIENT_PORTAL_SSO_RESOLUTION_COOKIE, portalCookie.value);

    const authOptions = await buildAuthOptions();
    const azureProvider = (authOptions.providers as any[]).find(
      (provider) => provider?.id === 'azure-ad'
    );
    const mapped = await azureProvider.profile({
      email: params.email,
      oid: params.oid,
      tid: params.tid,
    });

    const signInCallback = authOptions.callbacks!.signIn!;
    const signInResult = await signInCallback({
      user: { ...mapped } as any,
      account: {
        provider: 'azure-ad',
        providerAccountId: mapped.id || undefined,
        id_token: buildUnsignedJwt({
          email: params.email,
          oid: params.oid,
          tid: params.tid,
        }),
      } as any,
      credentials: undefined,
      profile: undefined,
    } as any);

    return { mapped, signInResult };
  }

  it('1. Legacy single-client path remains unchanged with both allowSharedDirectoryWrites: false and default live writes', async () => {
    expect(ENTRA_SHARED_DIRECTORY_WRITES_ENABLED).toBe(true);
    expect(isEntraSharedDirectoryWritesEnabled()).toBe(true);

    const ws = await seedWorkspace('single-legacy', ['Solo Client Inc']);
    const [soloClientId] = ws.clientIds;
    const objSolo = randomUUID();

    // Confirm unpartitioned single-client mapping with closed rollback gate
    const closedSave = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      allowSharedDirectoryWrites: false,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: soloClientId,
          mappingState: 'mapped',
        },
      ],
    });
    expect(closedSave.confirmedMappings).toBe(1);
    const initialMapping = closedSave.mappings![0];
    expect(initialMapping.revision).toBe(1);

    // Update single-client mapping in place using default live capability (no partition selectors required)
    const liveUpdate = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappings: [
        {
          mappingId: initialMapping.mappingId,
          managedTenantId: ws.managedTenantId,
          clientId: soloClientId,
          mappingState: 'mapped',
          expectedRevision: 1,
          confidenceScore: 95,
        },
      ],
    });
    expect(liveUpdate.confirmedMappings).toBe(1);

    const reloaded = await listConfirmedEntraMappingsWithDb(db, ws.tenantId, {
      managedTenantId: ws.managedTenantId,
    });
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({
      mappingId: initialMapping.mappingId,
      clientId: soloClientId,
      partitionCriteria: null,
      revision: 2,
    });

    // Sync unpartitioned single-client directory
    state.activeTenantId = ws.tenantId;
    const snap = buildSnapshot(ws.managedTenantId, ws.entraTenantId, [
      buildSnapshotUser(ws.entraTenantId, objSolo, 'solo.user@single-legacy.example.test', {
        displayName: 'Solo User',
      }),
    ]);
    await runManagedDirectorySyncWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      collectSnapshot: async () => snap,
    });

    const link = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, entra_object_id: objSolo, is_active: true })
      .first();
    expect(link).toBeDefined();
    expect(link.client_id).toBe(soloClientId);
  });

  it('2. Live four-client acceptance flow: persist & reload, zero-write preflight parity, joins/updates, overlap conflict + recovery, dual-policy transfers, isolated leaver, zero double-count license projection, and Microsoft portal sign-in/denial', async () => {
    const ws = await seedWorkspace('four-client', [
      '01 North Ops',
      '02 South Retail',
      '03 East Legal',
      '04 West Labs',
    ]);
    const [clientNorth, clientSouth, clientEast, clientWest] = ws.clientIds;
    state.activeTenantId = ws.tenantId;

    const grpNorth = randomUUID();
    const grpWest = randomUUID();
    const grpPortalNorth = randomUUID();
    const grpPortalSouth = randomUUID();
    const grpPortalWest = randomUUID();

    // Step 2a: Persist 4 clients under 1 managed directory using DEFAULT live capability gate (no allowSharedDirectoryWrites override!)
    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientNorth,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [grpNorth],
            departments: ['Operations'],
          },
          deactivateExcludedContacts: true,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: grpPortalNorth,
          clientPortalEntitlementMembershipMode: 'transitive',
          clientPortalDefaultRoleName: 'User',
        },
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientSouth,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            emailDomains: ['south.holding.test'],
          },
          deactivateExcludedContacts: false,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: grpPortalSouth,
          clientPortalEntitlementMembershipMode: 'transitive',
          clientPortalDefaultRoleName: 'Approver',
        },
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientEast,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            upnSuffixes: ['east.holding.test'],
            companyNames: ['East Legal LLP'],
          },
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'disabled',
        },
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientWest,
          mappingState: 'mapped',
          partitionCriteria: {
            version: 1,
            groupIds: [grpWest],
          },
          deactivateExcludedContacts: null,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: grpPortalWest,
          clientPortalEntitlementMembershipMode: 'transitive',
          clientPortalDefaultRoleName: 'User',
        },
      ],
    });
    expect(confirmed.confirmedMappings).toBe(4);

    // Reload via non-collapsing reader
    const reloaded = await listConfirmedEntraMappingsWithDb(db, ws.tenantId, {
      managedTenantId: ws.managedTenantId,
    });
    expect(reloaded).toHaveLength(4);
    expect(reloaded.find((m) => m.clientId === clientNorth)?.deactivateExcludedContacts).toBe(true);
    expect(reloaded.find((m) => m.clientId === clientSouth)?.deactivateExcludedContacts).toBe(false);
    expect(reloaded.find((m) => m.clientId === clientEast)?.deactivateExcludedContacts).toBeNull();
    expect(reloaded.find((m) => m.clientId === clientWest)?.deactivateExcludedContacts).toBeNull();

    // Identities across all 4 clients
    const objNora = randomUUID(); // North Ops (entitled portal, later transfers to East with deactivateExcludedContacts: true)
    const objSam = randomUUID(); // South Retail (entitled portal, later transfers to West with deactivateExcludedContacts: false)
    const objEli = randomUUID(); // East Legal (no portal, later isolated leaver)
    const objWendy = randomUUID(); // West Labs (entitled portal, later email rename)
    const objOwen = randomUUID(); // North Ops initially, then triggers overlap conflict with South, then resolved

    const buildInitialSnapshot = () =>
      buildSnapshot(
        ws.managedTenantId,
        ws.entraTenantId,
        [
          buildSnapshotUser(ws.entraTenantId, objNora, 'nora@holding.test', {
            displayName: 'Nora North',
            department: 'Operations',
            assignedLicenseSkuIds: ['sku-e5', 'sku-copilot'],
          }),
          buildSnapshotUser(ws.entraTenantId, objSam, 'sam@south.holding.test', {
            displayName: 'Sam South',
            assignedLicenseSkuIds: ['sku-e3'],
          }),
          buildSnapshotUser(ws.entraTenantId, objEli, 'eli@east-mail.test', {
            userPrincipalName: 'eli@east.holding.test',
            displayName: 'Eli East',
            companyName: 'East Legal LLP',
            assignedLicenseSkuIds: ['sku-e3', 'sku-e5'],
          }),
          buildSnapshotUser(ws.entraTenantId, objWendy, 'wendy@holding.test', {
            displayName: 'Wendy West',
            assignedLicenseSkuIds: ['sku-e5'],
          }),
          buildSnapshotUser(ws.entraTenantId, objOwen, 'owen@holding.test', {
            displayName: 'Owen Ops',
            department: 'Operations',
            assignedLicenseSkuIds: ['sku-e3'],
          }),
        ],
        {
          requestedGroupIds: [grpNorth, grpWest, grpPortalNorth, grpPortalSouth, grpPortalWest],
          groupMemberships: {
            [grpNorth]: { groupId: grpNorth, status: 'known', pages: 1, memberObjectIds: [objNora, objOwen] },
            [grpWest]: { groupId: grpWest, status: 'known', pages: 1, memberObjectIds: [objWendy] },
            [grpPortalNorth]: { groupId: grpPortalNorth, status: 'known', pages: 1, memberObjectIds: [objNora] },
            [grpPortalSouth]: { groupId: grpPortalSouth, status: 'known', pages: 1, memberObjectIds: [objSam] },
            [grpPortalWest]: { groupId: grpPortalWest, status: 'known', pages: 1, memberObjectIds: [objWendy] },
          },
        }
      );

    const snapshotDomainCounts = async () => {
      const [contacts, links, queue, portalUsers, effects] = await Promise.all([
        db('contacts').where({ tenant: ws.tenantId }).count<{ count: string }>('* as count').first(),
        db('entra_contact_links').where({ tenant: ws.tenantId }).count<{ count: string }>('* as count').first(),
        db('entra_contact_reconciliation_queue').where({ tenant: ws.tenantId }).count<{ count: string }>('* as count').first(),
        db('users').where({ tenant: ws.tenantId, user_type: 'client' }).count<{ count: string }>('* as count').first(),
        db('entra_transition_pending_effects').where({ tenant: ws.tenantId }).count<{ count: string }>('* as count').first(),
      ]);
      return {
        contacts: Number(contacts?.count ?? 0),
        links: Number(links?.count ?? 0),
        queue: Number(queue?.count ?? 0),
        portalUsers: Number(portalUsers?.count ?? 0),
        effects: Number(effects?.count ?? 0),
      };
    };

    // Step 2b: Dry-run preflight writes ZERO domain/queue rows and matches real sync outcomes
    const initialSnap = buildInitialSnapshot();
    const countsBeforePreflight = await snapshotDomainCounts();
    const preflight = await runEntraPreflight({
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      snapshotOverride: initialSnap,
    });
    expect(await snapshotDomainCounts()).toEqual(countsBeforePreflight);
    expect(preflight.directoryPreview?.isSharedDirectory).toBe(true);
    expect(preflight.directoryPreview?.clients).toHaveLength(4);
    expect(
      preflight.directoryPreview?.clients.find((c) => c.clientId === clientNorth)?.joins.createdCount
    ).toBe(2);
    expect(
      preflight.directoryPreview?.clients.find((c) => c.clientId === clientSouth)?.joins.createdCount
    ).toBe(1);
    expect(
      preflight.directoryPreview?.clients.find((c) => c.clientId === clientEast)?.joins.createdCount
    ).toBe(1);
    expect(
      preflight.directoryPreview?.clients.find((c) => c.clientId === clientWest)?.joins.createdCount
    ).toBe(1);

    // Step 2c: Real initial sync across all 4 clients (with portal transition effect registry)
    const effectRegistry = new EntraTransitionEffectRegistry();
    registerEntraClientPortalTransitionEffect(effectRegistry);

    await runManagedDirectorySyncWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      effectRegistry,
      collectSnapshot: async () => initialSnap,
    });

    const activeLinksAfterJoin = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, is_active: true })
      .select('entra_object_id', 'client_id', 'contact_name_id');
    expect(activeLinksAfterJoin).toHaveLength(5);
    const ownerByObj = Object.fromEntries(
      activeLinksAfterJoin.map((row) => [String(row.entra_object_id), String(row.client_id)])
    );
    expect(ownerByObj).toEqual({
      [objNora]: clientNorth,
      [objOwen]: clientNorth,
      [objSam]: clientSouth,
      [objEli]: clientEast,
      [objWendy]: clientWest,
    });

    // Verify Microsoft portal sign-in per client (entitled users succeed, unentitled user denied)
    const noraSignIn = await runMicrosoftClientSignIn({
      email: 'nora@holding.test',
      tenantId: ws.tenantId,
      oid: objNora,
      tid: ws.entraTenantId,
    });
    expect(noraSignIn.signInResult).toBe(true);
    expect(noraSignIn.mapped.clientId).toBe(clientNorth);

    const samSignIn = await runMicrosoftClientSignIn({
      email: 'sam@south.holding.test',
      tenantId: ws.tenantId,
      oid: objSam,
      tid: ws.entraTenantId,
    });
    expect(samSignIn.signInResult).toBe(true);
    expect(samSignIn.mapped.clientId).toBe(clientSouth);

    const wendySignIn = await runMicrosoftClientSignIn({
      email: 'wendy@holding.test',
      tenantId: ws.tenantId,
      oid: objWendy,
      tid: ws.entraTenantId,
    });
    expect(wendySignIn.signInResult).toBe(true);
    expect(wendySignIn.mapped.clientId).toBe(clientWest);

    // Owen is in North Ops but NOT in grpPortalNorth -> denied portal sign-in
    const owenSignIn = await runMicrosoftClientSignIn({
      email: 'owen@holding.test',
      tenantId: ws.tenantId,
      oid: objOwen,
      tid: ws.entraTenantId,
    });
    expect(owenSignIn.signInResult).not.toBe(true);

    // Eli is in East Legal (portal disabled) -> denied portal sign-in
    const eliSignIn = await runMicrosoftClientSignIn({
      email: 'eli@east-mail.test',
      tenantId: ws.tenantId,
      oid: objEli,
      tid: ws.entraTenantId,
    });
    expect(eliSignIn.signInResult).not.toBe(true);

    // Step 2d: Update via email rename (Wendy) + Overlap conflict (Owen matches North AND South)
    // Run overlap sync TWICE -> queued ONCE, prior link preserved!
    const wendyLinkBefore = activeLinksAfterJoin.find((l) => l.entra_object_id === objWendy)!;
    const overlapSnap = buildSnapshot(
      ws.managedTenantId,
      ws.entraTenantId,
      [
        buildSnapshotUser(ws.entraTenantId, objNora, 'nora@holding.test', {
          displayName: 'Nora North',
          department: 'Operations',
          assignedLicenseSkuIds: ['sku-e5', 'sku-copilot'],
        }),
        buildSnapshotUser(ws.entraTenantId, objSam, 'sam@south.holding.test', {
          displayName: 'Sam South',
          assignedLicenseSkuIds: ['sku-e3'],
        }),
        buildSnapshotUser(ws.entraTenantId, objEli, 'eli@east-mail.test', {
          userPrincipalName: 'eli@east.holding.test',
          displayName: 'Eli East',
          companyName: 'East Legal LLP',
          assignedLicenseSkuIds: ['sku-e3', 'sku-e5'],
        }),
        buildSnapshotUser(ws.entraTenantId, objWendy, 'wendy.renamed@holding.test', {
          displayName: 'Wendy West Renamed',
          assignedLicenseSkuIds: ['sku-e5'],
        }),
        // Owen now has south.holding.test email WHILE still in grpNorth + Operations -> overlaps North & South!
        buildSnapshotUser(ws.entraTenantId, objOwen, 'owen@south.holding.test', {
          displayName: 'Owen Ops',
          department: 'Operations',
          assignedLicenseSkuIds: ['sku-e3'],
        }),
      ],
      {
        requestedGroupIds: [grpNorth, grpWest, grpPortalNorth, grpPortalSouth, grpPortalWest],
        groupMemberships: {
          [grpNorth]: { groupId: grpNorth, status: 'known', pages: 1, memberObjectIds: [objNora, objOwen] },
          [grpWest]: { groupId: grpWest, status: 'known', pages: 1, memberObjectIds: [objWendy] },
          [grpPortalNorth]: { groupId: grpPortalNorth, status: 'known', pages: 1, memberObjectIds: [objNora] },
          [grpPortalSouth]: { groupId: grpPortalSouth, status: 'known', pages: 1, memberObjectIds: [objSam] },
          [grpPortalWest]: { groupId: grpPortalWest, status: 'known', pages: 1, memberObjectIds: [objWendy] },
        },
      }
    );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      effectRegistry,
      collectSnapshot: async () => overlapSnap,
    });
    await runManagedDirectorySyncWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      effectRegistry,
      collectSnapshot: async () => overlapSnap,
    });

    // Wendy updated in place by stable object ID (same contact_name_id, updated email)
    const wendyContact = await db('contacts')
      .where({ tenant: ws.tenantId, contact_name_id: wendyLinkBefore.contact_name_id })
      .first();
    expect(wendyContact.email).toBe('wendy.renamed@holding.test');

    // Owen conflict queued ONCE, prior North link held unchanged
    const openConflicts = await listOpenEntraReconciliationQueue(ws.tenantId, 50);
    const owenConflicts = openConflicts.filter(
      (item) =>
        item.managedTenantId === ws.managedTenantId &&
        item.entraObjectId === objOwen &&
        item.reason === ENTRA_OWNERSHIP_CONFLICT_REASON
    );
    expect(owenConflicts).toHaveLength(1);
    const owenLinkDuringConflict = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, entra_object_id: objOwen, is_active: true })
      .first();
    expect(owenLinkDuringConflict.client_id).toBe(clientNorth);

    // Step 2e: Correct overlap (Owen removed from grpNorth -> uniquely South),
    // PLUS Transfers with BOTH deactivateExcludedContacts settings:
    //   - Nora moves North (deactivateExcludedContacts: true) -> East
    //   - Sam moves South (deactivateExcludedContacts: false) -> West (entitled to grpPortalWest!)
    // PLUS Isolated leaver:
    //   - Eli confirmed deleted in East Legal
    const noraNorthLinkBefore = activeLinksAfterJoin.find((l) => l.entra_object_id === objNora)!;
    const samSouthLinkBefore = activeLinksAfterJoin.find((l) => l.entra_object_id === objSam)!;

    const finalSnap = buildSnapshot(
      ws.managedTenantId,
      ws.entraTenantId,
      [
        // Nora now matches East Legal only
        buildSnapshotUser(ws.entraTenantId, objNora, 'nora@holding.test', {
          userPrincipalName: 'nora@east.holding.test',
          displayName: 'Nora East',
          department: 'Legal',
          companyName: 'East Legal LLP',
          assignedLicenseSkuIds: ['sku-e5', 'sku-copilot'],
        }),
        // Sam now matches West Labs only (email domain changed out of south.holding.test, added to grpWest & grpPortalWest)
        buildSnapshotUser(ws.entraTenantId, objSam, 'sam@west.holding.test', {
          displayName: 'Sam West',
          assignedLicenseSkuIds: ['sku-e3', 'sku-west-addon'],
        }),
        // Eli confirmed deleted in Entra
        buildSnapshotUser(ws.entraTenantId, objEli, 'eli@east-mail.test', {
          userPrincipalName: 'eli@east.holding.test',
          displayName: 'Eli East',
          companyName: 'East Legal LLP',
          accountEnabled: false,
          directoryStatus: 'deleted',
          assignedLicenseSkuIds: [],
          assignedLicenseCount: 0,
        }),
        // Wendy stays in West Labs
        buildSnapshotUser(ws.entraTenantId, objWendy, 'wendy.renamed@holding.test', {
          displayName: 'Wendy West Renamed',
          assignedLicenseSkuIds: ['sku-e5'],
        }),
        // Owen removed from grpNorth -> uniquely South Retail
        buildSnapshotUser(ws.entraTenantId, objOwen, 'owen@south.holding.test', {
          displayName: 'Owen South',
          department: 'Retail',
          assignedLicenseSkuIds: ['sku-e3'],
        }),
      ],
      {
        requestedGroupIds: [grpNorth, grpWest, grpPortalNorth, grpPortalSouth, grpPortalWest],
        groupMemberships: {
          [grpNorth]: { groupId: grpNorth, status: 'known', pages: 1, memberObjectIds: [] },
          [grpWest]: { groupId: grpWest, status: 'known', pages: 1, memberObjectIds: [objWendy, objSam] },
          [grpPortalNorth]: { groupId: grpPortalNorth, status: 'known', pages: 1, memberObjectIds: [] },
          [grpPortalSouth]: { groupId: grpPortalSouth, status: 'known', pages: 1, memberObjectIds: [] },
          [grpPortalWest]: {
            groupId: grpPortalWest,
            status: 'known',
            pages: 1,
            memberObjectIds: [objWendy, objSam],
          },
        },
      }
    );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      effectRegistry,
      collectSnapshot: async () => finalSnap,
    });

    // Overlap conflict cleared automatically after rule/membership correction
    const remainingOpenConflicts = await listOpenEntraReconciliationQueue(ws.tenantId, 50);
    expect(
      remainingOpenConflicts.filter(
        (item) =>
          item.managedTenantId === ws.managedTenantId &&
          item.entraObjectId === objOwen &&
          item.reason === ENTRA_OWNERSHIP_CONFLICT_REASON
      )
    ).toHaveLength(0);

    // Transfer 1 (Nora: North -> East with deactivateExcludedContacts: true):
    // North contact deactivated, sole active link now in East, Nora loses portal sign-in (East has portal disabled)
    const noraNorthContact = await db('contacts')
      .where({ tenant: ws.tenantId, contact_name_id: noraNorthLinkBefore.contact_name_id })
      .first();
    expect(noraNorthContact.is_inactive).toBe(true);
    const noraActiveLinks = await db('entra_contact_links').where({
      tenant: ws.tenantId,
      entra_object_id: objNora,
      is_active: true,
    });
    expect(noraActiveLinks).toHaveLength(1);
    expect(noraActiveLinks[0].client_id).toBe(clientEast);

    const noraSignInAfterMove = await runMicrosoftClientSignIn({
      email: 'nora@holding.test',
      tenantId: ws.tenantId,
      oid: objNora,
      tid: ws.entraTenantId,
    });
    expect(noraSignInAfterMove.signInResult).not.toBe(true);

    // Transfer 2 (Sam: South -> West with deactivateExcludedContacts: false):
    // South contact RETAINED active locally, sole active link now in West, Sam signs into West portal!
    const samSouthContact = await db('contacts')
      .where({ tenant: ws.tenantId, contact_name_id: samSouthLinkBefore.contact_name_id })
      .first();
    expect(samSouthContact.is_inactive).toBe(false);
    const samActiveLinks = await db('entra_contact_links').where({
      tenant: ws.tenantId,
      entra_object_id: objSam,
      is_active: true,
    });
    expect(samActiveLinks).toHaveLength(1);
    expect(samActiveLinks[0].client_id).toBe(clientWest);

    const samSignInAfterMove = await runMicrosoftClientSignIn({
      email: 'sam@west.holding.test',
      tenantId: ws.tenantId,
      oid: objSam,
      tid: ws.entraTenantId,
    });
    expect(samSignInAfterMove.signInResult).toBe(true);
    expect(samSignInAfterMove.mapped.clientId).toBe(clientWest);

    // Isolated leaver (Eli in East Legal): deactivated, while sibling contacts remain active
    const eliLinks = await db('entra_contact_links').where({
      tenant: ws.tenantId,
      entra_object_id: objEli,
    });
    expect(eliLinks.every((l) => l.is_active === false)).toBe(true);
    const eliContact = await db('contacts')
      .where({ tenant: ws.tenantId, contact_name_id: eliLinks[0].contact_name_id })
      .first();
    expect(eliContact.is_inactive).toBe(true);

    // Step 2f: Per-client license-holder projection across all 4 clients -> ZERO double counting!
    const projection = await readDirectoryLicenseHoldersWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      snapshot: finalSnap,
    });
    expect(projection.complete).toBe(true);
    expect(projection.clients).toHaveLength(4);

    const seenHolderObjectIds = new Set<string>();
    const seenHolderSkuPairs = new Set<string>();
    for (const clientProj of projection.clients) {
      expect(clientProj.complete).toBe(true);
      for (const holder of clientProj.holders) {
        expect(seenHolderObjectIds.has(holder.entraObjectId)).toBe(false);
        seenHolderObjectIds.add(holder.entraObjectId);
        for (const sku of holder.assignedLicenseSkuIds) {
          const pair = `${holder.entraObjectId}::${sku}`;
          expect(seenHolderSkuPairs.has(pair)).toBe(false);
          seenHolderSkuPairs.add(pair);
        }
      }
    }

    // Departed Eli is excluded; the 4 active resolved holders appear in their exact single owners
    expect(seenHolderObjectIds.has(objEli)).toBe(false);
    expect(
      projection.clients.find((c) => c.clientId === clientNorth)!.holders.map((h) => h.entraObjectId)
    ).toEqual([]);
    expect(
      projection.clients.find((c) => c.clientId === clientSouth)!.holders.map((h) => h.entraObjectId)
    ).toEqual([objOwen]);
    expect(
      projection.clients.find((c) => c.clientId === clientEast)!.holders.map((h) => h.entraObjectId)
    ).toEqual([objNora]);
    expect(
      projection.clients
        .find((c) => c.clientId === clientWest)!
        .holders.map((h) => h.entraObjectId)
        .sort()
    ).toEqual([objSam, objWendy].sort());
  });
});
