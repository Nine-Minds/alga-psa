/**
 * PostgreSQL integration tests for Slice S10 ("A moved or departed user loses stale portal access"):
 *   Covers plan pl-f9418610 feature F034 and test T013 on an isolated throwaway
 *   PostgreSQL database with full CE + EE migrations.
 *   Never touches or resets the shared dev database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({
  nextAuthSecret: 't013-integration-nextauth-secret',
  conn: null as unknown as Knex,
  activeTenantId: '' as string,
  publishedWorkflowEvents: [] as Array<{ eventType: string; payload: Record<string, unknown> }>,
  cookies: new Map<string, string>(),
}));
const T013_NEXTAUTH_SECRET = state.nextAuthSecret;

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
    MICROSOFT_OAUTH_CLIENT_ID: 't013-microsoft-client-id',
    MICROSOFT_OAUTH_CLIENT_SECRET: 't013-microsoft-client-secret',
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

vi.mock('server-only', () => ({}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishUnregisteredEventType: async (event: {
    eventType: string;
    payload: Record<string, unknown>;
  }) => {
    state.publishedWorkflowEvents.push(event);
  },
  publishEvent: async () => undefined,
  publishWorkflowEvent: async () => undefined,
}));

import { UserSession } from '@alga-psa/db/models/UserSession';
import { getPermittedBillingProfileIds } from '../../../../../packages/client-portal/src/actions/client-portal-actions/clientBillingProfileAccess';
import { runManagedDirectorySyncWithDb } from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import {
  ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
  createEntraClientPortalTransitionEffectHandler,
  entraClientPortalTransitionEffectHandler,
} from '@ee/lib/integrations/entra/sync/clientPortalTransitionEffect';
import {
  EntraTransitionEffectRegistry,
  drainPendingEntraTransitionEffectsWithDb,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import { ENTRA_PORTAL_CONFLICT_REASON } from '@ee/lib/integrations/entra/reconciliationQueueService';
import {
  findOAuthAccountLink,
  listOAuthAccountLinksForUser,
  upsertOAuthAccountLink,
} from '@ee/lib/auth/oauthAccountLinks';
import {
  applyOAuthAccountHints,
  canUseUnmappedMicrosoftClientPortalContinuity,
  decodeOAuthJwtPayload,
  hasVerifiedCanonicalEntraContactLink,
  isOAuthMappingFailure,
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
      /* try next */
    }
  }
  if (configured && !configured.startsWith('/')) {
    return configured;
  }
  return 'postpass123';
}

const POSTGRES_PORT = Number(process.env.DB_PORT_ADMIN || process.env.DB_PORT || '5432');

function connectTo(database: string, maxPool = 6): Knex {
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
    userPrincipalName: email,
    email,
    displayName: overrides.displayName ?? `User ${entraObjectId.slice(0, 8)}`,
    givenName: overrides.givenName ?? 'Test',
    surname: overrides.surname ?? 'User',
    accountEnabled: true,
    userType: 'Member',
    assignedLicenseCount: 1,
    jobTitle: 'Engineer',
    mobilePhone: null,
    businessPhones: [],
    department: null,
    companyName: null,
    assignedLicenseSkuIds: ['sku-e3'],
    directoryStatus: 'active',
    completeness: { status: 'complete' },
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

describe('Entra portal transfer, exit invalidation, and sign-in continuity (S10 — F034, T013)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    vi.stubEnv('NEXTAUTH_SECRET', T013_NEXTAUTH_SECRET);
    dbName = `alga_entra_s10_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    admin = connectTo('postgres', 2);
    await admin.raw(`CREATE DATABASE "${dbName}"`);

    db = connectTo(dbName, 8);
    state.conn = db;

    const migrationSource = new OverlayMigrationSource([
      path.join(repoRoot, 'server', 'migrations'),
      path.join(repoRoot, 'ee', 'server', 'migrations'),
    ]);
    await db.migrate.latest({ migrationSource: migrationSource as any });

    resetSSORegistry();
    registerSSOProvider({
      mapOAuthProfileToExtendedUser,
      applyOAuthAccountHints,
      decodeOAuthJwtPayload,
      findOAuthAccountLink,
      listOAuthAccountLinksForUser,
      isAutoLinkEnabledForTenant,
      hasVerifiedCanonicalEntraContactLink,
      canUseUnmappedMicrosoftClientPortalContinuity,
      upsertOAuthAccountLink: async (input) => {
        await upsertOAuthAccountLink(input, db);
      },
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    if (admin && dbName) {
      await admin
        .raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [dbName]
        )
        .catch(() => undefined);
      await admin.raw(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
      await admin.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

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
      secret: T013_NEXTAUTH_SECRET,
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

  async function seedTenantWithSharedDirectory(options?: {
    entraTenantId?: string;
    deactivateExcludedContactsDefault?: boolean;
  }) {
    const tenantId = randomUUID();
    const entraTenantId = options?.entraTenantId ?? `entra-dir-${randomUUID().slice(0, 8)}`;
    const managedTenantId = randomUUID();
    const mspClientId = randomUUID();
    const adminUserId = randomUUID();
    const roleUserId = randomUUID();
    const roleAdminId = randomUUID();
    const roleApproverId = randomUUID();
    const roleInternalTechId = randomUUID();
    const portalDomainId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S10 MSP ${tenantId.slice(0, 6)}`,
      email: `msp-${tenantId.slice(0, 6)}@s10.test`,
      plan: 'enterprise',
    });

    await db('tenant_settings').insert({
      tenant: tenantId,
      settings: JSON.stringify({
        supportEmail: `support-${tenantId.slice(0, 6)}@s10.test`,
        sso: {
          clientPortalEntraProvisioningMode: 'disabled',
          clientPortalDefaultRoleName: 'User',
          deactivateEntraManagedPortalUsersOnEntitlementRemoval: true,
        },
      }),
    });

    await db('clients').insert({
      tenant: tenantId,
      client_id: mspClientId,
      client_name: 'MSP Home',
      is_inactive: false,
    });
    await db('tenant_companies').insert({
      tenant: tenantId,
      client_id: mspClientId,
      is_default: true,
    });

    await db('roles').insert([
      {
        tenant: tenantId,
        role_id: roleUserId,
        role_name: 'User',
        description: 'Client portal user',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: roleAdminId,
        role_name: 'Admin',
        description: 'Client portal admin',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: roleApproverId,
        role_name: 'Approver',
        description: 'Client portal approver',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: roleInternalTechId,
        role_name: 'Technician',
        description: 'MSP technician',
        client: false,
      },
    ]);

    await db('users').insert({
      tenant: tenantId,
      user_id: adminUserId,
      username: `admin-${tenantId.slice(0, 6)}@s10.test`,
      email: `admin-${tenantId.slice(0, 6)}@s10.test`,
      hashed_password: 'test-password-hash',
      first_name: 'MSP',
      last_name: 'Admin',
      user_type: 'internal',
      is_inactive: false,
      two_factor_enabled: false,
      is_google_user: false,
    });

    await db('portal_domains').insert({
      id: portalDomainId,
      tenant: tenantId,
      domain: `portal-${tenantId.slice(0, 8)}.s10.test`,
      canonical_host: `canonical-${tenantId.slice(0, 8)}.s10.test`,
      status: 'active',
    });

    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: 'Shared M365 Directory',
      primary_domain: 'shared.test',
    });

    await db('entra_sync_settings').insert({
      tenant: tenantId,
      field_sync_config: JSON.stringify({ syncEmail: true, syncFullName: true }),
      user_filter_config: JSON.stringify({
        deactivateExcludedContacts: options?.deactivateExcludedContactsDefault ?? true,
        memberUsersOnly: false,
        licensedUsersOnly: false,
        importSharedMailboxes: false,
        exclusionPatterns: [],
        includeGroupIds: [],
        excludeGroupIds: [],
      }),
    });

    const createClientWithMapping = async (cfg: {
      name: string;
      partitionGroupId: string | null;
      deactivateExcludedContacts?: boolean | null;
      provisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
      entitlementGroupId?: string | null;
      entitlementMembershipMode?: 'direct' | 'transitive';
      defaultRoleName?: string | null;
      workflowTarget?: string | null;
      workflowConfig?: Record<string, unknown> | null;
      billingProfiles?: string[];
    }) => {
      const clientId = randomUUID();
      const mappingId = randomUUID();
      await db('clients').insert({
        tenant: tenantId,
        client_id: clientId,
        client_name: cfg.name,
        is_inactive: false,
      });

      const billingProfileIds: Record<string, string> = {};
      const profileNames = cfg.billingProfiles ?? [`${cfg.name} Default`];
      for (let i = 0; i < profileNames.length; i += 1) {
        const bpId = randomUUID();
        await db('client_billing_profiles').insert({
          tenant: tenantId,
          billing_profile_id: bpId,
          client_id: clientId,
          name: profileNames[i],
          is_default: i === 0,
          is_system_managed_default: i === 0,
          is_active: true,
        });
        billingProfileIds[profileNames[i]] = bpId;
      }

      await db('entra_client_tenant_mappings').insert({
        tenant: tenantId,
        mapping_id: mappingId,
        managed_tenant_id: managedTenantId,
        client_id: clientId,
        mapping_state: 'mapped',
        is_active: true,
        revision: 1,
        partition_criteria: cfg.partitionGroupId
          ? JSON.stringify({
              version: 1,
              groupIds: [cfg.partitionGroupId],
            })
          : null,
        deactivate_excluded_contacts:
          cfg.deactivateExcludedContacts === undefined ? null : cfg.deactivateExcludedContacts,
        client_portal_entra_provisioning_mode: cfg.provisioningMode,
        client_portal_entitlement_group_id: cfg.entitlementGroupId ?? null,
        client_portal_entitlement_membership_mode: cfg.entitlementMembershipMode ?? 'transitive',
        client_portal_default_role_name: cfg.defaultRoleName ?? null,
        client_portal_workflow_target: cfg.workflowTarget ?? null,
        client_portal_workflow_config: cfg.workflowConfig
          ? JSON.stringify(cfg.workflowConfig)
          : null,
        decided_by: adminUserId,
        decided_at: new Date(),
      });

      return { clientId, mappingId, billingProfileIds };
    };

    const seedActiveSessionAndOtt = async (userId: string) => {
      const sessionId = await UserSession.create({
        tenant: tenantId,
        user_id: userId,
        ip_address: '10.0.0.10',
        user_agent: 'Vitest/S10',
        device_fingerprint: `fp-${randomUUID().slice(0, 8)}`,
        device_name: 'Test Browser',
        device_type: 'desktop',
        expires_at: new Date(Date.now() + 3_600_000),
        login_method: 'microsoft',
      });
      const ottId = randomUUID();
      await db('portal_domain_session_otts').insert({
        id: ottId,
        tenant: tenantId,
        portal_domain_id: portalDomainId,
        user_id: userId,
        token_hash: createHash('sha256').update(randomUUID()).digest('hex'),
        expires_at: new Date(Date.now() + 90_000),
        consumed_at: null,
        metadata: JSON.stringify({ targetDomain: `portal-${tenantId.slice(0, 8)}.s10.test` }),
      });
      return { sessionId, ottId };
    };

    return {
      tenantId,
      entraTenantId,
      managedTenantId,
      adminUserId,
      portalDomainId,
      roles: {
        user: roleUserId,
        admin: roleAdminId,
        approver: roleApproverId,
        internalTech: roleInternalTechId,
      },
      createClientWithMapping,
      seedActiveSessionAndOtt,
    };
  }

  it('T013 (1): same-email move to entitled destination revokes old session & OTT, clears old Admin role & Client A billing-profile restriction, applies Client B User role & profile scope, and preserves Microsoft sign-in continuity', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;
    state.publishedWorkflowEvents = [];

    const clientA = await env.createClientWithMapping({
      name: 'Client Alpha',
      partitionGroupId: 'grp-part-a',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-a',
      defaultRoleName: 'Admin',
      billingProfiles: ['Alpha East', 'Alpha West'],
    });
    const clientB = await env.createClientWithMapping({
      name: 'Client Beta',
      partitionGroupId: 'grp-part-b',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-b',
      defaultRoleName: 'User',
      billingProfiles: ['Beta North', 'Beta South'],
    });

    const aliceObjId = `obj-alice-${randomUUID().slice(0, 8)}`;
    const aliceEmail = `alice-${randomUUID().slice(0, 6)}@shared.test`;
    const aliceUser = buildSnapshotUser(env.entraTenantId, aliceObjId, aliceEmail, {
      displayName: 'Alice Transfer',
      givenName: 'Alice',
      surname: 'Transfer',
    });

    // 1. Initial sync into Client A (entitled -> provisioned with Admin role)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, [aliceUser], {
          groupMemberships: {
            'grp-part-a': { status: 'known', groupId: 'grp-part-a', memberObjectIds: [aliceObjId], pages: 1 },
            'grp-part-b': { status: 'known', groupId: 'grp-part-b', memberObjectIds: [], pages: 1 },
            'grp-portal-a': { status: 'known', groupId: 'grp-portal-a', memberObjectIds: [aliceObjId], pages: 1 },
            'grp-portal-b': { status: 'known', groupId: 'grp-portal-b', memberObjectIds: [], pages: 1 },
          },
        }),
    });

    const portalUserBefore = await db('users')
      .where({ tenant: env.tenantId, user_type: 'client', email: aliceEmail })
      .first();
    expect(portalUserBefore?.user_id).toBeTruthy();
    expect(portalUserBefore.is_inactive).toBe(false);
    const aliceUserId = String(portalUserBefore.user_id);
    const contactAId = String(portalUserBefore.contact_id);

    // Restrict Alice to Alpha East billing profile and seed active session + pending OTT + destination profile row test
    await db('client_portal_user_billing_profiles').insert({
      tenant: env.tenantId,
      user_id: aliceUserId,
      billing_profile_id: clientA.billingProfileIds['Alpha East'],
    });
    const { sessionId: sessionA } = await env.seedActiveSessionAndOtt(aliceUserId);

    // Pre-transfer: active session valid, Admin role active, Alpha East restriction enforced, Microsoft sign-in succeeds into Client A
    const permittedInABefore = await getPermittedBillingProfileIds(
      db,
      env.tenantId,
      { user_id: aliceUserId } as any,
      clientA.clientId
    );
    expect(permittedInABefore).toEqual(new Set([clientA.billingProfileIds['Alpha East']]));
    expect(
      await UserSession.getRejectionReason(env.tenantId, sessionA, {
        userId: aliceUserId,
        userType: 'client',
      })
    ).toBeNull();
    const contactABefore = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: contactAId })
      .first();
    expect(contactABefore.is_client_admin).toBe(true);
    const signInA = await runMicrosoftClientSignIn({
      email: aliceEmail,
      tenantId: env.tenantId,
      oid: aliceObjId,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInA.mapped)).toBe(false);
    expect(signInA.mapped.clientId).toBe(clientA.clientId);
    expect(signInA.signInResult).toBe(true);

    // 2. Move Alice from Client A to Client B (same email, entitled in Client B)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, [aliceUser], {
          groupMemberships: {
            'grp-part-a': { status: 'known', groupId: 'grp-part-a', memberObjectIds: [], pages: 1 },
            'grp-part-b': { status: 'known', groupId: 'grp-part-b', memberObjectIds: [aliceObjId], pages: 1 },
            'grp-portal-a': { status: 'known', groupId: 'grp-portal-a', memberObjectIds: [], pages: 1 },
            'grp-portal-b': { status: 'known', groupId: 'grp-portal-b', memberObjectIds: [aliceObjId], pages: 1 },
          },
        }),
    });

    // Old Client A session is IMMEDIATELY rejected as 'revoked', pending OTT purged
    expect(
      await UserSession.getRejectionReason(env.tenantId, sessionA, {
        userId: aliceUserId,
        userType: 'client',
      })
    ).toBe('revoked');
    const remainingOtts = await db('portal_domain_session_otts')
      .where({ tenant: env.tenantId, user_id: aliceUserId })
      .whereNull('consumed_at');
    expect(remainingOtts).toHaveLength(0);

    // Source contact A preserved, is_client_admin cleared
    const contactAAfter = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: contactAId })
      .first();
    expect(contactAAfter.is_client_admin).toBe(false);
    expect(contactAAfter.is_inactive).toBe(true);

    // Verified portal account re-bound cleanly to Client B (no duplicate user row)
    const portalUsersAfter = await db('users')
      .where({ tenant: env.tenantId, user_type: 'client', email: aliceEmail });
    expect(portalUsersAfter).toHaveLength(1);
    const portalUserAfter = portalUsersAfter[0];
    expect(portalUserAfter.user_id).toBe(aliceUserId);
    expect(portalUserAfter.is_inactive).toBe(false);
    expect(portalUserAfter.contact_id).not.toBe(contactAId);
    const contactBId = String(portalUserAfter.contact_id);
    expect(portalUserAfter.client_portal_entra_metadata).toMatchObject({
      managed: true,
      clientId: clientB.clientId,
      mappingId: clientB.mappingId,
      entraTenantId: env.entraTenantId,
      entraObjectId: aliceObjId,
    });

    // Roles reflect ONLY Client B's 'User' role (old Client A 'Admin' role did NOT carry over)
    const rolesAfter = await db('user_roles').where({
      tenant: env.tenantId,
      user_id: aliceUserId,
    });
    expect(rolesAfter.map((r: any) => r.role_id)).toEqual([env.roles.user]);
    const contactBAfter = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: contactBId })
      .first();
    expect(contactBAfter.is_client_admin).toBe(false);

    // Client A billing-profile restriction cleared; getPermittedBillingProfileIds in Client B is null (unrestricted in Client B)
    const rawProfileRows = await db('client_portal_user_billing_profiles').where({
      tenant: env.tenantId,
      user_id: aliceUserId,
    });
    expect(rawProfileRows).toHaveLength(0);
    const permittedInB = await getPermittedBillingProfileIds(
      db,
      env.tenantId,
      { user_id: aliceUserId } as any,
      clientB.clientId
    );
    expect(permittedInB).toBeNull();

    // Destination-client billing-profile restriction applies cleanly within Client B
    await db('client_portal_user_billing_profiles').insert({
      tenant: env.tenantId,
      user_id: aliceUserId,
      billing_profile_id: clientB.billingProfileIds['Beta North'],
    });
    const restrictedInB = await getPermittedBillingProfileIds(
      db,
      env.tenantId,
      { user_id: aliceUserId } as any,
      clientB.clientId
    );
    expect(restrictedInB).toEqual(new Set([clientB.billingProfileIds['Beta North']]));

    // Microsoft sign-in succeeds cleanly into Client B's contact/client context
    const signInB = await runMicrosoftClientSignIn({
      email: aliceEmail,
      tenantId: env.tenantId,
      oid: aliceObjId,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInB.mapped)).toBe(false);
    expect(signInB.mapped.id).toBe(aliceUserId);
    expect(signInB.mapped.clientId).toBe(clientB.clientId);
    expect(signInB.mapped.contactId).toBe(contactBId);
    expect(signInB.signInResult).toBe(true);
  }, HOOK_TIMEOUT);

  it('T013 (2): move to denied destinations (missing entitlement group or disabled) revokes sessions and denies Microsoft sign-in; move to workflow_managed publishes destination workflow event', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;
    state.publishedWorkflowEvents = [];

    const clientA = await env.createClientWithMapping({
      name: 'Client A',
      partitionGroupId: 'grp-a',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-a',
      defaultRoleName: 'Admin',
      billingProfiles: ['A Profile'],
    });
    const clientDeniedGroup = await env.createClientWithMapping({
      name: 'Client Denied Group',
      partitionGroupId: 'grp-denied-group',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-denied',
      defaultRoleName: 'User',
    });
    const clientDisabled = await env.createClientWithMapping({
      name: 'Client Disabled Portal',
      partitionGroupId: 'grp-disabled',
      provisioningMode: 'disabled',
    });
    const clientWorkflow = await env.createClientWithMapping({
      name: 'Client Workflow Portal',
      partitionGroupId: 'grp-wf',
      provisioningMode: 'workflow_managed',
      entitlementGroupId: 'grp-portal-wf',
      defaultRoleName: 'Approver',
      workflowTarget: 'wf-client-e-portal',
      workflowConfig: { queue: 'client-e-onboarding', tier: 'gold' },
    });

    const bobObjId = `obj-bob-${randomUUID().slice(0, 8)}`;
    const bobEmail = `bob-${randomUUID().slice(0, 6)}@shared.test`;
    const carolObjId = `obj-carol-${randomUUID().slice(0, 8)}`;
    const carolEmail = `carol-${randomUUID().slice(0, 6)}@shared.test`;
    const daveObjId = `obj-dave-${randomUUID().slice(0, 8)}`;
    const daveEmail = `dave-${randomUUID().slice(0, 6)}@shared.test`;

    const users = [
      buildSnapshotUser(env.entraTenantId, bobObjId, bobEmail),
      buildSnapshotUser(env.entraTenantId, carolObjId, carolEmail),
      buildSnapshotUser(env.entraTenantId, daveObjId, daveEmail),
    ];

    // Seed all three in Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, users, {
          groupMemberships: {
            'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [bobObjId, carolObjId, daveObjId], pages: 1 },
            'grp-denied-group': { status: 'known', groupId: 'grp-denied-group', memberObjectIds: [], pages: 1 },
            'grp-disabled': { status: 'known', groupId: 'grp-disabled', memberObjectIds: [], pages: 1 },
            'grp-wf': { status: 'known', groupId: 'grp-wf', memberObjectIds: [], pages: 1 },
            'grp-portal-a': { status: 'known', groupId: 'grp-portal-a', memberObjectIds: [bobObjId, carolObjId, daveObjId], pages: 1 },
            'grp-portal-denied': { status: 'known', groupId: 'grp-portal-denied', memberObjectIds: [], pages: 1 },
            'grp-portal-wf': { status: 'known', groupId: 'grp-portal-wf', memberObjectIds: [], pages: 1 },
          },
        }),
    });

    const bobRow = await db('users').where({ tenant: env.tenantId, email: bobEmail }).first();
    const carolRow = await db('users').where({ tenant: env.tenantId, email: carolEmail }).first();
    const daveRow = await db('users').where({ tenant: env.tenantId, email: daveEmail }).first();

    const { sessionId: bobSession } = await env.seedActiveSessionAndOtt(String(bobRow.user_id));
    const { sessionId: carolSession } = await env.seedActiveSessionAndOtt(String(carolRow.user_id));
    const { sessionId: daveSession } = await env.seedActiveSessionAndOtt(String(daveRow.user_id));
    await db('client_portal_user_billing_profiles').insert({
      tenant: env.tenantId,
      user_id: String(daveRow.user_id),
      billing_profile_id: clientA.billingProfileIds['A Profile'],
    });

    // Move Bob -> clientDeniedGroup (NOT in grp-portal-denied), Carol -> clientDisabled, Dave -> clientWorkflow (IN grp-portal-wf)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, users, {
          groupMemberships: {
            'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
            'grp-denied-group': { status: 'known', groupId: 'grp-denied-group', memberObjectIds: [bobObjId], pages: 1 },
            'grp-disabled': { status: 'known', groupId: 'grp-disabled', memberObjectIds: [carolObjId], pages: 1 },
            'grp-wf': { status: 'known', groupId: 'grp-wf', memberObjectIds: [daveObjId], pages: 1 },
            'grp-portal-a': { status: 'known', groupId: 'grp-portal-a', memberObjectIds: [], pages: 1 },
            'grp-portal-denied': { status: 'known', groupId: 'grp-portal-denied', memberObjectIds: [], pages: 1 },
            'grp-portal-wf': { status: 'known', groupId: 'grp-portal-wf', memberObjectIds: [daveObjId], pages: 1 },
          },
        }),
    });

    // Bob (missing destination group): session revoked, user inactive, roles cleared, sign-in denied
    expect(
      await UserSession.getRejectionReason(env.tenantId, bobSession, {
        userId: String(bobRow.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    const bobAfter = await db('users').where({ tenant: env.tenantId, user_id: bobRow.user_id }).first();
    expect(bobAfter.is_inactive).toBe(true);
    expect(await db('user_roles').where({ tenant: env.tenantId, user_id: bobRow.user_id })).toHaveLength(0);
    const bobSignIn = await runMicrosoftClientSignIn({
      email: bobEmail,
      tenantId: env.tenantId,
      oid: bobObjId,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(bobSignIn.mapped)).toBe(true);
    expect(bobSignIn.mapped.authFailure?.code).toBe('inactive_user');
    expect(bobSignIn.signInResult).not.toBe(true);

    // Carol (disabled destination): session revoked, user inactive, sign-in denied
    expect(
      await UserSession.getRejectionReason(env.tenantId, carolSession, {
        userId: String(carolRow.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    const carolSignIn = await runMicrosoftClientSignIn({
      email: carolEmail,
      tenantId: env.tenantId,
      oid: carolObjId,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(carolSignIn.mapped)).toBe(true);
    expect(carolSignIn.signInResult).not.toBe(true);

    // Dave (workflow_managed destination): Client A session revoked & old grants cleared first,
    // AND destination ENTRA_PORTAL_ACCESS_ELIGIBLE published with destination config
    expect(
      await UserSession.getRejectionReason(env.tenantId, daveSession, {
        userId: String(daveRow.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    expect(
      await db('client_portal_user_billing_profiles').where({
        tenant: env.tenantId,
        user_id: daveRow.user_id,
      })
    ).toHaveLength(0);
    expect(await db('user_roles').where({ tenant: env.tenantId, user_id: daveRow.user_id })).toHaveLength(0);
    const wfEvents = state.publishedWorkflowEvents.filter(
      (evt) =>
        evt.eventType === 'ENTRA_PORTAL_ACCESS_ELIGIBLE' &&
        evt.payload.clientId === clientWorkflow.clientId
    );
    expect(wfEvents).toHaveLength(1);
    expect(wfEvents[0].payload).toMatchObject({
      clientId: clientWorkflow.clientId,
      mappingId: clientWorkflow.mappingId,
      recommendedDefaultRole: 'Approver',
      workflowTarget: 'wf-client-e-portal',
      workflowConfig: { queue: 'client-e-onboarding', tier: 'gold' },
    });
  }, HOOK_TIMEOUT);

  it('T013 (3): confirmed departure, policy-driven exclusion deactivation, retained exclusion (explicit false), and transfer with deactivateExcludedContacts=false', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;

    const clientDeactivate = await env.createClientWithMapping({
      name: 'Client Deactivate Policy',
      partitionGroupId: 'grp-deact',
      deactivateExcludedContacts: true,
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-deact',
      defaultRoleName: 'User',
    });
    const clientRetain = await env.createClientWithMapping({
      name: 'Client Retain Policy',
      partitionGroupId: 'grp-retain',
      deactivateExcludedContacts: false,
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-retain',
      defaultRoleName: 'Admin',
    });
    const clientDest = await env.createClientWithMapping({
      name: 'Client Dest',
      partitionGroupId: 'grp-dest',
      provisioningMode: 'disabled',
    });

    const departedObj = `obj-dep-${randomUUID().slice(0, 8)}`;
    const departedEmail = `dep-${randomUUID().slice(0, 6)}@shared.test`;
    const excludedDeactObj = `obj-exd-${randomUUID().slice(0, 8)}`;
    const excludedDeactEmail = `exd-${randomUUID().slice(0, 6)}@shared.test`;
    const excludedRetainObj = `obj-exr-${randomUUID().slice(0, 8)}`;
    const excludedRetainEmail = `exr-${randomUUID().slice(0, 6)}@shared.test`;
    const retainTransferObj = `obj-rtx-${randomUUID().slice(0, 8)}`;
    const retainTransferEmail = `rtx-${randomUUID().slice(0, 6)}@shared.test`;

    const initialUsers = [
      buildSnapshotUser(env.entraTenantId, departedObj, departedEmail),
      buildSnapshotUser(env.entraTenantId, excludedDeactObj, excludedDeactEmail),
      buildSnapshotUser(env.entraTenantId, excludedRetainObj, excludedRetainEmail),
      buildSnapshotUser(env.entraTenantId, retainTransferObj, retainTransferEmail),
    ];

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, initialUsers, {
          groupMemberships: {
            'grp-deact': { status: 'known', groupId: 'grp-deact', memberObjectIds: [departedObj, excludedDeactObj], pages: 1 },
            'grp-retain': { status: 'known', groupId: 'grp-retain', memberObjectIds: [excludedRetainObj, retainTransferObj], pages: 1 },
            'grp-dest': { status: 'known', groupId: 'grp-dest', memberObjectIds: [], pages: 1 },
            'grp-portal-deact': { status: 'known', groupId: 'grp-portal-deact', memberObjectIds: [departedObj, excludedDeactObj], pages: 1 },
            'grp-portal-retain': { status: 'known', groupId: 'grp-portal-retain', memberObjectIds: [excludedRetainObj, retainTransferObj], pages: 1 },
          },
        }),
    });

    const depUser = await db('users').where({ tenant: env.tenantId, email: departedEmail }).first();
    const exdUser = await db('users').where({ tenant: env.tenantId, email: excludedDeactEmail }).first();
    const exrUser = await db('users').where({ tenant: env.tenantId, email: excludedRetainEmail }).first();
    const rtxUser = await db('users').where({ tenant: env.tenantId, email: retainTransferEmail }).first();
    const rtxSourceContactId = String(rtxUser.contact_id);

    const { sessionId: depSess } = await env.seedActiveSessionAndOtt(String(depUser.user_id));
    const { sessionId: exdSess } = await env.seedActiveSessionAndOtt(String(exdUser.user_id));
    const { sessionId: exrSess } = await env.seedActiveSessionAndOtt(String(exrUser.user_id));
    const { sessionId: rtxSess } = await env.seedActiveSessionAndOtt(String(rtxUser.user_id));

    // Sync 2:
    // - departedObj is disabled upstream -> departure
    // - excludedDeactObj leaves grp-deact (policy true) -> policy-driven exclusion deactivation
    // - excludedRetainObj leaves grp-retain (policy false) -> retained exclusion (NO deactivation!)
    // - retainTransferObj moves from clientRetain (policy false!) -> clientDest -> MUST STILL revoke portal access!
    const nextUsers = [
      buildSnapshotUser(env.entraTenantId, departedObj, departedEmail, { accountEnabled: false }),
      buildSnapshotUser(env.entraTenantId, excludedDeactObj, excludedDeactEmail),
      buildSnapshotUser(env.entraTenantId, excludedRetainObj, excludedRetainEmail),
      buildSnapshotUser(env.entraTenantId, retainTransferObj, retainTransferEmail),
    ];

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, nextUsers, {
          groupMemberships: {
            'grp-deact': { status: 'known', groupId: 'grp-deact', memberObjectIds: [], pages: 1 },
            'grp-retain': { status: 'known', groupId: 'grp-retain', memberObjectIds: [], pages: 1 },
            'grp-dest': { status: 'known', groupId: 'grp-dest', memberObjectIds: [retainTransferObj], pages: 1 },
            'grp-portal-deact': { status: 'known', groupId: 'grp-portal-deact', memberObjectIds: [], pages: 1 },
            'grp-portal-retain': { status: 'known', groupId: 'grp-portal-retain', memberObjectIds: [excludedRetainObj], pages: 1 },
          },
        }),
    });

    // 1. Confirmed departure -> session revoked, portal user inactive
    expect(
      await UserSession.getRejectionReason(env.tenantId, depSess, {
        userId: String(depUser.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    expect((await db('users').where({ tenant: env.tenantId, user_id: depUser.user_id }).first()).is_inactive).toBe(true);

    // 2. Policy-driven exclusion deactivation -> session revoked, portal user inactive
    expect(
      await UserSession.getRejectionReason(env.tenantId, exdSess, {
        userId: String(exdUser.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    expect((await db('users').where({ tenant: env.tenantId, user_id: exdUser.user_id }).first()).is_inactive).toBe(true);

    // 3. Retained exclusion (deactivateExcludedContacts: false) -> session STILL VALID, portal user STILL ACTIVE
    expect(
      await UserSession.getRejectionReason(env.tenantId, exrSess, {
        userId: String(exrUser.user_id),
        userType: 'client',
      })
    ).toBeNull();
    expect((await db('users').where({ tenant: env.tenantId, user_id: exrUser.user_id }).first()).is_inactive).toBe(false);

    // 4. Transfer with deactivateExcludedContacts: false -> source contact retained ACTIVE,
    //    YET Client Retain portal session IS revoked & portal access IS disabled!
    const rtxSourceContact = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: rtxSourceContactId })
      .first();
    expect(rtxSourceContact.is_inactive).toBe(false);
    expect(
      await UserSession.getRejectionReason(env.tenantId, rtxSess, {
        userId: String(rtxUser.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    expect((await db('users').where({ tenant: env.tenantId, user_id: rtxUser.user_id }).first()).is_inactive).toBe(true);
    expect(clientDeactivate.clientId).not.toBe(clientRetain.clientId);
    expect(clientDest.clientId).toBeTruthy();
  }, HOOK_TIMEOUT);

  it('T013 (4): mid-transfer block & enable failure recovery denies sign-in during pending_reconciliation, never allows simultaneous active access, and converges idempotently on replay', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;

    const clientA = await env.createClientWithMapping({
      name: 'Client Recovery A',
      partitionGroupId: 'grp-rec-a',
      deactivateExcludedContacts: false, // keep source contact active to prove pending_reconciliation blocks stale Client A sign-in!
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-rec-a',
      defaultRoleName: 'Admin',
    });
    const clientB = await env.createClientWithMapping({
      name: 'Client Recovery B',
      partitionGroupId: 'grp-rec-b',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-rec-b',
      defaultRoleName: 'User',
    });

    const eveObj = `obj-eve-${randomUUID().slice(0, 8)}`;
    const eveEmail = `eve-${randomUUID().slice(0, 6)}@shared.test`;
    const eveUser = buildSnapshotUser(env.entraTenantId, eveObj, eveEmail);

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, [eveUser], {
          groupMemberships: {
            'grp-rec-a': { status: 'known', groupId: 'grp-rec-a', memberObjectIds: [eveObj], pages: 1 },
            'grp-rec-b': { status: 'known', groupId: 'grp-rec-b', memberObjectIds: [], pages: 1 },
            'grp-portal-rec-a': { status: 'known', groupId: 'grp-portal-rec-a', memberObjectIds: [eveObj], pages: 1 },
            'grp-portal-rec-b': { status: 'known', groupId: 'grp-portal-rec-b', memberObjectIds: [], pages: 1 },
          },
        }),
    });

    const eveRow = await db('users').where({ tenant: env.tenantId, email: eveEmail }).first();
    const eveUserId = String(eveRow.user_id);
    const { sessionId: sessionA } = await env.seedActiveSessionAndOtt(eveUserId);

    // Fault-injecting registry: fail block once, then fail enable once, then succeed
    let failBlockOnce = true;
    let failEnableOnce = true;
    const faultRegistry = new EntraTransitionEffectRegistry();
    faultRegistry.register({
      effectType: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      plan: (ctx) => entraClientPortalTransitionEffectHandler.plan(ctx),
      planInTrx: (trx, ctx) => entraClientPortalTransitionEffectHandler.planInTrx!(trx, ctx),
      execute: async (effect, ctx) => {
        if (effect.phase === 'block' && failBlockOnce) {
          failBlockOnce = false;
          throw new Error('simulated block failure');
        }
        if (effect.phase === 'enable' && failEnableOnce) {
          failEnableOnce = false;
          throw new Error('simulated enable failure');
        }
        await entraClientPortalTransitionEffectHandler.execute(effect, ctx);
      },
    });

    // Run transfer sync with fault-injecting registry -> postDrain hits block failure!
    const syncOut = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      effectRegistry: faultRegistry,
      ignoreDrainBackoff: true,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, [eveUser], {
          groupMemberships: {
            'grp-rec-a': { status: 'known', groupId: 'grp-rec-a', memberObjectIds: [], pages: 1 },
            'grp-rec-b': { status: 'known', groupId: 'grp-rec-b', memberObjectIds: [eveObj], pages: 1 },
            'grp-portal-rec-a': { status: 'known', groupId: 'grp-portal-rec-a', memberObjectIds: [], pages: 1 },
            'grp-portal-rec-b': { status: 'known', groupId: 'grp-portal-rec-b', memberObjectIds: [eveObj], pages: 1 },
          },
        }),
    });

    expect(syncOut.postDrainResult?.failed).toBe(1);
    expect(syncOut.postDrainResult?.blockedByIncompleteBlockPhase).toBe(1);
    expect(syncOut.postDrainResult?.linksPromoted).toBe(0);

    // Canonical link is pending_reconciliation; Microsoft sign-in MUST BE DENIED even though source contact & user weren't deactivated yet!
    const linkMid1 = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: eveObj })
      .first();
    expect(linkMid1.link_status).toBe('pending_reconciliation');
    expect(linkMid1.is_active).toBe(false);
    const signInMid1 = await runMicrosoftClientSignIn({
      email: eveEmail,
      tenantId: env.tenantId,
      oid: eveObj,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInMid1.mapped)).toBe(true);
    expect(signInMid1.mapped.authFailure?.code).toBe('inactive_user');
    expect(signInMid1.signInResult).not.toBe(true);

    // Drain 2: block succeeds, enable fails -> Client A session NOW revoked & portal user inactive; link still pending
    const drain2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry: faultRegistry,
      ignoreBackoff: true,
    });
    expect(drain2.completed).toBe(1);
    expect(drain2.failed).toBe(1);
    expect(drain2.linksPromoted).toBe(0);
    expect(
      await UserSession.getRejectionReason(env.tenantId, sessionA, {
        userId: eveUserId,
        userType: 'client',
      })
    ).toBe('revoked');
    const signInMid2 = await runMicrosoftClientSignIn({
      email: eveEmail,
      tenantId: env.tenantId,
      oid: eveObj,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInMid2.mapped)).toBe(true);

    // Drain 3: enable succeeds -> link promotes to active, Microsoft sign-in succeeds into Client B
    const drain3 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry: faultRegistry,
      ignoreBackoff: true,
    });
    expect(drain3.completed).toBe(1);
    expect(drain3.failed).toBe(0);
    expect(drain3.linksPromoted).toBe(1);

    const linkFinal = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: eveObj })
      .first();
    expect(linkFinal.link_status).toBe('active');
    expect(linkFinal.is_active).toBe(true);
    expect(linkFinal.client_id).toBe(clientB.clientId);

    const signInFinal = await runMicrosoftClientSignIn({
      email: eveEmail,
      tenantId: env.tenantId,
      oid: eveObj,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInFinal.mapped)).toBe(false);
    expect(signInFinal.mapped.clientId).toBe(clientB.clientId);
    expect(signInFinal.signInResult).toBe(true);

    // Drain 4 (idempotent replay): zero changes
    const drain4 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry: faultRegistry,
      ignoreBackoff: true,
    });
    expect(drain4.processed).toBe(0);
    expect(clientA.clientId).not.toBe(clientB.clientId);
  }, HOOK_TIMEOUT);

  it('T013 (5): conflict isolation protects internal technician accounts and multi-tenant isolation preserves a second PSA tenant sharing the same external Entra IDs', async () => {
    const sharedEntraTenantId = `entra-shared-mt-${randomUUID().slice(0, 8)}`;
    const sharedObjId = `obj-mt-${randomUUID().slice(0, 8)}`;
    const sharedEmail = `shared-mt-${randomUUID().slice(0, 6)}@shared.test`;

    const env1 = await seedTenantWithSharedDirectory({ entraTenantId: sharedEntraTenantId });
    const env2 = await seedTenantWithSharedDirectory({ entraTenantId: sharedEntraTenantId });

    // Tenant 1: Client A -> Client B (entitled)
    const t1ClientA = await env1.createClientWithMapping({
      name: 'T1 Client A',
      partitionGroupId: 'grp-t1-a',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-t1-portal-a',
      defaultRoleName: 'User',
    });
    const t1ClientB = await env1.createClientWithMapping({
      name: 'T1 Client B',
      partitionGroupId: 'grp-t1-b',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-t1-portal-b',
      defaultRoleName: 'User',
    });

    // Tenant 2: same external Entra directory & same object ID actively using Client Portal
    const t2ClientA = await env2.createClientWithMapping({
      name: 'T2 Client A',
      partitionGroupId: 'grp-t2-a',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-t2-portal-a',
      defaultRoleName: 'Admin',
    });

    const conflictObjId = `obj-tech-conflict-${randomUUID().slice(0, 8)}`;
    const techEmail = `tech-conflict-${randomUUID().slice(0, 6)}@shared.test`;
    const internalTechId = randomUUID();
    await db('users').insert({
      tenant: env1.tenantId,
      user_id: internalTechId,
      username: techEmail,
      email: techEmail,
      hashed_password: 'hash',
      first_name: 'Internal',
      last_name: 'Tech',
      user_type: 'internal',
      is_inactive: false,
      two_factor_enabled: false,
      is_google_user: false,
    });
    await db('user_roles').insert({
      tenant: env1.tenantId,
      user_id: internalTechId,
      role_id: env1.roles.internalTech,
    });

    const t1Users = [
      buildSnapshotUser(sharedEntraTenantId, sharedObjId, sharedEmail),
      buildSnapshotUser(sharedEntraTenantId, conflictObjId, techEmail),
    ];
    const t2Users = [buildSnapshotUser(sharedEntraTenantId, sharedObjId, sharedEmail)];

    // Initial sync in Tenant 1 (Client A) and Tenant 2 (Client A)
    state.activeTenantId = env1.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env1.managedTenantId, sharedEntraTenantId, t1Users, {
          groupMemberships: {
            'grp-t1-a': { status: 'known', groupId: 'grp-t1-a', memberObjectIds: [sharedObjId, conflictObjId], pages: 1 },
            'grp-t1-b': { status: 'known', groupId: 'grp-t1-b', memberObjectIds: [], pages: 1 },
            'grp-t1-portal-a': { status: 'known', groupId: 'grp-t1-portal-a', memberObjectIds: [sharedObjId], pages: 1 },
            'grp-t1-portal-b': { status: 'known', groupId: 'grp-t1-portal-b', memberObjectIds: [], pages: 1 },
          },
        }),
    });

    state.activeTenantId = env2.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env2.tenantId,
      managedTenantId: env2.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env2.managedTenantId, sharedEntraTenantId, t2Users, {
          groupMemberships: {
            'grp-t2-a': { status: 'known', groupId: 'grp-t2-a', memberObjectIds: [sharedObjId], pages: 1 },
            'grp-t2-portal-a': { status: 'known', groupId: 'grp-t2-portal-a', memberObjectIds: [sharedObjId], pages: 1 },
          },
        }),
    });

    const t1SharedUser = await db('users')
      .where({ tenant: env1.tenantId, user_type: 'client', email: sharedEmail })
      .first();
    const t2SharedUser = await db('users')
      .where({ tenant: env2.tenantId, user_type: 'client', email: sharedEmail })
      .first();
    const { sessionId: t1Session } = await env1.seedActiveSessionAndOtt(String(t1SharedUser.user_id));
    const { sessionId: t2Session } = await env2.seedActiveSessionAndOtt(String(t2SharedUser.user_id));

    // Tenant 1: depart sharedObjId AND transfer conflictObjId (matching internal tech email) to entitled Client B
    state.activeTenantId = env1.tenantId;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, sharedObjId, sharedEmail, {
              accountEnabled: false,
            }),
            buildSnapshotUser(sharedEntraTenantId, conflictObjId, techEmail),
          ],
          {
            groupMemberships: {
              'grp-t1-a': { status: 'known', groupId: 'grp-t1-a', memberObjectIds: [], pages: 1 },
              'grp-t1-b': { status: 'known', groupId: 'grp-t1-b', memberObjectIds: [conflictObjId], pages: 1 },
              'grp-t1-portal-a': { status: 'known', groupId: 'grp-t1-portal-a', memberObjectIds: [], pages: 1 },
              'grp-t1-portal-b': { status: 'known', groupId: 'grp-t1-portal-b', memberObjectIds: [conflictObjId], pages: 1 },
            },
          }
        ),
    });

    // Tenant 1: sharedObjId session revoked and portal user deactivated
    expect(
      await UserSession.getRejectionReason(env1.tenantId, t1Session, {
        userId: String(t1SharedUser.user_id),
        userType: 'client',
      })
    ).toBe('revoked');

    // Tenant 2: COMPLETELY UNAFFECTED (active session valid, user still active, Admin role intact)
    expect(
      await UserSession.getRejectionReason(env2.tenantId, t2Session, {
        userId: String(t2SharedUser.user_id),
        userType: 'client',
      })
    ).toBeNull();
    const t2UserAfter = await db('users')
      .where({ tenant: env2.tenantId, user_id: t2SharedUser.user_id })
      .first();
    expect(t2UserAfter.is_inactive).toBe(false);
    const t2RolesAfter = await db('user_roles').where({
      tenant: env2.tenantId,
      user_id: t2SharedUser.user_id,
    });
    expect(t2RolesAfter.map((r: any) => r.role_id)).toEqual([env2.roles.admin]);

    // Internal technician in Tenant 1 untouched; portal_identity_conflict queued for Client B
    const internalTechAfter = await db('users')
      .where({ tenant: env1.tenantId, user_id: internalTechId })
      .first();
    expect(internalTechAfter.user_type).toBe('internal');
    expect(internalTechAfter.is_inactive).toBe(false);
    const internalTechRoles = await db('user_roles').where({
      tenant: env1.tenantId,
      user_id: internalTechId,
    });
    expect(internalTechRoles.map((r: any) => r.role_id)).toEqual([env1.roles.internalTech]);

    const conflictQueueRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: env1.tenantId,
        client_id: t1ClientB.clientId,
        entra_object_id: conflictObjId,
        status: 'open',
      })
      .andWhereRaw("payload->>'reason' = ?", [ENTRA_PORTAL_CONFLICT_REASON]);
    expect(conflictQueueRows).toHaveLength(1);
    expect(conflictQueueRows[0].payload.conflictType).toBe('email_conflict');
    expect(t1ClientA.clientId).not.toBe(t2ClientA.clientId);
    expect(createEntraClientPortalTransitionEffectHandler).toBeDefined();
  }, HOOK_TIMEOUT);

  it('T013 (6) — Defect 1 (single-client): disable upstream revokes sessions & clears roles while preserving billing-profile restriction; re-enable upstream reactivates with expected role, preserved profile restriction, synced is_client_admin, and working Microsoft sign-in', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;

    const singleClient = await env.createClientWithMapping({
      name: 'Single Directory Client',
      partitionGroupId: null,
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-single-portal',
      defaultRoleName: 'Admin',
      billingProfiles: ['Primary Profile', 'Secondary Profile'],
    });

    const userObjId = `obj-single-${randomUUID().slice(0, 8)}`;
    const userEmail = `single-${randomUUID().slice(0, 6)}@shared.test`;

    // Sync 1: initial provisioning with Admin role + Primary Profile billing restriction
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, userObjId, userEmail)],
          {
            groupMemberships: {
              'grp-single-portal': {
                status: 'known',
                groupId: 'grp-single-portal',
                memberObjectIds: [userObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    const portalUserBefore = await db('users')
      .where({ tenant: env.tenantId, user_type: 'client', email: userEmail })
      .first();
    const userId = String(portalUserBefore.user_id);
    const contactId = String(portalUserBefore.contact_id);
    expect(portalUserBefore.is_inactive).toBe(false);
    expect(
      (await db('contacts').where({ tenant: env.tenantId, contact_name_id: contactId }).first())
        .is_client_admin
    ).toBe(true);

    await db('client_portal_user_billing_profiles').insert({
      tenant: env.tenantId,
      user_id: userId,
      billing_profile_id: singleClient.billingProfileIds['Primary Profile'],
    });
    const { sessionId: activeSession } = await env.seedActiveSessionAndOtt(userId);

    // Sync 2: user disabled upstream -> sessions revoked, roles cleared, billing-profile restriction PRESERVED
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, userObjId, userEmail, { accountEnabled: false })],
          {
            groupMemberships: {
              'grp-single-portal': {
                status: 'known',
                groupId: 'grp-single-portal',
                memberObjectIds: [userObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    expect(
      await UserSession.getRejectionReason(env.tenantId, activeSession, {
        userId,
        userType: 'client',
      })
    ).toBe('revoked');
    expect(
      await db('portal_domain_session_otts')
        .where({ tenant: env.tenantId, user_id: userId })
        .whereNull('consumed_at')
    ).toHaveLength(0);
    const portalUserDisabled = await db('users')
      .where({ tenant: env.tenantId, user_id: userId })
      .first();
    expect(portalUserDisabled.is_inactive).toBe(true);
    expect(portalUserDisabled.contact_id).toBe(contactId);
    expect(await db('user_roles').where({ tenant: env.tenantId, user_id: userId })).toHaveLength(0);
    expect(
      (await db('contacts').where({ tenant: env.tenantId, contact_name_id: contactId }).first())
        .is_client_admin
    ).toBe(false);
    // Same-client billing-profile restriction row MUST remain intact while inactive
    const profilesWhileDisabled = await db('client_portal_user_billing_profiles').where({
      tenant: env.tenantId,
      user_id: userId,
    });
    expect(profilesWhileDisabled.map((r: any) => r.billing_profile_id)).toEqual([
      singleClient.billingProfileIds['Primary Profile'],
    ]);
    const signInDisabled = await runMicrosoftClientSignIn({
      email: userEmail,
      tenantId: env.tenantId,
      oid: userObjId,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInDisabled.mapped)).toBe(true);
    expect(signInDisabled.mapped.authFailure?.code).toBe('inactive_user');

    // Re-running unchanged disabled sync MUST NOT loop or plan duplicate block effects
    const effectCountAfterDisable = (
      await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: userObjId,
      })
    ).length;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, userObjId, userEmail, { accountEnabled: false })],
          {
            groupMemberships: {
              'grp-single-portal': {
                status: 'known',
                groupId: 'grp-single-portal',
                memberObjectIds: [userObjId],
                pages: 1,
              },
            },
          }
        ),
    });
    expect(
      await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: userObjId,
      })
    ).toHaveLength(effectCountAfterDisable);

    // Sync 3: user re-enabled upstream -> converges on FIRST return sync with Admin role,
    // synced is_client_admin, preserved Primary Profile restriction, and working Microsoft sign-in
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, userObjId, userEmail, { accountEnabled: true })],
          {
            groupMemberships: {
              'grp-single-portal': {
                status: 'known',
                groupId: 'grp-single-portal',
                memberObjectIds: [userObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    const portalUserReturned = await db('users')
      .where({ tenant: env.tenantId, user_id: userId })
      .first();
    expect(portalUserReturned.is_inactive).toBe(false);
    expect(portalUserReturned.contact_id).toBe(contactId);
    const rolesAfterReturn = await db('user_roles').where({
      tenant: env.tenantId,
      user_id: userId,
    });
    expect(rolesAfterReturn.map((r: any) => r.role_id)).toEqual([env.roles.admin]);
    expect(
      (await db('contacts').where({ tenant: env.tenantId, contact_name_id: contactId }).first())
        .is_client_admin
    ).toBe(true);
    // Restricted visibility MUST stay narrowed to Primary Profile (NOT null/unrestricted!)
    const permittedAfterReturn = await getPermittedBillingProfileIds(
      db,
      env.tenantId,
      { user_id: userId } as any,
      singleClient.clientId
    );
    expect(permittedAfterReturn).toEqual(new Set([singleClient.billingProfileIds['Primary Profile']]));

    const signInReturned = await runMicrosoftClientSignIn({
      email: userEmail,
      tenantId: env.tenantId,
      oid: userObjId,
      tid: env.entraTenantId,
    });
    expect(isOAuthMappingFailure(signInReturned.mapped)).toBe(false);
    expect(signInReturned.mapped.id).toBe(userId);
    expect(signInReturned.mapped.clientId).toBe(singleClient.clientId);
    expect(signInReturned.mapped.contactId).toBe(contactId);
    expect(signInReturned.signInResult).toBe(true);
  }, HOOK_TIMEOUT);

  it('T013 (7) — Defect 1 (multi-client): departure and policy-driven exclusion returning to Client A restore configured default role (not stale Admin), preserve Client A billing-profile restriction, and respect manual inactivity (F028)', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;

    const clientA = await env.createClientWithMapping({
      name: 'Client A Return',
      partitionGroupId: 'grp-ret-a',
      deactivateExcludedContacts: true,
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-ret-a',
      defaultRoleName: 'User',
      billingProfiles: ['Alpha Restricted', 'Alpha Unrestricted'],
    });
    const clientB = await env.createClientWithMapping({
      name: 'Client B Sibling',
      partitionGroupId: 'grp-ret-b',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-ret-b',
      defaultRoleName: 'Admin',
      billingProfiles: ['Beta Profile'],
    });

    const depObj = `obj-mdep-${randomUUID().slice(0, 8)}`;
    const depEmail = `mdep-${randomUUID().slice(0, 6)}@shared.test`;
    const exclObj = `obj-mexcl-${randomUUID().slice(0, 8)}`;
    const exclEmail = `mexcl-${randomUUID().slice(0, 6)}@shared.test`;
    const manualObj = `obj-mman-${randomUUID().slice(0, 8)}`;
    const manualEmail = `mman-${randomUUID().slice(0, 6)}@shared.test`;
    const siblingObj = `obj-msib-${randomUUID().slice(0, 8)}`;
    const siblingEmail = `msib-${randomUUID().slice(0, 6)}@shared.test`;

    const allUsers = [
      buildSnapshotUser(env.entraTenantId, depObj, depEmail),
      buildSnapshotUser(env.entraTenantId, exclObj, exclEmail),
      buildSnapshotUser(env.entraTenantId, manualObj, manualEmail),
      buildSnapshotUser(env.entraTenantId, siblingObj, siblingEmail),
    ];

    // Sync 1: seed all three in Client A and sibling in Client B
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, allUsers, {
          groupMemberships: {
            'grp-ret-a': {
              status: 'known',
              groupId: 'grp-ret-a',
              memberObjectIds: [depObj, exclObj, manualObj],
              pages: 1,
            },
            'grp-ret-b': { status: 'known', groupId: 'grp-ret-b', memberObjectIds: [siblingObj], pages: 1 },
            'grp-portal-ret-a': {
              status: 'known',
              groupId: 'grp-portal-ret-a',
              memberObjectIds: [depObj, exclObj, manualObj],
              pages: 1,
            },
            'grp-portal-ret-b': {
              status: 'known',
              groupId: 'grp-portal-ret-b',
              memberObjectIds: [siblingObj],
              pages: 1,
            },
          },
        }),
    });

    const depUser = await db('users').where({ tenant: env.tenantId, email: depEmail }).first();
    const exclUser = await db('users').where({ tenant: env.tenantId, email: exclEmail }).first();
    const manualUser = await db('users').where({ tenant: env.tenantId, email: manualEmail }).first();
    const siblingUser = await db('users').where({ tenant: env.tenantId, email: siblingEmail }).first();

    // Elevate depUser & exclUser to Admin in Client A and restrict both to 'Alpha Restricted'
    for (const u of [depUser, exclUser]) {
      await db('user_roles').where({ tenant: env.tenantId, user_id: u.user_id }).del();
      await db('user_roles').insert({
        tenant: env.tenantId,
        user_id: u.user_id,
        role_id: env.roles.admin,
      });
      await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: u.contact_id })
        .update({ is_client_admin: true });
      await db('client_portal_user_billing_profiles').insert({
        tenant: env.tenantId,
        user_id: u.user_id,
        billing_profile_id: clientA.billingProfileIds['Alpha Restricted'],
      });
    }
    const { sessionId: depSess } = await env.seedActiveSessionAndOtt(String(depUser.user_id));
    const { sessionId: exclSess } = await env.seedActiveSessionAndOtt(String(exclUser.user_id));
    const { sessionId: siblingSess } = await env.seedActiveSessionAndOtt(String(siblingUser.user_id));

    // Manually deactivate manualUser's contact & portal account (F028 protection)
    await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: manualUser.contact_id })
      .update({ is_inactive: true, entra_sync_status_reason: null });
    await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: manualObj })
      .update({ is_active: false, link_status: 'inactive' });
    await db('users')
      .where({ tenant: env.tenantId, user_id: manualUser.user_id })
      .update({
        is_inactive: true,
        client_portal_entra_metadata: db.raw('?::jsonb', [
          JSON.stringify({
            ...manualUser.client_portal_entra_metadata,
            lifecycle: { state: 'deactivated', owner: 'manual', reason: 'staff_action' },
          }),
        ]),
      });

    // Sync 2: depObj disabled (departure), exclObj removed from grp-ret-a (policy exclusion)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, depObj, depEmail, { accountEnabled: false }),
            buildSnapshotUser(env.entraTenantId, exclObj, exclEmail),
            buildSnapshotUser(env.entraTenantId, siblingObj, siblingEmail),
          ],
          {
            groupMemberships: {
              'grp-ret-a': { status: 'known', groupId: 'grp-ret-a', memberObjectIds: [], pages: 1 },
              'grp-ret-b': { status: 'known', groupId: 'grp-ret-b', memberObjectIds: [siblingObj], pages: 1 },
              'grp-portal-ret-a': {
                status: 'known',
                groupId: 'grp-portal-ret-a',
                memberObjectIds: [],
                pages: 1,
              },
              'grp-portal-ret-b': {
                status: 'known',
                groupId: 'grp-portal-ret-b',
                memberObjectIds: [siblingObj],
                pages: 1,
              },
            },
          }
        ),
    });

    expect(
      await UserSession.getRejectionReason(env.tenantId, depSess, {
        userId: String(depUser.user_id),
        userType: 'client',
      })
    ).toBe('revoked');
    expect(
      await UserSession.getRejectionReason(env.tenantId, exclSess, {
        userId: String(exclUser.user_id),
        userType: 'client',
      })
    ).toBe('revoked');

    // Sync 3: depObj, exclObj, and manualObj return to Client A (entitled in grp-portal-ret-a)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(env.managedTenantId, env.entraTenantId, allUsers, {
          groupMemberships: {
            'grp-ret-a': {
              status: 'known',
              groupId: 'grp-ret-a',
              memberObjectIds: [depObj, exclObj, manualObj],
              pages: 1,
            },
            'grp-ret-b': { status: 'known', groupId: 'grp-ret-b', memberObjectIds: [siblingObj], pages: 1 },
            'grp-portal-ret-a': {
              status: 'known',
              groupId: 'grp-portal-ret-a',
              memberObjectIds: [depObj, exclObj, manualObj],
              pages: 1,
            },
            'grp-portal-ret-b': {
              status: 'known',
              groupId: 'grp-portal-ret-b',
              memberObjectIds: [siblingObj],
              pages: 1,
            },
          },
        }),
    });

    // Both depUser and exclUser reactivated with ONLY Client A's configured 'User' role
    // (NOT stale 'Admin'!), preserved 'Alpha Restricted' billing profile, and working Microsoft sign-in
    for (const [u, oid, email] of [
      [depUser, depObj, depEmail] as const,
      [exclUser, exclObj, exclEmail] as const,
    ]) {
      const row = await db('users').where({ tenant: env.tenantId, user_id: u.user_id }).first();
      expect(row.is_inactive).toBe(false);
      expect(row.contact_id).toBe(u.contact_id);
      const roles = await db('user_roles').where({ tenant: env.tenantId, user_id: u.user_id });
      expect(roles.map((r: any) => r.role_id)).toEqual([env.roles.user]);
      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: u.contact_id }).first())
          .is_client_admin
      ).toBe(false);
      const permitted = await getPermittedBillingProfileIds(
        db,
        env.tenantId,
        { user_id: String(u.user_id) } as any,
        clientA.clientId
      );
      expect(permitted).toEqual(new Set([clientA.billingProfileIds['Alpha Restricted']]));

      const signIn = await runMicrosoftClientSignIn({
        email,
        tenantId: env.tenantId,
        oid,
        tid: env.entraTenantId,
      });
      expect(isOAuthMappingFailure(signIn.mapped)).toBe(false);
      expect(signIn.mapped.clientId).toBe(clientA.clientId);
      expect(signIn.mapped.contactId).toBe(String(u.contact_id));
      expect(signIn.signInResult).toBe(true);
    }

    // Manually deactivated contact/user stays inactive (F028)
    expect(
      (await db('contacts').where({ tenant: env.tenantId, contact_name_id: manualUser.contact_id }).first())
        .is_inactive
    ).toBe(true);
    expect(
      (await db('users').where({ tenant: env.tenantId, user_id: manualUser.user_id }).first())
        .is_inactive
    ).toBe(true);

    // Sibling Client B user completely untouched (session still active, Admin role intact)
    expect(
      await UserSession.getRejectionReason(env.tenantId, siblingSess, {
        userId: String(siblingUser.user_id),
        userType: 'client',
      })
    ).toBeNull();
    expect(
      (await db('user_roles').where({ tenant: env.tenantId, user_id: siblingUser.user_id })).map(
        (r: any) => r.role_id
      )
    ).toEqual([env.roles.admin]);
  }, HOOK_TIMEOUT);

  it('T013 (8) — Defect 2: moving A -> B while unentitled at B (missing group, disabled destination, and email rename) detaches source contact & metadata on block and cleanly adopts on later destination entitlement with zero email_conflict', async () => {
    const env = await seedTenantWithSharedDirectory();
    state.activeTenantId = env.tenantId;

    const clientA = await env.createClientWithMapping({
      name: 'Client A Origin',
      partitionGroupId: 'grp-d2-a',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-d2-portal-a',
      defaultRoleName: 'Admin',
      billingProfiles: ['A East', 'A West'],
    });
    const clientB = await env.createClientWithMapping({
      name: 'Client B Late Group',
      partitionGroupId: 'grp-d2-b',
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-d2-portal-b',
      defaultRoleName: 'User',
      billingProfiles: ['B North', 'B South'],
    });
    const clientC = await env.createClientWithMapping({
      name: 'Client C Disabled Then BuiltIn',
      partitionGroupId: 'grp-d2-c',
      provisioningMode: 'disabled',
      entitlementGroupId: null,
      defaultRoleName: 'Approver',
      billingProfiles: ['C Central'],
    });

    const uGroupObj = `obj-d2-grp-${randomUUID().slice(0, 8)}`;
    const uGroupEmail = `d2grp-${randomUUID().slice(0, 6)}@shared.test`;
    const uRenameObj = `obj-d2-ren-${randomUUID().slice(0, 8)}`;
    const uRenameOldEmail = `d2ren-old-${randomUUID().slice(0, 6)}@shared.test`;
    const uRenameNewEmail = `d2ren-new-${randomUUID().slice(0, 6)}@shared.test`;
    const uDisabledObj = `obj-d2-dis-${randomUUID().slice(0, 8)}`;
    const uDisabledEmail = `d2dis-${randomUUID().slice(0, 6)}@shared.test`;

    // Sync 1: all three start entitled & active in Client A with Admin role and 'A East' restriction
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, uGroupObj, uGroupEmail),
            buildSnapshotUser(env.entraTenantId, uRenameObj, uRenameOldEmail),
            buildSnapshotUser(env.entraTenantId, uDisabledObj, uDisabledEmail),
          ],
          {
            groupMemberships: {
              'grp-d2-a': {
                status: 'known',
                groupId: 'grp-d2-a',
                memberObjectIds: [uGroupObj, uRenameObj, uDisabledObj],
                pages: 1,
              },
              'grp-d2-b': { status: 'known', groupId: 'grp-d2-b', memberObjectIds: [], pages: 1 },
              'grp-d2-c': { status: 'known', groupId: 'grp-d2-c', memberObjectIds: [], pages: 1 },
              'grp-d2-portal-a': {
                status: 'known',
                groupId: 'grp-d2-portal-a',
                memberObjectIds: [uGroupObj, uRenameObj, uDisabledObj],
                pages: 1,
              },
              'grp-d2-portal-b': { status: 'known', groupId: 'grp-d2-portal-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const uGroupBefore = await db('users').where({ tenant: env.tenantId, email: uGroupEmail }).first();
    const uRenameBefore = await db('users').where({ tenant: env.tenantId, email: uRenameOldEmail }).first();
    const uDisabledBefore = await db('users').where({ tenant: env.tenantId, email: uDisabledEmail }).first();
    const seededSessions: Record<string, string> = {};
    for (const u of [uGroupBefore, uRenameBefore, uDisabledBefore]) {
      await db('client_portal_user_billing_profiles').insert({
        tenant: env.tenantId,
        user_id: u.user_id,
        billing_profile_id: clientA.billingProfileIds['A East'],
      });
      const { sessionId } = await env.seedActiveSessionAndOtt(String(u.user_id));
      seededSessions[String(u.user_id)] = sessionId;
    }

    // Sync 2: move uGroup & uRename -> Client B (NOT in grp-d2-portal-b yet)
    // and uDisabled -> Client C (provisioningMode === 'disabled')
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, uGroupObj, uGroupEmail),
            buildSnapshotUser(env.entraTenantId, uRenameObj, uRenameOldEmail),
            buildSnapshotUser(env.entraTenantId, uDisabledObj, uDisabledEmail),
          ],
          {
            groupMemberships: {
              'grp-d2-a': { status: 'known', groupId: 'grp-d2-a', memberObjectIds: [], pages: 1 },
              'grp-d2-b': {
                status: 'known',
                groupId: 'grp-d2-b',
                memberObjectIds: [uGroupObj, uRenameObj],
                pages: 1,
              },
              'grp-d2-c': { status: 'known', groupId: 'grp-d2-c', memberObjectIds: [uDisabledObj], pages: 1 },
              'grp-d2-portal-a': { status: 'known', groupId: 'grp-d2-portal-a', memberObjectIds: [], pages: 1 },
              'grp-d2-portal-b': { status: 'known', groupId: 'grp-d2-portal-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // After unentitled move: all 3 have sessions revoked, OTTs cleared, inactive, contact_id detached (null),
    // clientId released (null), lifecycle.reason = 'transferred_out', roles & Client A billing profiles cleared,
    // contactA.is_client_admin = false, and Microsoft sign-in denied ('inactive_user').
    for (const [before, oid, email] of [
      [uGroupBefore, uGroupObj, uGroupEmail] as const,
      [uRenameBefore, uRenameObj, uRenameOldEmail] as const,
      [uDisabledBefore, uDisabledObj, uDisabledEmail] as const,
    ]) {
      const uid = String(before.user_id);
      expect(
        await UserSession.getRejectionReason(env.tenantId, seededSessions[uid], {
          userId: uid,
          userType: 'client',
        })
      ).toBe('revoked');
      expect(
        await db('portal_domain_session_otts')
          .where({ tenant: env.tenantId, user_id: uid })
          .whereNull('consumed_at')
      ).toHaveLength(0);
      const afterMove = await db('users').where({ tenant: env.tenantId, user_id: uid }).first();
      expect(afterMove.is_inactive).toBe(true);
      expect(afterMove.contact_id).toBeNull();
      expect(afterMove.client_portal_entra_metadata).toMatchObject({
        managed: true,
        clientId: null,
        mappingId: null,
        transferredOutFromClientId: clientA.clientId,
        lifecycle: expect.objectContaining({
          state: 'deactivated',
          owner: 'entra_sync',
          reason: 'transferred_out',
        }),
      });
      expect(await db('user_roles').where({ tenant: env.tenantId, user_id: uid })).toHaveLength(0);
      expect(
        await db('client_portal_user_billing_profiles').where({ tenant: env.tenantId, user_id: uid })
      ).toHaveLength(0);
      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: before.contact_id }).first())
          .is_client_admin
      ).toBe(false);

      const deniedSignIn = await runMicrosoftClientSignIn({
        email,
        tenantId: env.tenantId,
        oid,
        tid: env.entraTenantId,
      });
      expect(isOAuthMappingFailure(deniedSignIn.mapped)).toBe(true);
      expect(deniedSignIn.mapped.authFailure?.code).toBe('inactive_user');
    }

    // Enable built_in portal provisioning on Client C (bump mapping revision)
    await db('entra_client_tenant_mappings')
      .where({ tenant: env.tenantId, mapping_id: clientC.mappingId })
      .update({
        client_portal_entra_provisioning_mode: 'built_in',
        client_portal_entitlement_group_id: 'grp-d2-portal-c',
        revision: 2,
      });

    // Sync 3: uGroup & uRename (now renamed to uRenameNewEmail!) join grp-d2-portal-b;
    // uDisabled joins grp-d2-portal-c -> ALL THREE adopt cleanly with ZERO conflicts!
    const lateEntitlementSnapshot = () =>
      buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, uGroupObj, uGroupEmail),
          buildSnapshotUser(env.entraTenantId, uRenameObj, uRenameNewEmail),
          buildSnapshotUser(env.entraTenantId, uDisabledObj, uDisabledEmail),
        ],
        {
          groupMemberships: {
            'grp-d2-a': { status: 'known', groupId: 'grp-d2-a', memberObjectIds: [], pages: 1 },
            'grp-d2-b': {
              status: 'known',
              groupId: 'grp-d2-b',
              memberObjectIds: [uGroupObj, uRenameObj],
              pages: 1,
            },
            'grp-d2-c': { status: 'known', groupId: 'grp-d2-c', memberObjectIds: [uDisabledObj], pages: 1 },
            'grp-d2-portal-a': { status: 'known', groupId: 'grp-d2-portal-a', memberObjectIds: [], pages: 1 },
            'grp-d2-portal-b': {
              status: 'known',
              groupId: 'grp-d2-portal-b',
              memberObjectIds: [uGroupObj, uRenameObj],
              pages: 1,
            },
            'grp-d2-portal-c': {
              status: 'known',
              groupId: 'grp-d2-portal-c',
              memberObjectIds: [uDisabledObj],
              pages: 1,
            },
          },
        }
      );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () => lateEntitlementSnapshot(),
    });

    // ZERO portal conflict queue items across the entire tenant!
    const conflictQueueRows = await db('entra_contact_reconciliation_queue')
      .where({ tenant: env.tenantId, status: 'open' })
      .andWhereRaw("payload->>'reason' = ?", [ENTRA_PORTAL_CONFLICT_REASON]);
    expect(conflictQueueRows).toHaveLength(0);

    // Verify all three adopted cleanly with destination contact, destination role, updated metadata/OAuth link,
    // zero Client A billing-profile rows, and working Microsoft sign-in into destination client!
    for (const cfg of [
      {
        origUserId: String(uGroupBefore.user_id),
        origContactId: String(uGroupBefore.contact_id),
        oid: uGroupObj,
        email: uGroupEmail,
        destClientId: clientB.clientId,
        destMappingId: clientB.mappingId,
        expectedRoleId: env.roles.user,
      },
      {
        origUserId: String(uRenameBefore.user_id),
        origContactId: String(uRenameBefore.contact_id),
        oid: uRenameObj,
        email: uRenameNewEmail,
        destClientId: clientB.clientId,
        destMappingId: clientB.mappingId,
        expectedRoleId: env.roles.user,
      },
      {
        origUserId: String(uDisabledBefore.user_id),
        origContactId: String(uDisabledBefore.contact_id),
        oid: uDisabledObj,
        email: uDisabledEmail,
        destClientId: clientC.clientId,
        destMappingId: clientC.mappingId,
        expectedRoleId: env.roles.approver,
      },
    ]) {
      const usersForEmail = await db('users').where({
        tenant: env.tenantId,
        user_type: 'client',
        email: cfg.email,
      });
      expect(usersForEmail).toHaveLength(1);
      const adopted = usersForEmail[0];
      expect(adopted.user_id).toBe(cfg.origUserId);
      expect(adopted.is_inactive).toBe(false);
      expect(adopted.contact_id).toBeTruthy();
      expect(adopted.contact_id).not.toBe(cfg.origContactId);
      const destContactId = String(adopted.contact_id);

      const destContact = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: destContactId })
        .first();
      expect(destContact.client_id).toBe(cfg.destClientId);
      expect(destContact.is_client_admin).toBe(false);

      expect(adopted.client_portal_entra_metadata).toMatchObject({
        managed: true,
        clientId: cfg.destClientId,
        mappingId: cfg.destMappingId,
        entraTenantId: env.entraTenantId,
        entraObjectId: cfg.oid,
      });
      expect(adopted.client_portal_entra_metadata.transferredOutFromClientId).toBeUndefined();

      const oauthRow = await db('user_auth_accounts')
        .where({ tenant: env.tenantId, user_id: cfg.origUserId, provider: 'microsoft' })
        .first();
      expect(oauthRow.metadata).toMatchObject({
        clientId: cfg.destClientId,
        mappingId: cfg.destMappingId,
      });

      const roles = await db('user_roles').where({
        tenant: env.tenantId,
        user_id: cfg.origUserId,
      });
      expect(roles.map((r: any) => r.role_id)).toEqual([cfg.expectedRoleId]);
      expect(
        await db('client_portal_user_billing_profiles').where({
          tenant: env.tenantId,
          user_id: cfg.origUserId,
        })
      ).toHaveLength(0);

      const signIn = await runMicrosoftClientSignIn({
        email: cfg.email,
        tenantId: env.tenantId,
        oid: cfg.oid,
        tid: env.entraTenantId,
      });
      expect(isOAuthMappingFailure(signIn.mapped)).toBe(false);
      expect(signIn.mapped.id).toBe(cfg.origUserId);
      expect(signIn.mapped.clientId).toBe(cfg.destClientId);
      expect(signIn.mapped.contactId).toBe(destContactId);
      expect(signIn.signInResult).toBe(true);
    }

    // Sync 4 (idempotent replay): steady-state sync succeeds with zero conflicts
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () => lateEntitlementSnapshot(),
    });
    expect(
      await db('entra_contact_reconciliation_queue')
        .where({ tenant: env.tenantId, status: 'open' })
        .andWhereRaw("payload->>'reason' = ?", [ENTRA_PORTAL_CONFLICT_REASON])
    ).toHaveLength(0);
  }, HOOK_TIMEOUT);
});
