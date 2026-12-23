/**
 * PostgreSQL integration tests for Slice S9 ("Portal policy and Microsoft sign-in follow the owning client"):
 *   Covers plan pl-f9418610 features F032, F033, F035 and test T014 on an isolated throwaway
 *   PostgreSQL database with full CE + EE migrations.
 *   Never touches or resets the shared dev database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({
  nextAuthSecret: 't014-integration-nextauth-secret',
  conn: null as unknown as Knex,
  activeTenantId: '' as string,
  activeActor: null as any,
  publishedWorkflowEvents: [] as Array<{ eventType: string; payload: Record<string, unknown> }>,
  sentInvitationEmails: [] as Array<Record<string, unknown>>,
  cookies: new Map<string, string>(),
  nextUpsertError: null as Error | null,
}));
const T014_NEXTAUTH_SECRET = state.nextAuthSecret;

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

vi.mock('server/src/app/api/auth/[...nextauth]/auth', () => ({
  auth: async () =>
    state.activeActor
      ? {
          user: {
            id: state.activeActor.user_id,
            email: state.activeActor.email,
            tenant: state.activeTenantId,
            user_type: state.activeActor.user_type,
          },
        }
      : null,
}));

vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTierAccess: async () => undefined,
}));

vi.mock('server/src/lib/auth/sessionCookies', () => ({
  getNextAuthSecret: async () => state.nextAuthSecret,
}));

vi.mock('server/src/utils/authenticator/authenticator', () => ({
  verifyAuthenticator: () => true,
}));

vi.mock('@alga-psa/auth/lib/authenticateUserForAuth', () => ({
  authenticateUserForAuth: async () => null,
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    isEnterprise: true,
  };
});

vi.mock('@alga-psa/core/secrets', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const appSecrets: Record<string, string> = {
    NEXTAUTH_SECRET: state.nextAuthSecret,
    MICROSOFT_OAUTH_CLIENT_ID: 't014-microsoft-client-id',
    MICROSOFT_OAUTH_CLIENT_SECRET: 't014-microsoft-client-secret',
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

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/db');
  return {
    ...actual,
    getConnection: async () => state.conn,
    createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
    requireTenantId: async () => state.activeTenantId,
    runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
    getTenantSlugForTenant: async (tenantId: string) => {
      const hex = tenantId.replace(/-/g, '').toLowerCase();
      return `${hex.slice(0, 6)}-${hex.slice(-6)}`;
    },
  };
});

vi.mock('server-only', () => ({}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/auth');
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => any) => {
      return (...args: any[]) => fn(state.activeActor, { tenant: state.activeTenantId }, ...args);
    },
    hasPermission: async () => true,
  };
});

vi.mock('@alga-psa/email', () => ({
  TenantEmailService: {
    getInstance: () => ({
      isConfigured: async () => true,
      getInitializationError: async () => null,
    }),
  },
  getSystemEmailService: async () => ({
    isConfigured: async () => true,
  }),
  sendPortalInvitationEmail: async (payload: Record<string, unknown>) => {
    state.sentInvitationEmails.push(payload);
  },
}));

vi.mock('@alga-psa/tenancy/server', () => ({
  resolveTenantAppBase: async () => ({ source: 'default', baseUrl: 'https://portal.alga.test' }),
  getTenantPortalBaseUrl: async () => 'https://portal.alga.test',
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishUnregisteredEventType: async (event: { eventType: string; payload: Record<string, unknown> }) => {
    state.publishedWorkflowEvents.push(event);
  },
  publishEvent: async () => undefined,
  publishWorkflowEvent: async () => undefined,
}));

import {
  planManagedDirectorySyncWithDb,
} from '@ee/lib/integrations/entra/sync/syncPlanner';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import {
  handleEligibleClientPortalProvisioning,
  handleIneligibleClientPortalLifecycle,
} from '@ee/lib/integrations/entra/sync/clientPortalProvisioning';
import {
  ENTRA_PORTAL_CONFLICT_REASON,
  queueAmbiguousEntraMatch,
  resolveEntraQueueToExistingContact,
  resolveEntraQueueToNewContact,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import {
  OAuthAccountLinkConflictError,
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
import { executeBulkSsoAssignment } from '@ee/lib/actions/ssoActions';
import { confirmEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import { prepareSsoLinkResolutionAction } from '@ee/lib/actions/auth/connectSso';
import { registerSSOProvider, resetSSORegistry } from '@alga-psa/auth/lib/sso/registry';
import { SSO_LINK_STATE_COOKIE } from '@alga-psa/auth/lib/sso/linkStateCookie';
import {
  CLIENT_PORTAL_SSO_RESOLUTION_COOKIE,
  createSignedClientPortalSsoResolutionCookie,
} from '@alga-psa/auth/lib/sso/clientPortalSsoResolution';
import {
  MSP_SSO_RESOLUTION_COOKIE,
  createSignedMspSsoResolutionCookie,
} from '@alga-psa/auth/lib/sso/mspSsoResolution';
import { buildAuthOptions } from '@alga-psa/auth/nextAuthOptions';
import {
  completePortalSetup,
  createClientPortalUser,
  sendPortalInvitation,
} from '@alga-psa/portal-shared/actions/portalInvitationActions';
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

describe('Entra portal policy, Microsoft sign-in validation, and conflict isolation (S9 — F032, F033, F035, T014)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    vi.stubEnv('NEXTAUTH_SECRET', T014_NEXTAUTH_SECRET);
    dbName = `alga_entra_s9_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
        if (state.nextUpsertError) {
          const err = state.nextUpsertError;
          state.nextUpsertError = null;
          throw err;
        }
        await upsertOAuthAccountLink(input, db);
      },
    });
  }, HOOK_TIMEOUT);

  function buildUnsignedJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' }), 'utf8').toString('base64url');
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${header}.${body}.sig`;
  }

  function buildSignedLinkState(userId: string, nonce = `nonce-${randomUUID().slice(0, 8)}`): string {
    const issuedAt = Date.now();
    const signature = createHmac('sha256', T014_NEXTAUTH_SECRET)
      .update(`${userId}:${nonce}:${issuedAt}`)
      .digest('hex');
    return Buffer.from(
      JSON.stringify({
        mode: 'link',
        nonce,
        nonceIssuedAt: issuedAt,
        nonceSignature: signature,
      }),
      'utf8'
    ).toString('base64url');
  }

  function setSignedLinkCookie(userId: string, nonce = `cookie-nonce-${randomUUID().slice(0, 8)}`): void {
    const issuedAt = Date.now();
    const signature = createHmac('sha256', T014_NEXTAUTH_SECRET)
      .update(`${userId}:${nonce}:${issuedAt}`)
      .digest('hex');
    const encoded = Buffer.from(
      JSON.stringify({ userId, nonce, issuedAt, signature }),
      'utf8'
    ).toString('base64url');
    state.cookies.set(SSO_LINK_STATE_COOKIE, encoded);
  }

  async function runMicrosoftClientSignInEndToEnd(params: {
    email: string;
    tenantId: string;
    oid?: string;
    tid?: string;
    signedState?: string;
    setLinkCookieForUserId?: string;
    connectSsoClientUserId?: string;
  }) {
    state.cookies.clear();

    if (params.connectSsoClientUserId) {
      // Seed a stale MSP resolution cookie to verify Connect SSO replaces it with a
      // signed client-portal resolution cookie rather than routing into the internal path.
      const staleMspCookie = createSignedMspSsoResolutionCookie({
        provider: 'azure-ad',
        source: 'tenant',
        tenantId: params.tenantId,
        userId: 'stale-msp-user',
        secret: T014_NEXTAUTH_SECRET,
      });
      state.cookies.set(MSP_SSO_RESOLUTION_COOKIE, staleMspCookie.value);

      const previousActor = state.activeActor;
      const previousTenantId = state.activeTenantId;
      state.activeTenantId = params.tenantId;
      state.activeActor = {
        user_id: params.connectSsoClientUserId,
        tenant: params.tenantId,
        email: params.email,
        user_type: 'client',
        roles: [],
      };
      try {
        const resolution = await prepareSsoLinkResolutionAction('azure-ad');
        expect(resolution).toEqual({ success: true });
      } finally {
        state.activeActor = previousActor;
        state.activeTenantId = previousTenantId;
      }

      expect(state.cookies.get(CLIENT_PORTAL_SSO_RESOLUTION_COOKIE)).toBeTruthy();
      expect(state.cookies.get(MSP_SSO_RESOLUTION_COOKIE)).toBeUndefined();
    } else {
      const portalCookie = createSignedClientPortalSsoResolutionCookie({
        tenantId: params.tenantId,
        provider: 'azure-ad',
        secret: T014_NEXTAUTH_SECRET,
      });
      state.cookies.set(CLIENT_PORTAL_SSO_RESOLUTION_COOKIE, portalCookie.value);
    }

    if (params.setLinkCookieForUserId) {
      setSignedLinkCookie(params.setLinkCookieForUserId);
    }

    const authOptions = await buildAuthOptions();
    const azureProvider = (authOptions.providers as any[]).find(
      (provider) => provider?.id === 'azure-ad'
    );
    if (!azureProvider || typeof azureProvider.profile !== 'function') {
      throw new Error('Expected azure-ad provider with profile() callback to be registered');
    }

    const profile: Record<string, unknown> = { email: params.email };
    if (params.oid) profile.oid = params.oid;
    if (params.tid) profile.tid = params.tid;

    // Resolve through the real azure-ad provider profile() callback so
    // getSsoProfileHints('azure-ad') drives userTypeHint + tenantHint.
    const mapped = await azureProvider.profile(profile);

    const signInCallback = authOptions.callbacks?.signIn;
    if (!signInCallback) {
      throw new Error('Expected signIn callback to be defined');
    }

    const idTokenClaims: Record<string, unknown> = { email: params.email };
    if (params.oid) idTokenClaims.oid = params.oid;
    if (params.tid) idTokenClaims.tid = params.tid;

    const signInResult = await signInCallback({
      user: { ...mapped } as any,
      account: {
        provider: 'azure-ad',
        providerAccountId: mapped.id || undefined,
        id_token: buildUnsignedJwt(idTokenClaims),
        ...(params.signedState ? { state: params.signedState } : {}),
      } as any,
      credentials: undefined,
      profile: undefined,
    } as any);

    return { mapped, signInResult };
  }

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

  async function seedTenantFixture() {
    const tenantId = randomUUID();
    const mspClientId = randomUUID();
    const mspLocationId = randomUUID();
    const adminUserId = randomUUID();
    const clientRoleUserId = randomUUID();
    const clientRoleAdminId = randomUUID();
    const clientRoleApproverId = randomUUID();
    const internalTechRoleId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: 'S9 Test MSP',
      email: 'msp@s9-msp.test',
      plan: 'enterprise',
    });

    await db('tenant_settings').insert({
      tenant: tenantId,
      settings: JSON.stringify({
        supportEmail: 'support@s9-msp.test',
        supportPhone: '+15550100',
        sso: {
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalDefaultRoleName: 'User',
          deactivateEntraManagedPortalUsersOnEntitlementRemoval: true,
        },
      }),
    });

    await db('clients').insert({
      tenant: tenantId,
      client_id: mspClientId,
      client_name: 'S9 MSP Home',
      is_inactive: false,
    });

    await db('tenant_companies').insert({
      tenant: tenantId,
      client_id: mspClientId,
      is_default: true,
    });

    await db('client_locations').insert({
      tenant: tenantId,
      location_id: mspLocationId,
      client_id: mspClientId,
      location_name: 'HQ',
      address_line1: '100 Main St',
      city: 'Seattle',
      country_code: 'US',
      country_name: 'United States',
      email: 'hq@s9-msp.test',
      is_default: true,
      is_active: true,
    });

    await db('roles').insert([
      {
        tenant: tenantId,
        role_id: clientRoleUserId,
        role_name: 'User',
        description: 'Client portal user',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: clientRoleAdminId,
        role_name: 'Admin',
        description: 'Client portal admin',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: clientRoleApproverId,
        role_name: 'Client Approver',
        description: 'Client portal approver',
        client: true,
      },
      {
        tenant: tenantId,
        role_id: internalTechRoleId,
        role_name: 'MSP Technician',
        description: 'Internal technician role',
        client: false,
      },
    ]);

    await db('users').insert({
      tenant: tenantId,
      user_id: adminUserId,
      username: 'msp-admin@s9-msp.test',
      email: 'msp-admin@s9-msp.test',
      hashed_password: 'hashed-password',
      first_name: 'MSP',
      last_name: 'Admin',
      user_type: 'internal',
      is_inactive: false,
    });

    state.activeTenantId = tenantId;
    state.activeActor = {
      user_id: adminUserId,
      tenant: tenantId,
      email: 'msp-admin@s9-msp.test',
      user_type: 'internal',
      roles: [],
    };

    return {
      tenantId,
      mspClientId,
      adminUserId,
      clientRoleUserId,
      clientRoleAdminId,
      clientRoleApproverId,
      internalTechRoleId,
    };
  }

  async function seedClient(tenantId: string, name: string): Promise<string> {
    const clientId = randomUUID();
    await db('clients').insert({
      tenant: tenantId,
      client_id: clientId,
      client_name: name,
      is_inactive: false,
    });
    return clientId;
  }

  async function seedManagedDirectory(tenantId: string, entraTenantId: string, name: string): Promise<string> {
    const managedTenantId = randomUUID();
    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: name,
      primary_domain: `${name.toLowerCase().replace(/\s+/g, '-')}.test`,
    });
    return managedTenantId;
  }

  async function seedMapping(params: {
    tenantId: string;
    managedTenantId: string;
    clientId: string;
    partitionCriteria: Record<string, unknown> | null;
    provisioningMode: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
    entitlementGroupId?: string | null;
    defaultRoleName?: string | null;
    workflowTarget?: string | null;
    workflowConfig?: Record<string, unknown> | null;
  }): Promise<string> {
    const mappingId = randomUUID();
    await db('entra_client_tenant_mappings').insert({
      tenant: params.tenantId,
      mapping_id: mappingId,
      managed_tenant_id: params.managedTenantId,
      client_id: params.clientId,
      mapping_state: 'mapped',
      is_active: true,
      revision: 1,
      partition_criteria: params.partitionCriteria ? JSON.stringify(params.partitionCriteria) : null,
      client_portal_entra_provisioning_mode: params.provisioningMode,
      client_portal_entitlement_group_id: params.entitlementGroupId ?? null,
      client_portal_entitlement_membership_mode: 'transitive',
      client_portal_default_role_name: params.defaultRoleName ?? null,
      client_portal_workflow_target: params.workflowTarget ?? null,
      client_portal_workflow_config: params.workflowConfig
        ? JSON.stringify(params.workflowConfig)
        : null,
    });
    return mappingId;
  }

  it('F032 & F033: applies independent portal policies per sibling mapping and validates Microsoft sign-in per owning client', async () => {
    state.publishedWorkflowEvents.length = 0;

    const fixture = await seedTenantFixture();
    const { tenantId, clientRoleApproverId, clientRoleUserId } = fixture;
    const entraTenantId = randomUUID();
    const managedTenantId = await seedManagedDirectory(tenantId, entraTenantId, 'Shared HoldCo');

    const clientA = await seedClient(tenantId, 'Alpha Co');
    const clientB = await seedClient(tenantId, 'Beta Co');
    const clientC = await seedClient(tenantId, 'Gamma Co');

    const mappingA = await seedMapping({
      tenantId,
      managedTenantId,
      clientId: clientA,
      partitionCriteria: { version: 1, emailDomains: ['alpha.test'] },
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-portal-alpha',
      defaultRoleName: 'Client Approver',
    });
    const mappingB = await seedMapping({
      tenantId,
      managedTenantId,
      clientId: clientB,
      partitionCriteria: { version: 1, emailDomains: ['beta.test'] },
      provisioningMode: 'workflow_managed',
      entitlementGroupId: 'grp-portal-beta',
      defaultRoleName: 'Admin',
      workflowTarget: 'wf-beta-portal',
      workflowConfig: { queue: 'beta-approvals' },
    });
    const mappingC = await seedMapping({
      tenantId,
      managedTenantId,
      clientId: clientC,
      partitionCriteria: { version: 1, emailDomains: ['gamma.test'] },
      provisioningMode: 'disabled',
      entitlementGroupId: 'grp-portal-gamma',
      defaultRoleName: 'Admin',
    });

    const oidAlice = randomUUID();
    const oidAaron = randomUUID();
    const oidBeth = randomUUID();
    const oidGreg = randomUUID();

    const snapshot = buildSnapshot(
      managedTenantId,
      entraTenantId,
      [
        buildSnapshotUser(entraTenantId, oidAlice, 'alice@alpha.test', { displayName: 'Alice Alpha' }),
        buildSnapshotUser(entraTenantId, oidAaron, 'aaron@alpha.test', { displayName: 'Aaron Alpha' }),
        buildSnapshotUser(entraTenantId, oidBeth, 'beth@beta.test', { displayName: 'Beth Beta' }),
        buildSnapshotUser(entraTenantId, oidGreg, 'greg@gamma.test', { displayName: 'Greg Gamma' }),
      ],
      {
        groupMemberships: {
          'grp-portal-alpha': {
            status: 'known',
            groupId: 'grp-portal-alpha',
            memberObjectIds: [oidAlice],
            pages: 1,
          },
          'grp-portal-beta': {
            status: 'known',
            groupId: 'grp-portal-beta',
            memberObjectIds: [oidBeth],
            pages: 1,
          },
          'grp-portal-gamma': {
            status: 'known',
            groupId: 'grp-portal-gamma',
            memberObjectIds: [oidGreg],
            pages: 1,
          },
        },
      }
    );

    const planned = await planManagedDirectorySyncWithDb(db, {
      tenantId,
      managedTenantId,
      snapshot,
    });
    expect(planned).not.toBeNull();

    for (const slice of planned!.plan.clientSlices) {
      const groupId = slice.mapping.clientPortalEntitlementGroupId ?? null;
      const membershipMode = slice.mapping.clientPortalEntitlementMembershipMode ?? 'transitive';
      const groupFact = groupId ? snapshot.groupMemberships[groupId] : undefined;
      const knownMembers = new Set(
        groupFact && groupFact.status === 'known'
          ? groupFact.memberObjectIds.map((id) => id.toLowerCase())
          : []
      );
      const usersWithEntitlement = slice.users.map((u) => ({
        ...u,
        clientPortalEntitlement: {
          groupId,
          membershipMode,
          isMember: groupId ? knownMembers.has(u.entraObjectId.toLowerCase()) : null,
        },
      }));

      const res = await executeEntraSync({
        tenantId,
        clientId: slice.mapping.clientId,
        managedTenantId,
        mappingId: slice.mapping.mappingId,
        expectedMappingRevision: slice.mapping.revision,
        users: usersWithEntitlement,
        fieldSyncConfig: planned!.context.fieldSyncConfig,
        dryRun: false,
        portalEntitlement: {
          provisioningMode: slice.mapping.clientPortalEntraProvisioningMode ?? 'disabled',
          groupId,
          membershipMode,
          defaultRoleName: slice.mapping.clientPortalDefaultRoleName ?? 'User',
          workflowTarget: slice.mapping.clientPortalWorkflowTarget ?? null,
          workflowConfig: slice.mapping.clientPortalWorkflowConfig ?? null,
          deactivateOnEntitlementRemoval: planned!.context.deactivateOnEntitlementRemoval,
        },
        syncRunId: 'run-s9-siblings',
      });
      expect(res.counters.failed).toBe(0);
    }

    // Client A (built_in): Alice gets a portal user with Client Approver role and owning provenance; Aaron does not.
    const aliceUser = await db('users')
      .where({ tenant: tenantId, email: 'alice@alpha.test', user_type: 'client' })
      .first();
    expect(aliceUser).toBeDefined();
    expect(aliceUser.is_inactive).toBe(false);
    expect(aliceUser.client_portal_entra_metadata).toMatchObject({
      managed: true,
      clientId: clientA,
      mappingId: mappingA,
      managedTenantId,
      entraTenantId,
      entraObjectId: oidAlice,
    });

    const aliceRoles = await db('user_roles')
      .where({ tenant: tenantId, user_id: aliceUser.user_id })
      .select('role_id');
    expect(aliceRoles.map((r) => r.role_id)).toEqual([clientRoleApproverId]);

    const aliceAuthLink = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: aliceUser.user_id, provider: 'microsoft' })
      .first();
    expect(aliceAuthLink?.provider_account_id).toBe(oidAlice);
    expect(aliceAuthLink?.metadata).toMatchObject({
      source: 'entra_sync',
      clientId: clientA,
      mappingId: mappingA,
    });

    // S9 regression (Issue 2): subsequent sign-in callback upsert must preserve provisioning ownership metadata.
    await upsertOAuthAccountLink(
      {
        tenant: tenantId,
        userId: aliceUser.user_id,
        provider: 'microsoft',
        providerAccountId: oidAlice,
        providerEmail: 'alice@alpha.test',
        metadata: {
          linkMode: 'login',
          provider: 'azure-ad',
        },
      },
      db
    );
    const aliceAuthLinkAfterSignIn = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: aliceUser.user_id, provider: 'microsoft' })
      .first();
    expect(aliceAuthLinkAfterSignIn?.metadata).toMatchObject({
      source: 'entra_sync',
      clientId: clientA,
      mappingId: mappingA,
      managedTenantId,
      entraTenantId,
      linkMode: 'login',
    });

    const aaronUser = await db('users')
      .where({ tenant: tenantId, email: 'aaron@alpha.test', user_type: 'client' })
      .first();
    expect(aaronUser).toBeUndefined();

    // Client B (workflow_managed): Beth gets no built-in portal user; receives owning workflow event.
    const bethUser = await db('users')
      .where({ tenant: tenantId, email: 'beth@beta.test', user_type: 'client' })
      .first();
    expect(bethUser).toBeUndefined();
    expect(state.publishedWorkflowEvents).toHaveLength(1);
    expect(state.publishedWorkflowEvents[0]).toMatchObject({
      eventType: 'ENTRA_PORTAL_ACCESS_ELIGIBLE',
      payload: {
        tenantId,
        clientId: clientB,
        mappingId: mappingB,
        recommendedDefaultRole: 'Admin',
        workflowTarget: 'wf-beta-portal',
        workflowConfig: { queue: 'beta-approvals' },
        idempotencyKey: expect.stringContaining(`${clientB}:${mappingB}:`),
      },
    });

    // Client C (disabled): Greg gets neither built-in portal user nor workflow event despite workspace default built_in.
    const gregUser = await db('users')
      .where({ tenant: tenantId, email: 'greg@gamma.test', user_type: 'client' })
      .first();
    expect(gregUser).toBeUndefined();
    expect(mappingC).toBeTruthy();

    // Provision a second built-in portal user for Beth in Client B to verify distinct client sign-in contexts.
    const bethContact = await db('contacts')
      .where({ tenant: tenantId, client_id: clientB, email: 'beth@beta.test' })
      .first();
    const bethProvisioned = await handleEligibleClientPortalProvisioning(
      {
        tenantId,
        clientId: clientB,
        managedTenantId,
        mappingId: mappingB,
        contactNameId: bethContact.contact_name_id,
        defaultRoleName: 'User',
      },
      {
        ...buildSnapshotUser(entraTenantId, oidBeth, 'beth@beta.test'),
        clientPortalEntitlement: { groupId: 'grp-portal-beta', membershipMode: 'transitive', isMember: true },
      }
    );
    expect(bethProvisioned).toEqual({ outcome: 'provisioned' });

    // Steady-state lifecycle isolation: running ineligible lifecycle for Client A's slice cannot deactivate Beth in Client B.
    const crossClientLifecycle = await handleIneligibleClientPortalLifecycle(
      {
        tenantId,
        clientId: clientA,
        managedTenantId,
        mappingId: mappingA,
        contactNameId: String(aliceUser.contact_id),
      },
      buildSnapshotUser(entraTenantId, oidBeth, 'beth@beta.test'),
      { eligible: false, reason: 'missing_entitlement' },
      { deactivateOnEntitlementRemoval: true }
    );
    expect(crossClientLifecycle).toEqual({ outcome: 'none' });
    const bethAfterCrossLifecycle = await db('users')
      .where({ tenant: tenantId, email: 'beth@beta.test', user_type: 'client' })
      .first();
    expect(bethAfterCrossLifecycle.is_inactive).toBe(false);

    // Microsoft sign-in for Alice resolves Client A's validated (tenant, clientId, contactId).
    const aliceSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'alice@alpha.test',
      profile: { oid: oidAlice, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(aliceSignIn)).toBe(false);
    expect(aliceSignIn).toMatchObject({
      id: aliceUser.user_id,
      tenant: tenantId,
      user_type: 'client',
      clientId: clientA,
      contactId: aliceUser.contact_id,
    });

    // Microsoft sign-in for Beth resolves Client B's validated (tenant, clientId, contactId).
    const bethSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'beth@beta.test',
      profile: { oid: oidBeth, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(bethSignIn)).toBe(false);
    expect(bethSignIn).toMatchObject({
      id: bethAfterCrossLifecycle.user_id,
      tenant: tenantId,
      user_type: 'client',
      clientId: clientB,
      contactId: bethContact.contact_name_id,
    });

    // Single-client legacy directory parity: inherits workspace defaults (`built_in`, `User`) and signs in cleanly.
    const singleEntraTenantId = randomUUID();
    const singleManagedTenantId = await seedManagedDirectory(tenantId, singleEntraTenantId, 'Solo Corp');
    const soloClient = await seedClient(tenantId, 'Solo Client');
    const soloMapping = await seedMapping({
      tenantId,
      managedTenantId: singleManagedTenantId,
      clientId: soloClient,
      partitionCriteria: null,
      provisioningMode: 'inherit',
      entitlementGroupId: 'grp-solo',
      defaultRoleName: null,
    });
    const oidSolo = randomUUID();
    const soloSnapshot = buildSnapshot(singleManagedTenantId, singleEntraTenantId, [
      buildSnapshotUser(singleEntraTenantId, oidSolo, 'solo@solo.test', { displayName: 'Solo User' }),
    ]);
    const soloPlanned = await planManagedDirectorySyncWithDb(db, {
      tenantId,
      managedTenantId: singleManagedTenantId,
      snapshot: soloSnapshot,
    });
    const soloSlice = soloPlanned!.plan.clientSlices[0];
    expect(soloSlice.mapping.clientPortalEntraProvisioningMode).toBe('built_in');
    expect(soloSlice.mapping.clientPortalDefaultRoleName).toBe('User');
    await executeEntraSync({
      tenantId,
      clientId: soloClient,
      managedTenantId: singleManagedTenantId,
      mappingId: soloMapping,
      expectedMappingRevision: 1,
      users: soloSlice.users.map((u) => ({
        ...u,
        clientPortalEntitlement: { groupId: 'grp-solo', membershipMode: 'transitive', isMember: true },
      })),
      dryRun: false,
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'grp-solo',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
      },
    });
    const soloUser = await db('users')
      .where({ tenant: tenantId, email: 'solo@solo.test', user_type: 'client' })
      .first();
    const soloRoles = await db('user_roles').where({ tenant: tenantId, user_id: soloUser.user_id });
    expect(soloRoles.map((r) => r.role_id)).toEqual([clientRoleUserId]);

    const soloSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: 'solo@solo.test',
      profile: { oid: oidSolo, tid: singleEntraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(soloSignIn)).toBe(false);
    expect(soloSignIn).toMatchObject({
      id: soloUser.user_id,
      tenant: tenantId,
      user_type: 'client',
      clientId: soloClient,
      contactId: soloUser.contact_id,
    });
  }, 60_000);

  it('T014 (F032, F033, F035): rejects portal invitation & automatic provisioning conflicts with internal technician email or OAuth link, preserves internal roles, and blocks misdirected Microsoft sign-in', async () => {
    state.sentInvitationEmails.length = 0;

    const fixture = await seedTenantFixture();
    const { tenantId, internalTechRoleId } = fixture;
    const entraTenantId = randomUUID();
    const managedTenantId = await seedManagedDirectory(tenantId, entraTenantId, 'Conflict Corp');
    const clientA = await seedClient(tenantId, 'Conflict Client A');
    const clientB = await seedClient(tenantId, 'Conflict Client B');
    const mappingA = await seedMapping({
      tenantId,
      managedTenantId,
      clientId: clientA,
      partitionCriteria: { version: 1, emailDomains: ['conflict.test'] },
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-conflict-a',
      defaultRoleName: 'User',
    });
    await seedMapping({
      tenantId,
      managedTenantId,
      clientId: clientB,
      partitionCriteria: { version: 1, emailDomains: ['other.test'] },
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-conflict-b',
      defaultRoleName: 'User',
    });

    // Seed an existing internal technician with an internal role and an existing Microsoft OAuth link.
    const techUserId = randomUUID();
    const techOid = randomUUID();
    const techEmail = 'tech@conflict.test';
    await db('users').insert({
      tenant: tenantId,
      user_id: techUserId,
      username: techEmail,
      email: techEmail,
      hashed_password: 'hashed-tech-password',
      first_name: 'Terry',
      last_name: 'Tech',
      user_type: 'internal',
      is_inactive: false,
    });
    await db('user_roles').insert({
      tenant: tenantId,
      user_id: techUserId,
      role_id: internalTechRoleId,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: techUserId,
      provider: 'microsoft',
      provider_account_id: techOid,
      provider_email: techEmail,
      metadata: JSON.stringify({ source: 'internal_sso' }),
    });

    // Seed a client contact sharing the internal technician's email.
    const conflictingContactId = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: conflictingContactId,
      client_id: clientA,
      full_name: 'Terry Tech Contact',
      email: techEmail,
      is_inactive: false,
    });

    // 1. Portal invitation path: sendPortalInvitation & createClientPortalUser fail visibly with conflict.
    const inviteRes = await sendPortalInvitation(conflictingContactId);
    expect(inviteRes.success).toBe(false);
    expect(inviteRes.errorCode).toBe('PORTAL_USER_ALREADY_EXISTS');
    expect(inviteRes.error).toContain('internal user');
    expect(state.sentInvitationEmails).toHaveLength(0);

    const createRes = await createClientPortalUser({
      contactId: conflictingContactId,
      password: 'ValidPassword123!',
    });
    expect(createRes.success).toBe(false);
    expect(createRes.errorCode).toBe('PORTAL_USER_ALREADY_EXISTS');
    expect(createRes.error).toContain('internal user');

    // Verify zero invitation rows and unchanged internal technician & roles.
    const invitationsCount = await db('portal_invitations')
      .where({ tenant: tenantId, contact_id: conflictingContactId })
      .count('* as count')
      .first();
    expect(Number(invitationsCount?.count)).toBe(0);

    // 2. Automatic Entra built-in provisioning with internal technician's email (different Entra OID).
    const newOidForSameEmail = randomUUID();
    const runEmailConflictSync = () =>
      executeEntraSync({
        tenantId,
        clientId: clientA,
        managedTenantId,
        mappingId: mappingA,
        expectedMappingRevision: 1,
        dryRun: false,
        users: [
          {
            ...buildSnapshotUser(entraTenantId, newOidForSameEmail, techEmail, {
              displayName: 'Terry Tech',
            }),
            clientPortalEntitlement: {
              groupId: 'grp-conflict-a',
              membershipMode: 'transitive',
              isMember: true,
            },
          },
        ],
        portalEntitlement: {
          provisioningMode: 'built_in',
          groupId: 'grp-conflict-a',
          membershipMode: 'transitive',
          defaultRoleName: 'User',
        },
      });

    const emailConflictRun1 = await runEmailConflictSync();
    expect(emailConflictRun1.counters).toMatchObject({ linked: 1, skipped: 1, failed: 0 });
    expect(emailConflictRun1.userIssues).toEqual([
      expect.objectContaining({
        severity: 'notice',
        entraObjectId: newOidForSameEmail,
        message: expect.stringContaining('email conflict'),
      }),
    ]);

    // Re-running deduplicates the review queue item instead of duplicating rows.
    const emailConflictRun2 = await runEmailConflictSync();
    expect(emailConflictRun2.counters).toMatchObject({ linked: 1, skipped: 1, failed: 0 });

    const emailConflictQueueRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        client_id: clientA,
        entra_object_id: newOidForSameEmail.toLowerCase(),
        status: 'open',
      })
      .select('*');
    expect(emailConflictQueueRows).toHaveLength(1);
    expect(emailConflictQueueRows[0].payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'email_conflict',
      source: 'entra_sync',
      mappingId: mappingA,
      contactNameId: conflictingContactId,
    });

    // 3. Automatic Entra built-in provisioning with a unique email but conflicting Microsoft OAuth link (`techOid`).
    const oauthConflictEmail = 'oauth-collision@conflict.test';
    const oauthConflictRun = await executeEntraSync({
      tenantId,
      clientId: clientA,
      managedTenantId,
      mappingId: mappingA,
      expectedMappingRevision: 1,
      dryRun: false,
      users: [
        {
          ...buildSnapshotUser(entraTenantId, techOid, oauthConflictEmail, {
            displayName: 'OAuth Collision User',
          }),
          clientPortalEntitlement: {
            groupId: 'grp-conflict-a',
            membershipMode: 'transitive',
            isMember: true,
          },
        },
      ],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'grp-conflict-a',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
      },
    });
    expect(oauthConflictRun.counters).toMatchObject({ created: 1, skipped: 1, failed: 0 });
    expect(oauthConflictRun.userIssues).toEqual([
      expect.objectContaining({
        severity: 'notice',
        entraObjectId: techOid,
        message: expect.stringContaining('Microsoft OAuth account link'),
      }),
    ]);

    const oauthConflictQueueRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        client_id: clientA,
        entra_object_id: techOid.toLowerCase(),
        status: 'open',
      })
      .select('*');
    expect(oauthConflictQueueRows).toHaveLength(1);
    expect(oauthConflictQueueRows[0].payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'oauth_link_conflict',
      source: 'entra_sync',
    });

    // Zero client portal users were created for either conflicting user.
    const clientUsers = await db('users')
      .where({ tenant: tenantId, user_type: 'client' })
      .whereIn('email', [techEmail, oauthConflictEmail]);
    expect(clientUsers).toHaveLength(0);

    // Internal technician row, OAuth link, and internal roles remain completely untouched.
    const techUserAfter = await db('users')
      .where({ tenant: tenantId, user_id: techUserId })
      .first();
    expect(techUserAfter).toMatchObject({
      user_type: 'internal',
      is_inactive: false,
      contact_id: null,
      email: techEmail,
    });
    const techRolesAfter = await db('user_roles')
      .where({ tenant: tenantId, user_id: techUserId })
      .select('role_id');
    expect(techRolesAfter.map((r) => r.role_id)).toEqual([internalTechRoleId]);
    const techLinkAfter = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: techUserId, provider: 'microsoft' })
      .first();
    expect(techLinkAfter?.provider_account_id).toBe(techOid);

    // 4. Provision a valid Client A portal user, then test forward OAuth link protection & sign-in conflict rejection.
    const validEmail = 'clean-portal@conflict.test';
    const validOid = randomUUID();
    const validSync = await executeEntraSync({
      tenantId,
      clientId: clientA,
      managedTenantId,
      mappingId: mappingA,
      expectedMappingRevision: 1,
      dryRun: false,
      users: [
        {
          ...buildSnapshotUser(entraTenantId, validOid, validEmail, { displayName: 'Clean Portal' }),
          clientPortalEntitlement: {
            groupId: 'grp-conflict-a',
            membershipMode: 'transitive',
            isMember: true,
          },
        },
      ],
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'grp-conflict-a',
        membershipMode: 'transitive',
        defaultRoleName: 'User',
      },
    });
    expect(validSync.counters).toMatchObject({ created: 1, skipped: 0, failed: 0 });
    const validPortalUser = await db('users')
      .where({ tenant: tenantId, email: validEmail, user_type: 'client' })
      .first();

    // Forward OAuth conflict: provisioning a different OID onto the same contact must NOT overwrite `validOid`.
    const spoofedOid = randomUUID();
    const forwardConflictResult = await handleEligibleClientPortalProvisioning(
      {
        tenantId,
        clientId: clientA,
        managedTenantId,
        mappingId: mappingA,
        contactNameId: validPortalUser.contact_id,
        defaultRoleName: 'User',
      },
      {
        ...buildSnapshotUser(entraTenantId, spoofedOid, validEmail),
        clientPortalEntitlement: {
          groupId: 'grp-conflict-a',
          membershipMode: 'transitive',
          isMember: true,
        },
      }
    );
    expect(forwardConflictResult).toEqual({
      outcome: 'skipped_conflict',
      reason: 'oauth_link_conflict',
    });
    const validLinkStillIntact = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: validPortalUser.user_id, provider: 'microsoft' })
      .first();
    expect(validLinkStillIntact?.provider_account_id).toBe(validOid);

    // 5. Microsoft sign-in checks:
    // 5a. Internal tech email attempting client portal sign-in is rejected (no portal account exists, never authenticates internal user).
    const techAsPortalSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: techEmail,
      profile: { oid: techOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(techAsPortalSignIn)).toBe(true);
    expect(techAsPortalSignIn.authFailure?.code).toBe('no_matching_user');

    // 5b. Client portal user signing in with internal tech's conflicting Microsoft OID is rejected & queued for review.
    const portalWithTechOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: validEmail,
      profile: { oid: techOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(portalWithTechOid)).toBe(true);
    expect(portalWithTechOid.authFailure?.code).toBe('no_matching_user');

    // 5c. Client portal user signing in with a spoofed/different Microsoft OID is rejected.
    const portalWithSpoofedOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: validEmail,
      profile: { oid: spoofedOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(portalWithSpoofedOid)).toBe(true);
    expect(portalWithSpoofedOid.authFailure?.code).toBe('no_matching_user');

    // 5d. Internal technician signing in with Client A portal user's OID is rejected.
    const techWithPortalOid = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: techEmail,
      profile: { oid: validOid, tid: entraTenantId },
      scopeTenantId: tenantId,
      userTypeHint: 'internal',
    });
    expect(isOAuthMappingFailure(techWithPortalOid)).toBe(true);
    expect(techWithPortalOid.authFailure?.code).toBe('no_matching_user');

    // 5e. Internal technician signing in with their OWN OID succeeds strictly as internal user (no clientId/contactId).
    const techOwnSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: techEmail,
      profile: { oid: techOid, tid: entraTenantId },
      scopeTenantId: tenantId,
      userTypeHint: 'internal',
    });
    expect(isOAuthMappingFailure(techOwnSignIn)).toBe(false);
    expect(techOwnSignIn).toMatchObject({
      id: techUserId,
      tenant: tenantId,
      user_type: 'internal',
    });
    expect(techOwnSignIn.clientId).toBeUndefined();
    expect(techOwnSignIn.contactId).toBeUndefined();

    // 5f. Client portal user whose canonical Entra link points to Client B while contact belongs to Client A is rejected.
    const movedContactB = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: movedContactB,
      client_id: clientB,
      full_name: 'Clean Portal in B',
      email: 'clean-portal-b@other.test',
      is_inactive: false,
    });
    await db('entra_contact_links')
      .where({ tenant: tenantId, entra_tenant_id: entraTenantId, entra_object_id: validOid })
      .update({
        client_id: clientB,
        contact_name_id: movedContactB,
      });

    const misalignedCanonicalSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: validEmail,
      profile: { oid: validOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(misalignedCanonicalSignIn)).toBe(true);
    expect(misalignedCanonicalSignIn.authFailure?.code).toBe('no_matching_user');

    // 6. Queue collision & contact-resolution rejection for portal_identity_conflict rows:
    const portalConflictItemId = String(emailConflictQueueRows[0].queue_item_id);
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId,
        queueItemId: portalConflictItemId,
        contactNameId: conflictingContactId,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_QUEUE_ITEM_REASON', httpStatus: 409 });

    await expect(
      resolveEntraQueueToNewContact({
        tenantId,
        queueItemId: portalConflictItemId,
        actor: state.activeActor,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_QUEUE_ITEM_REASON', httpStatus: 409 });

    // Queueing an ambiguous contact match for the same identity must not overwrite the open portal conflict row.
    const dupContactA = randomUUID();
    const dupContactB = randomUUID();
    const ambQueueRes = await queueAmbiguousEntraMatch({
      tenantId,
      managedTenantId,
      clientId: clientA,
      user: buildSnapshotUser(entraTenantId, newOidForSameEmail.toLowerCase(), techEmail),
      candidates: [
        { contactNameId: dupContactA, clientId: clientA, email: techEmail, fullName: 'Dup A', isInactive: false },
        { contactNameId: dupContactB, clientId: clientA, email: techEmail, fullName: 'Dup B', isInactive: false },
      ],
    });
    expect(ambQueueRes.queueItemId).not.toBe(portalConflictItemId);
    const portalRowStillIntact = await db('entra_contact_reconciliation_queue')
      .where({ tenant: tenantId, queue_item_id: portalConflictItemId })
      .first();
    expect(portalRowStillIntact?.status).toBe('open');
    expect(portalRowStillIntact?.payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'email_conflict',
    });

    // 7. Mixed-case Microsoft OID reverse conflict protection across provisioning, upsertOAuthAccountLink, and findOAuthAccountLink:
    const mixedCaseTechOid = techOid.toUpperCase();
    const mixedCaseContactId = randomUUID();
    const mixedCaseEmail = 'mixed-case-oid@conflict.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: mixedCaseContactId,
      client_id: clientA,
      full_name: 'Mixed Case OID Contact',
      email: mixedCaseEmail,
      is_inactive: false,
    });
    const mixedCaseProvisionResult = await handleEligibleClientPortalProvisioning(
      {
        tenantId,
        clientId: clientA,
        managedTenantId,
        mappingId: mappingA,
        contactNameId: mixedCaseContactId,
        defaultRoleName: 'User',
      },
      {
        ...buildSnapshotUser(entraTenantId, mixedCaseTechOid, mixedCaseEmail),
        clientPortalEntitlement: {
          groupId: 'grp-conflict-a',
          membershipMode: 'transitive',
          isMember: true,
        },
      }
    );
    expect(mixedCaseProvisionResult).toEqual({
      outcome: 'skipped_conflict',
      reason: 'oauth_link_conflict',
    });

    await expect(
      upsertOAuthAccountLink(
        {
          tenant: tenantId,
          userId: validPortalUser.user_id,
          provider: 'microsoft',
          providerAccountId: mixedCaseTechOid,
          providerEmail: validEmail,
        },
        db
      )
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);

    const foundMixedCaseLink = await findOAuthAccountLink('microsoft', mixedCaseTechOid, tenantId);
    expect(foundMixedCaseLink?.user_id).toBe(techUserId);

    // 8. Duplicate client-portal email on Microsoft sign-in is rejected & routed to review instead of picking `.first()`:
    const dupEmail = 'duplicate-client@conflict.test';
    const dupOid = randomUUID();
    const dupClientContact1 = randomUUID();
    const dupClientContact2 = randomUUID();
    await db('contacts').insert([
      {
        tenant: tenantId,
        contact_name_id: dupClientContact1,
        client_id: clientA,
        full_name: 'Dup Client One',
        email: dupEmail,
        is_inactive: false,
      },
      {
        tenant: tenantId,
        contact_name_id: dupClientContact2,
        client_id: clientB,
        full_name: 'Dup Client Two',
        email: 'duplicate-client-contact-2@other.test',
        is_inactive: false,
      },
    ]);
    await db('users').insert([
      {
        tenant: tenantId,
        user_id: randomUUID(),
        username: `${dupEmail}-1`,
        email: dupEmail,
        hashed_password: 'hashed-password',
        first_name: 'Dup',
        last_name: 'One',
        user_type: 'client',
        contact_id: dupClientContact1,
        is_inactive: false,
      },
      {
        tenant: tenantId,
        user_id: randomUUID(),
        username: `${dupEmail}-2`,
        email: dupEmail,
        hashed_password: 'hashed-password',
        first_name: 'Dup',
        last_name: 'Two',
        user_type: 'client',
        contact_id: dupClientContact2,
        is_inactive: false,
      },
    ]);

    const duplicateClientSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: dupEmail,
      profile: { oid: dupOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(duplicateClientSignIn)).toBe(true);
    expect(duplicateClientSignIn.authFailure).toEqual({
      code: 'no_matching_user',
      providerEmail: dupEmail,
      userType: 'client',
    });

    const dupEmailConflictRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        entra_object_id: dupOid.toLowerCase(),
        status: 'open',
      })
      .select('*');
    expect(dupEmailConflictRows).toHaveLength(1);
    expect(dupEmailConflictRows[0].payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'email_conflict',
      source: 'microsoft_sign_in',
    });

    // 9. S9/SECURITY: end-to-end mapper + final signIn callback consistency for:
    //    (a) unbound mapped-client user with autoLinkClient: false (denied without signed link; allowed with signed link),
    //    (b) missing oid (rejected fail-closed in both mapper and callback),
    //    (c) canonical active entra_contact_links with autoLinkClient: false and no user_auth_accounts row (accepted without creating OAuth row),
    //    (d) autoLinkClient: true + non-conflict upsert failure (fails closed).
    const unboundEmail = 'unbound-client@conflict.test';
    const unboundContactId = randomUUID();
    const unboundUserId = randomUUID();
    const unboundOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: unboundContactId,
      client_id: clientA,
      full_name: 'Unbound Portal Contact',
      email: unboundEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: unboundUserId,
      username: unboundEmail,
      email: unboundEmail,
      hashed_password: 'hashed-password',
      first_name: 'Unbound',
      last_name: 'Client',
      user_type: 'client',
      contact_id: unboundContactId,
      is_inactive: false,
    });

    // 9a. Without signed link authorization and autoLinkClient: false -> mapper passes (no conflicts), final callback denies (false).
    const unboundDenied = await runMicrosoftClientSignInEndToEnd({
      email: unboundEmail,
      tenantId,
      oid: unboundOid,
      tid: entraTenantId,
    });
    expect(isOAuthMappingFailure(unboundDenied.mapped)).toBe(false);
    expect(unboundDenied.signInResult).toBe(false);
    const unboundLinksAfterDenial = await db('user_auth_accounts').where({
      tenant: tenantId,
      user_id: unboundUserId,
      provider: 'microsoft',
    });
    expect(unboundLinksAfterDenial).toHaveLength(0);

    // 9b. Missing `oid` fails closed in the mapper (and callback redirects to client-portal signin, never /msp/profile or true).
    const missingOidE2e = await runMicrosoftClientSignInEndToEnd({
      email: unboundEmail,
      tenantId,
      tid: entraTenantId,
      connectSsoClientUserId: unboundUserId,
      setLinkCookieForUserId: unboundUserId,
    });
    expect(isOAuthMappingFailure(missingOidE2e.mapped)).toBe(true);
    expect(missingOidE2e.mapped.authFailure?.code).toBe('no_matching_user');
    expect(missingOidE2e.mapped.authFailure?.userType).toBe('client');
    expect(typeof missingOidE2e.signInResult).toBe('string');
    expect(String(missingOidE2e.signInResult)).toContain('/auth/client-portal/signin?');
    expect(String(missingOidE2e.signInResult)).not.toContain('/msp/profile');

    // 9c. Explicit Connect SSO signed link authorization via prepareSsoLinkResolutionAction + LINK_STATE_COOKIE
    //     under autoLinkClient: false -> resolves through azure-ad profile() as client user, passes callback, persists link.
    const unboundSignedLink = await runMicrosoftClientSignInEndToEnd({
      email: unboundEmail,
      tenantId,
      oid: unboundOid,
      tid: entraTenantId,
      connectSsoClientUserId: unboundUserId,
      setLinkCookieForUserId: unboundUserId,
    });
    expect(isOAuthMappingFailure(unboundSignedLink.mapped)).toBe(false);
    expect(unboundSignedLink.mapped).toMatchObject({
      id: unboundUserId,
      tenant: tenantId,
      user_type: 'client',
      clientId: clientA,
      contactId: unboundContactId,
    });
    expect(unboundSignedLink.signInResult).toBe(true);
    const unboundLinkAfterSigned = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: unboundUserId, provider: 'microsoft' })
      .first();
    expect(unboundLinkAfterSigned?.provider_account_id).toBe(unboundOid);

    // 9d. Canonical active entra_contact_links with autoLinkClient: false and NO user_auth_accounts row ->
    //     accepted end-to-end by both mapper and final signIn callback without silently creating a user_auth_accounts row.
    const canonicalEmail = 'canonical-only@conflict.test';
    const canonicalContactId = randomUUID();
    const canonicalUserId = randomUUID();
    const canonicalOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: canonicalContactId,
      client_id: clientA,
      full_name: 'Canonical Only Contact',
      email: canonicalEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: canonicalUserId,
      username: canonicalEmail,
      email: canonicalEmail,
      hashed_password: 'hashed-password',
      first_name: 'Canonical',
      last_name: 'Only',
      user_type: 'client',
      contact_id: canonicalContactId,
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: tenantId,
      link_id: randomUUID(),
      contact_name_id: canonicalContactId,
      client_id: clientA,
      entra_tenant_id: entraTenantId,
      entra_object_id: canonicalOid,
      link_status: 'active',
      is_active: true,
    });

    const canonicalE2e = await runMicrosoftClientSignInEndToEnd({
      email: canonicalEmail,
      tenantId,
      oid: canonicalOid.toUpperCase(),
      tid: entraTenantId.toUpperCase(),
    });
    expect(isOAuthMappingFailure(canonicalE2e.mapped)).toBe(false);
    expect(canonicalE2e.signInResult).toBe(true);
    const canonicalAuthRows = await db('user_auth_accounts').where({
      tenant: tenantId,
      user_id: canonicalUserId,
      provider: 'microsoft',
    });
    expect(canonicalAuthRows).toHaveLength(0);

    // 10. Explicit fixture: unlinked Microsoft client-portal user whose client has NO Entra mapping at all.
    const unmappedClient = await seedClient(tenantId, 'Unmapped Standalone Client');
    const unmappedClientMappings = await db('entra_client_tenant_mappings').where({
      tenant: tenantId,
      client_id: unmappedClient,
    });
    expect(unmappedClientMappings).toHaveLength(0);

    const unmappedEmail = 'portal-user@unmapped-client.test';
    const unmappedContactId = randomUUID();
    const unmappedUserId = randomUUID();
    const unmappedOid = randomUUID();
    const externalEntraTid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: unmappedContactId,
      client_id: unmappedClient,
      full_name: 'Unmapped Client Contact',
      email: unmappedEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: unmappedUserId,
      username: unmappedEmail,
      email: unmappedEmail,
      hashed_password: 'hashed-password',
      first_name: 'Unmapped',
      last_name: 'User',
      user_type: 'client',
      contact_id: unmappedContactId,
      is_inactive: false,
    });

    // 10a. Option B: Unmapped client + autoLinkClient: false + unlinked user (no conflict, no metadata) ->
    //      ALLOWED for email-match continuity with zero user_auth_accounts rows created.
    const unmappedAllowed = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      oid: unmappedOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(unmappedAllowed.mapped)).toBe(false);
    expect(unmappedAllowed.mapped).toMatchObject({
      id: unmappedUserId,
      clientId: unmappedClient,
      contactId: unmappedContactId,
    });
    expect(unmappedAllowed.signInResult).toBe(true);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: unmappedUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    // 10a-ii. Option B missing-oid parity for unmapped, unlinked client:
    //         non-linking read-only continuity is allowed without writing user_auth_accounts,
    //         while explicit Connect SSO signed link flow without oid fails closed.
    const unmappedMissingOidAllowed = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(unmappedMissingOidAllowed.mapped)).toBe(false);
    expect(unmappedMissingOidAllowed.signInResult).toBe(true);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: unmappedUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    const unmappedSignedMissingOidDenied = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      tid: externalEntraTid,
      connectSsoClientUserId: unmappedUserId,
      signedState: buildSignedLinkState(unmappedUserId),
    });
    expect(isOAuthMappingFailure(unmappedSignedMissingOidDenied.mapped)).toBe(false);
    expect(unmappedSignedMissingOidDenied.signInResult).toBe(false);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: unmappedUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    // 10a-iii. Option B edge matrix under autoLinkClient: false:
    //   - Mapped client with provisioning_mode='disabled' -> DENIED.
    const disabledMappedClient = await seedClient(tenantId, 'Mapped Disabled Portal Client');
    const disabledMappedDirId = await seedManagedDirectory(
      tenantId,
      randomUUID(),
      'Mapped Disabled Dir'
    );
    await seedMapping({
      tenantId,
      managedTenantId: disabledMappedDirId,
      clientId: disabledMappedClient,
      partitionCriteria: null,
      provisioningMode: 'disabled',
    });
    const disabledMappedEmail = 'disabled-mapped@conflict.test';
    const disabledMappedContactId = randomUUID();
    const disabledMappedUserId = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: disabledMappedContactId,
      client_id: disabledMappedClient,
      full_name: 'Disabled Mapped Contact',
      email: disabledMappedEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: disabledMappedUserId,
      username: disabledMappedEmail,
      email: disabledMappedEmail,
      hashed_password: 'hashed-password',
      first_name: 'Disabled',
      last_name: 'Mapped',
      user_type: 'client',
      contact_id: disabledMappedContactId,
      is_inactive: false,
    });
    const disabledMappedDenied = await runMicrosoftClientSignInEndToEnd({
      email: disabledMappedEmail,
      tenantId,
      oid: randomUUID(),
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(disabledMappedDenied.mapped)).toBe(false);
    expect(disabledMappedDenied.signInResult).toBe(false);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: disabledMappedUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    //   - Client with ONLY a retired mapping (is_active = false, no active links, no metadata) -> ALLOWED without OAuth write.
    const retiredMappedClient = await seedClient(tenantId, 'Retired Mapping Client');
    const retiredDirId = await seedManagedDirectory(tenantId, randomUUID(), 'Retired Dir');
    await db('entra_client_tenant_mappings').insert({
      tenant: tenantId,
      mapping_id: randomUUID(),
      managed_tenant_id: retiredDirId,
      client_id: retiredMappedClient,
      mapping_state: 'mapped',
      is_active: false,
      revision: 1,
      client_portal_entra_provisioning_mode: 'built_in',
      client_portal_entitlement_membership_mode: 'transitive',
    });
    const retiredEmail = 'retired-mapped@conflict.test';
    const retiredContactId = randomUUID();
    const retiredUserId = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: retiredContactId,
      client_id: retiredMappedClient,
      full_name: 'Retired Mapping Contact',
      email: retiredEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: retiredUserId,
      username: retiredEmail,
      email: retiredEmail,
      hashed_password: 'hashed-password',
      first_name: 'Retired',
      last_name: 'User',
      user_type: 'client',
      contact_id: retiredContactId,
      is_inactive: false,
    });
    const retiredAllowed = await runMicrosoftClientSignInEndToEnd({
      email: retiredEmail,
      tenantId,
      oid: randomUUID(),
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(retiredAllowed.mapped)).toBe(false);
    expect(retiredAllowed.signInResult).toBe(true);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: retiredUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    //   - User with client_portal_entra_metadata binding on an unmapped client -> DENIED.
    const metaBoundEmail = 'meta-bound@unmapped-client.test';
    const metaBoundContactId = randomUUID();
    const metaBoundUserId = randomUUID();
    const metaBoundOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: metaBoundContactId,
      client_id: unmappedClient,
      full_name: 'Metadata Bound Contact',
      email: metaBoundEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: metaBoundUserId,
      username: metaBoundEmail,
      email: metaBoundEmail,
      hashed_password: 'hashed-password',
      first_name: 'Meta',
      last_name: 'Bound',
      user_type: 'client',
      contact_id: metaBoundContactId,
      is_inactive: false,
      client_portal_entra_metadata: JSON.stringify({
        managed: true,
        clientId: unmappedClient,
        entraTenantId: externalEntraTid,
        entraObjectId: metaBoundOid,
      }),
    });
    const metaBoundDenied = await runMicrosoftClientSignInEndToEnd({
      email: metaBoundEmail,
      tenantId,
      oid: metaBoundOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(metaBoundDenied.mapped)).toBe(false);
    expect(metaBoundDenied.signInResult).toBe(false);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: metaBoundUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    // 10b. Unmapped client + autoLinkClient: false + Connect SSO prepareSsoLinkResolutionAction + valid signed state -> allowed and linked.
    const unmappedSignedAllowed = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      oid: unmappedOid,
      tid: externalEntraTid,
      connectSsoClientUserId: unmappedUserId,
      signedState: buildSignedLinkState(unmappedUserId),
    });
    expect(isOAuthMappingFailure(unmappedSignedAllowed.mapped)).toBe(false);
    expect(unmappedSignedAllowed.mapped).toMatchObject({
      id: unmappedUserId,
      tenant: tenantId,
      user_type: 'client',
      clientId: unmappedClient,
      contactId: unmappedContactId,
    });
    expect(unmappedSignedAllowed.signInResult).toBe(true);
    const unmappedSignedLinkRow = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: unmappedUserId, provider: 'microsoft' })
      .first();
    expect(unmappedSignedLinkRow?.provider_account_id).toBe(unmappedOid);

    // 10b-ii. Once linked in user_auth_accounts, omitting oid on the unmapped client MUST fail closed (cannot bypass oid check).
    const linkedMissingOidDenied = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(linkedMissingOidDenied.mapped)).toBe(true);
    expect(linkedMissingOidDenied.mapped.authFailure?.code).toBe('no_matching_user');
    expect(typeof linkedMissingOidDenied.signInResult).toBe('string');
    expect(String(linkedMissingOidDenied.signInResult)).toContain('/auth/client-portal/signin?');

    // 10c. Unmapped client + autoLinkClient: true:
    //      First verify non-conflict upsert failure fails closed (false), then verify normal upsert succeeds and links.
    const unmappedAutoEmail = 'autolink-user@unmapped-client.test';
    const unmappedAutoContactId = randomUUID();
    const unmappedAutoUserId = randomUUID();
    const unmappedAutoOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: unmappedAutoContactId,
      client_id: unmappedClient,
      full_name: 'Unmapped AutoLink Contact',
      email: unmappedAutoEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: unmappedAutoUserId,
      username: unmappedAutoEmail,
      email: unmappedAutoEmail,
      hashed_password: 'hashed-password',
      first_name: 'Unmapped',
      last_name: 'AutoLink',
      user_type: 'client',
      contact_id: unmappedAutoContactId,
      is_inactive: false,
    });

    await db('tenant_settings')
      .where({ tenant: tenantId })
      .update({
        settings: JSON.stringify({
          supportEmail: 'support@s9-msp.test',
          supportPhone: '+15550100',
          sso: {
            autoLinkClient: true,
            clientPortalEntraProvisioningMode: 'built_in',
            clientPortalDefaultRoleName: 'User',
            deactivateEntraManagedPortalUsersOnEntitlementRemoval: true,
          },
        }),
      });

    state.nextUpsertError = new Error('simulated non-conflict postgres write failure');
    const autoLinkWriteFailure = await runMicrosoftClientSignInEndToEnd({
      email: unmappedAutoEmail,
      tenantId,
      oid: unmappedAutoOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(autoLinkWriteFailure.mapped)).toBe(false);
    expect(autoLinkWriteFailure.signInResult).toBe(false);
    expect(
      await db('user_auth_accounts').where({
        tenant: tenantId,
        user_id: unmappedAutoUserId,
        provider: 'microsoft',
      })
    ).toHaveLength(0);

    const unmappedAutoAllowed = await runMicrosoftClientSignInEndToEnd({
      email: unmappedAutoEmail,
      tenantId,
      oid: unmappedAutoOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(unmappedAutoAllowed.mapped)).toBe(false);
    expect(unmappedAutoAllowed.signInResult).toBe(true);
    const unmappedAutoLinkRow = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: unmappedAutoUserId, provider: 'microsoft' })
      .first();
    expect(unmappedAutoLinkRow?.provider_account_id).toBe(unmappedAutoOid);
    expect(unmappedAutoLinkRow?.metadata).toMatchObject({ linkMode: 'auto-link' });

    // 11. Confirming a mapping with clientPortalEntitlementMembershipMode='direct' persists 'direct' in Postgres
    //     and preserves it when omitted on re-confirmation.
    const directClient = await seedClient(tenantId, 'Direct Mode Client');
    const directManagedTenantId = await seedManagedDirectory(tenantId, randomUUID(), 'Direct Mode Dir');
    const directConfirm1 = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId: fixture.adminUserId,
      mappings: [
        {
          managedTenantId: directManagedTenantId,
          clientId: directClient,
          mappingState: 'mapped',
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-direct-pg',
          clientPortalEntitlementMembershipMode: 'direct',
        },
      ],
    });
    const directMappingId = directConfirm1.mappings?.[0]?.mappingId;
    expect(directMappingId).toBeTruthy();

    const directRow1 = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: directMappingId })
      .first();
    expect(directRow1?.client_portal_entitlement_membership_mode).toBe('direct');

    await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId: fixture.adminUserId,
      mappings: [
        {
          mappingId: directMappingId,
          managedTenantId: directManagedTenantId,
          clientId: directClient,
          mappingState: 'mapped',
          expectedRevision: 1,
        },
      ],
    });
    const directRow2 = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: directMappingId })
      .first();
    expect(directRow2?.client_portal_entitlement_membership_mode).toBe('direct');
  }, 60_000);

  it('T014/legacy-placeholder: treats legacy provider_account_id === user_id as unlinked end-to-end in Postgres and upgrades on authorized link while blocking real conflicts', async () => {
    const fixture = await seedTenantFixture();
    const { tenantId } = fixture;
    const externalEntraTid = randomUUID();

    // Helper for internal Microsoft sign-in through the real azure-ad provider + callbacks.signIn.
    async function runMicrosoftInternalSignInEndToEnd(params: {
      email: string;
      userId: string;
      oid: string;
      tid: string;
      setLinkCookieForUserId?: string;
    }) {
      state.cookies.clear();
      const mspCookie = createSignedMspSsoResolutionCookie({
        provider: 'azure-ad',
        source: 'tenant',
        tenantId,
        userId: params.userId,
        secret: T014_NEXTAUTH_SECRET,
      });
      state.cookies.set(MSP_SSO_RESOLUTION_COOKIE, mspCookie.value);
      if (params.setLinkCookieForUserId) {
        setSignedLinkCookie(params.setLinkCookieForUserId);
      }

      const authOptions = await buildAuthOptions();
      const azureProvider = (authOptions.providers as any[]).find(
        (provider) => provider?.id === 'azure-ad'
      );
      if (!azureProvider || typeof azureProvider.profile !== 'function') {
        throw new Error('Expected azure-ad provider with profile() callback to be registered');
      }
      const mapped = await azureProvider.profile({
        email: params.email,
        oid: params.oid,
        tid: params.tid,
      });
      const signInCallback = authOptions.callbacks?.signIn;
      if (!signInCallback) {
        throw new Error('Expected signIn callback to be defined');
      }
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

    // 1. Seed internal user with a legacy uppercase placeholder row (`provider_account_id = user_id.toUpperCase()`).
    const internalEmail = 'legacy-internal@s9-msp.test';
    const internalUserId = randomUUID();
    const internalPlaceholder = internalUserId.toUpperCase();
    const internalRealOid = randomUUID();
    await db('users').insert({
      tenant: tenantId,
      user_id: internalUserId,
      username: internalEmail,
      email: internalEmail,
      hashed_password: 'hashed-password',
      first_name: 'Legacy',
      last_name: 'Internal',
      user_type: 'internal',
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: internalUserId,
      provider: 'microsoft',
      provider_account_id: internalPlaceholder,
      provider_email: internalEmail,
      metadata: JSON.stringify({ linkMode: 'login', legacyMarker: 'preserve-me' }),
    });

    await db('tenant_settings')
      .where({ tenant: tenantId })
      .update({
        settings: JSON.stringify({
          supportEmail: 'support@s9-msp.test',
          supportPhone: '+15550100',
          sso: {
            autoLink: false,
            autoLinkInternal: false,
            autoLinkClient: false,
          },
        }),
      });

    // 1a. autoLink OFF -> sign-in succeeds, placeholder row stays untouched, zero conflicts queued.
    const internalAutoOff = await runMicrosoftInternalSignInEndToEnd({
      email: internalEmail,
      userId: internalUserId,
      oid: internalRealOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(internalAutoOff.mapped)).toBe(false);
    expect(internalAutoOff.signInResult).toBe(true);
    const rowAfterAutoOff = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: internalUserId, provider: 'microsoft' })
      .first();
    expect(rowAfterAutoOff?.provider_account_id).toBe(internalPlaceholder);
    expect(
      await db('entra_contact_reconciliation_queue').where({
        tenant: tenantId,
        status: 'open',
      })
    ).toHaveLength(0);

    // 1b. autoLink ON -> sign-in succeeds and upgrades provider_account_id to the real oid while preserving metadata.
    await db('tenant_settings')
      .where({ tenant: tenantId })
      .update({
        settings: JSON.stringify({
          supportEmail: 'support@s9-msp.test',
          supportPhone: '+15550100',
          sso: {
            autoLink: true,
            autoLinkInternal: true,
            autoLinkClient: false,
          },
        }),
      });
    const internalAutoOn = await runMicrosoftInternalSignInEndToEnd({
      email: internalEmail,
      userId: internalUserId,
      oid: internalRealOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(internalAutoOn.mapped)).toBe(false);
    expect(internalAutoOn.signInResult).toBe(true);
    const rowAfterAutoOn = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: internalUserId, provider: 'microsoft' })
      .first();
    expect(rowAfterAutoOn?.provider_account_id).toBe(internalRealOid);
    expect(rowAfterAutoOn?.metadata).toMatchObject({
      legacyMarker: 'preserve-me',
      linkMode: 'auto-link',
    });

    // 1c. Once upgraded to a real oid, a DIFFERENT oid is refused and queues oauth_link_conflict.
    const internalConflictingOid = randomUUID();
    const internalDifferentOid = await runMicrosoftInternalSignInEndToEnd({
      email: internalEmail,
      userId: internalUserId,
      oid: internalConflictingOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(internalDifferentOid.mapped)).toBe(true);
    expect(internalDifferentOid.mapped.authFailure?.code).toBe('no_matching_user');
    const internalConflictRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        entra_object_id: internalConflictingOid.toLowerCase(),
        status: 'open',
      })
      .select('*');
    expect(internalConflictRows).toHaveLength(1);
    expect(internalConflictRows[0].payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'oauth_link_conflict',
      source: 'microsoft_sign_in',
    });

    // 2. Mapped-client portal user with legacy placeholder + autoLinkClient OFF:
    //    refused fail-closed on ordinary sign-in; upgraded to real oid via explicit signed link.
    const mappedClient = await seedClient(tenantId, 'Legacy Mapped Client');
    const mappedEntraTid = randomUUID();
    const mappedManagedTenantId = await seedManagedDirectory(
      tenantId,
      mappedEntraTid,
      'Legacy Mapped Entra Dir'
    );
    await db('entra_client_tenant_mappings').insert({
      tenant: tenantId,
      mapping_id: randomUUID(),
      managed_tenant_id: mappedManagedTenantId,
      client_id: mappedClient,
      mapping_state: 'mapped',
      is_active: true,
      client_portal_entra_provisioning_mode: 'built_in',
    });
    const mappedEmail = 'legacy-mapped@mapped-client.test';
    const mappedContactId = randomUUID();
    const mappedUserId = randomUUID();
    const mappedRealOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: mappedContactId,
      client_id: mappedClient,
      full_name: 'Legacy Mapped Contact',
      email: mappedEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: mappedUserId,
      username: mappedEmail,
      email: mappedEmail,
      hashed_password: 'hashed-password',
      first_name: 'Legacy',
      last_name: 'Mapped',
      user_type: 'client',
      contact_id: mappedContactId,
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: mappedUserId,
      provider: 'microsoft',
      provider_account_id: mappedUserId.toUpperCase(),
      provider_email: mappedEmail,
      metadata: JSON.stringify({ linkMode: 'login' }),
    });

    const mappedRefused = await runMicrosoftClientSignInEndToEnd({
      email: mappedEmail,
      tenantId,
      oid: mappedRealOid,
      tid: mappedEntraTid,
    });
    expect(isOAuthMappingFailure(mappedRefused.mapped)).toBe(false);
    expect(mappedRefused.signInResult).toBe(false);
    const mappedRowAfterRefusal = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: mappedUserId, provider: 'microsoft' })
      .first();
    expect(mappedRowAfterRefusal?.provider_account_id).toBe(mappedUserId.toUpperCase());

    const mappedExplicitRelink = await runMicrosoftClientSignInEndToEnd({
      email: mappedEmail,
      tenantId,
      oid: mappedRealOid,
      tid: mappedEntraTid,
      connectSsoClientUserId: mappedUserId,
      setLinkCookieForUserId: mappedUserId,
    });
    expect(isOAuthMappingFailure(mappedExplicitRelink.mapped)).toBe(false);
    expect(mappedExplicitRelink.signInResult).toBe(true);
    const mappedRowAfterRelink = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: mappedUserId, provider: 'microsoft' })
      .first();
    expect(mappedRowAfterRelink?.provider_account_id).toBe(mappedRealOid);

    // 3. Unmapped-client portal user with legacy placeholder + autoLinkClient OFF:
    //    continues read-only (no upsert, placeholder row untouched) both with oid and without oid.
    const unmappedClient = await seedClient(tenantId, 'Legacy Unmapped Client');
    const unmappedEmail = 'legacy-unmapped@standalone-client.test';
    const unmappedContactId = randomUUID();
    const unmappedUserId = randomUUID();
    const unmappedRealOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: unmappedContactId,
      client_id: unmappedClient,
      full_name: 'Legacy Unmapped Contact',
      email: unmappedEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: unmappedUserId,
      username: unmappedEmail,
      email: unmappedEmail,
      hashed_password: 'hashed-password',
      first_name: 'Legacy',
      last_name: 'Unmapped',
      user_type: 'client',
      contact_id: unmappedContactId,
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: unmappedUserId,
      provider: 'microsoft',
      provider_account_id: unmappedUserId.toUpperCase(),
      provider_email: unmappedEmail,
      metadata: JSON.stringify({ linkMode: 'login' }),
    });

    const unmappedWithOid = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      oid: unmappedRealOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(unmappedWithOid.mapped)).toBe(false);
    expect(unmappedWithOid.signInResult).toBe(true);
    const unmappedRowAfterOid = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: unmappedUserId, provider: 'microsoft' })
      .first();
    expect(unmappedRowAfterOid?.provider_account_id).toBe(unmappedUserId.toUpperCase());

    const unmappedMissingOid = await runMicrosoftClientSignInEndToEnd({
      email: unmappedEmail,
      tenantId,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(unmappedMissingOid.mapped)).toBe(false);
    expect(unmappedMissingOid.signInResult).toBe(true);
    const unmappedRowAfterMissingOid = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: unmappedUserId, provider: 'microsoft' })
      .first();
    expect(unmappedRowAfterMissingOid?.provider_account_id).toBe(unmappedUserId.toUpperCase());
  }, 60_000);

  it('T014/legacy-placeholder-repair: upgrades legacy placeholders via built-in provisioning and serializes concurrent placeholder/first-time upgrades in Postgres', async () => {
    const fixture = await seedTenantFixture();
    const { tenantId } = fixture;

    // 1. Built-in provisioning upgrades a legacy placeholder row in place while preserving reverse & genuine forward conflict guards.
    const provClientId = await seedClient(tenantId, 'Provisioning Placeholder Client');
    const provEntraTid = randomUUID();
    const provManagedTenantId = await seedManagedDirectory(
      tenantId,
      provEntraTid,
      'Provisioning Placeholder Dir'
    );
    const provMappingId = await seedMapping({
      tenantId,
      managedTenantId: provManagedTenantId,
      clientId: provClientId,
      partitionCriteria: { version: 1, emailDomains: ['prov-legacy.test'] },
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-prov-legacy',
      defaultRoleName: 'User',
    });

    const provContactId = randomUUID();
    const provUserId = randomUUID();
    const provEmail = 'placeholder-prov@prov-legacy.test';
    const provPlaceholder = `  ${provUserId.toUpperCase()}  `;
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: provContactId,
      client_id: provClientId,
      full_name: 'Placeholder Prov Contact',
      email: provEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: provUserId,
      username: provEmail,
      email: provEmail,
      hashed_password: 'hashed-password',
      first_name: 'Placeholder',
      last_name: 'Prov',
      user_type: 'client',
      contact_id: provContactId,
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: provUserId,
      provider: 'microsoft',
      provider_account_id: provPlaceholder,
      provider_email: provEmail,
      metadata: JSON.stringify({ legacyMarker: 'built-in-preserved' }),
    });

    // Seed another user owning a separate OID to verify reverse conflict stays blocked even when target holds a legacy placeholder.
    const otherUserId = randomUUID();
    const takenOid = randomUUID();
    await db('users').insert({
      tenant: tenantId,
      user_id: otherUserId,
      username: 'other-owner@prov-legacy.test',
      email: 'other-owner@prov-legacy.test',
      hashed_password: 'hashed-password',
      first_name: 'Other',
      last_name: 'Owner',
      user_type: 'client',
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: otherUserId,
      provider: 'microsoft',
      provider_account_id: takenOid,
      provider_email: 'other-owner@prov-legacy.test',
      metadata: JSON.stringify({ source: 'seed' }),
    });

    const provContext = {
      tenantId,
      clientId: provClientId,
      managedTenantId: provManagedTenantId,
      mappingId: provMappingId,
      contactNameId: provContactId,
      defaultRoleName: 'User',
    };

    const reverseConflictResult = await handleEligibleClientPortalProvisioning(provContext, {
      entraTenantId: provEntraTid,
      entraObjectId: takenOid,
      userPrincipalName: provEmail,
      email: provEmail,
      displayName: 'Placeholder Prov',
      givenName: 'Placeholder',
      surname: 'Prov',
      accountEnabled: true,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
      clientPortalEntitlement: {
        groupId: 'grp-prov-legacy',
        membershipMode: 'transitive',
        isMember: true,
      },
    });
    expect(reverseConflictResult).toEqual({
      outcome: 'skipped_conflict',
      reason: 'oauth_link_conflict',
    });
    const rowAfterReverseConflict = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: provUserId, provider: 'microsoft' })
      .first();
    expect(rowAfterReverseConflict?.provider_account_id).toBe(provPlaceholder);

    const realProvOid = randomUUID();
    const upgradeResult = await handleEligibleClientPortalProvisioning(provContext, {
      entraTenantId: provEntraTid,
      entraObjectId: realProvOid,
      userPrincipalName: provEmail,
      email: provEmail,
      displayName: 'Placeholder Prov',
      givenName: 'Placeholder',
      surname: 'Prov',
      accountEnabled: true,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
      clientPortalEntitlement: {
        groupId: 'grp-prov-legacy',
        membershipMode: 'transitive',
        isMember: true,
      },
    });
    expect(upgradeResult).toEqual({ outcome: 'provisioned' });
    const rowAfterUpgrade = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: provUserId, provider: 'microsoft' })
      .first();
    expect(rowAfterUpgrade?.provider_account_id).toBe(realProvOid);
    expect(rowAfterUpgrade?.metadata).toMatchObject({
      legacyMarker: 'built-in-preserved',
      source: 'entra_sync',
      clientId: provClientId,
      mappingId: provMappingId,
    });

    // Once upgraded to a real OID, a genuinely different OID must still be rejected as oauth_link_conflict.
    const genuineDifferentOid = randomUUID();
    const forwardConflictResult = await handleEligibleClientPortalProvisioning(provContext, {
      entraTenantId: provEntraTid,
      entraObjectId: genuineDifferentOid,
      userPrincipalName: provEmail,
      email: provEmail,
      displayName: 'Placeholder Prov',
      givenName: 'Placeholder',
      surname: 'Prov',
      accountEnabled: true,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
      clientPortalEntitlement: {
        groupId: 'grp-prov-legacy',
        membershipMode: 'transitive',
        isMember: true,
      },
    });
    expect(forwardConflictResult).toEqual({
      outcome: 'skipped_conflict',
      reason: 'oauth_link_conflict',
    });
    const rowAfterForwardConflict = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: provUserId, provider: 'microsoft' })
      .first();
    expect(rowAfterForwardConflict?.provider_account_id).toBe(realProvOid);

    // 2. Concurrent placeholder upgrades targeting two different real OIDs for the same user:
    //    exactly one succeeds, the other rejects with OAuthAccountLinkConflictError, and the winner is preserved.
    const raceUserId = randomUUID();
    const raceEmail = 'race-placeholder@s9-msp.test';
    await db('users').insert({
      tenant: tenantId,
      user_id: raceUserId,
      username: raceEmail,
      email: raceEmail,
      hashed_password: 'hashed-password',
      first_name: 'Race',
      last_name: 'Placeholder',
      user_type: 'client',
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: raceUserId,
      provider: 'microsoft',
      provider_account_id: raceUserId,
      provider_email: raceEmail,
      metadata: JSON.stringify({ legacyMarker: 'race-preserved' }),
    });

    const raceOidA = randomUUID();
    const raceOidB = randomUUID();
    const placeholderRaceResults = await Promise.allSettled([
      upsertOAuthAccountLink(
        {
          tenant: tenantId,
          userId: raceUserId,
          provider: 'microsoft',
          providerAccountId: raceOidA,
          providerEmail: raceEmail,
          metadata: { raceWinner: 'A' },
        },
        db
      ),
      upsertOAuthAccountLink(
        {
          tenant: tenantId,
          userId: raceUserId,
          provider: 'microsoft',
          providerAccountId: raceOidB,
          providerEmail: raceEmail,
          metadata: { raceWinner: 'B' },
        },
        db
      ),
    ]);

    const fulfilledPlaceholder = placeholderRaceResults.filter(
      (r): r is PromiseFulfilledResult<void> => r.status === 'fulfilled'
    );
    const rejectedPlaceholder = placeholderRaceResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(fulfilledPlaceholder).toHaveLength(1);
    expect(rejectedPlaceholder).toHaveLength(1);
    expect(rejectedPlaceholder[0].reason).toBeInstanceOf(OAuthAccountLinkConflictError);

    const winnerIsA = placeholderRaceResults[0].status === 'fulfilled';
    const expectedWinningOid = winnerIsA ? raceOidA : raceOidB;
    const expectedWinningTag = winnerIsA ? 'A' : 'B';

    const raceRowAfter = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: raceUserId, provider: 'microsoft' })
      .first();
    expect(raceRowAfter?.provider_account_id).toBe(expectedWinningOid);
    expect(raceRowAfter?.metadata).toMatchObject({
      legacyMarker: 'race-preserved',
      raceWinner: expectedWinningTag,
    });

    // 3. Concurrent first-time Microsoft links (no existing row) for the same user targeting two different OIDs:
    //    exactly one succeeds, the other rejects with OAuthAccountLinkConflictError, and the winner is preserved.
    const firstRaceUserId = randomUUID();
    const firstRaceEmail = 'race-first-time@s9-msp.test';
    await db('users').insert({
      tenant: tenantId,
      user_id: firstRaceUserId,
      username: firstRaceEmail,
      email: firstRaceEmail,
      hashed_password: 'hashed-password',
      first_name: 'Race',
      last_name: 'FirstTime',
      user_type: 'client',
      is_inactive: false,
    });

    const firstOidA = randomUUID();
    const firstOidB = randomUUID();
    const firstRaceResults = await Promise.allSettled([
      upsertOAuthAccountLink({
        tenant: tenantId,
        userId: firstRaceUserId,
        provider: 'microsoft',
        providerAccountId: firstOidA,
        providerEmail: firstRaceEmail,
        metadata: { firstWinner: 'A' },
      }),
      upsertOAuthAccountLink({
        tenant: tenantId,
        userId: firstRaceUserId,
        provider: 'microsoft',
        providerAccountId: firstOidB,
        providerEmail: firstRaceEmail,
        metadata: { firstWinner: 'B' },
      }),
    ]);

    const fulfilledFirst = firstRaceResults.filter(
      (r): r is PromiseFulfilledResult<void> => r.status === 'fulfilled'
    );
    const rejectedFirst = firstRaceResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(fulfilledFirst).toHaveLength(1);
    expect(rejectedFirst).toHaveLength(1);
    expect(rejectedFirst[0].reason).toBeInstanceOf(OAuthAccountLinkConflictError);

    const firstWinnerIsA = firstRaceResults[0].status === 'fulfilled';
    const firstRaceRowAfter = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: firstRaceUserId, provider: 'microsoft' })
      .first();
    expect(firstRaceRowAfter?.provider_account_id).toBe(firstWinnerIsA ? firstOidA : firstOidB);
    expect(firstRaceRowAfter?.metadata).toMatchObject({
      firstWinner: firstWinnerIsA ? 'A' : 'B',
    });

    // 4. Portal invitation completion (`completePortalSetup`) matches the same lock hierarchy
    //    and forward/reverse conflict guards on real PostgreSQL:
    //    (a) Existing user with genuine Microsoft OID refuses a pre-linked invitation with a different OID
    //        without mutating `users`, `user_auth_accounts`, or marking the invitation token used.
    const inviteClientId = randomUUID();
    await db('clients').insert({
      tenant: tenantId,
      client_id: inviteClientId,
      client_name: 'Portal Invite Guard Client',
    });
    const guardedContactId = randomUUID();
    const guardedEmail = 'invite-forward-guard@s9-msp.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: guardedContactId,
      client_id: inviteClientId,
      full_name: 'Guarded Invite User',
      email: guardedEmail,
      is_inactive: false,
    });
    const guardedUserId = randomUUID();
    const guardedExistingOid = randomUUID();
    const guardedConflictingOid = randomUUID();
    await db('users').insert({
      tenant: tenantId,
      user_id: guardedUserId,
      username: guardedEmail,
      email: guardedEmail,
      hashed_password: 'hashed-password',
      first_name: 'Guarded',
      last_name: 'User',
      user_type: 'client',
      contact_id: guardedContactId,
      is_inactive: true,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: guardedUserId,
      provider: 'microsoft',
      provider_account_id: guardedExistingOid,
      provider_email: guardedEmail,
      metadata: JSON.stringify({ source: 'seed-genuine' }),
    });
    const forwardConflictToken = `t014-forward-conflict-${randomUUID()}`;
    await db('portal_invitations').insert({
      tenant: tenantId,
      invitation_id: randomUUID(),
      contact_id: guardedContactId,
      token: forwardConflictToken,
      email: guardedEmail,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      metadata: JSON.stringify({
        entraPrelink: {
          provider: 'microsoft',
          providerAccountId: guardedConflictingOid,
        },
      }),
    });

    const forwardInviteResult = await completePortalSetup(forwardConflictToken);
    expect(forwardInviteResult).toEqual({
      success: false,
      error: 'This portal user is already linked to a different Microsoft account',
      errorCode: 'SETUP_FAILED',
    });
    const guardedLinkAfter = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: guardedUserId, provider: 'microsoft' })
      .first();
    expect(guardedLinkAfter?.provider_account_id).toBe(guardedExistingOid);
    const guardedUserAfter = await db('users')
      .where({ tenant: tenantId, user_id: guardedUserId })
      .first();
    expect(guardedUserAfter?.is_inactive).toBe(true);
    const forwardInviteAfter = await db('portal_invitations')
      .where({ tenant: tenantId, token: forwardConflictToken })
      .first();
    expect(forwardInviteAfter?.used_at).toBeNull();

    //    (b) Existing user with legacy user_id placeholder (uppercase) upgrades cleanly via pre-linked invitation,
    //        preserving existing metadata on conflict merge and marking the token used.
    const legacyContactId = randomUUID();
    const legacyEmail = 'invite-legacy-placeholder@s9-msp.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: legacyContactId,
      client_id: inviteClientId,
      full_name: 'Legacy Invite User',
      email: legacyEmail,
      is_inactive: false,
    });
    const legacyUserId = randomUUID();
    const legacyUpgradedOid = randomUUID();
    await db('users').insert({
      tenant: tenantId,
      user_id: legacyUserId,
      username: legacyEmail,
      email: legacyEmail,
      hashed_password: 'hashed-password',
      first_name: 'Legacy',
      last_name: 'Invite',
      user_type: 'client',
      contact_id: legacyContactId,
      is_inactive: true,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: legacyUserId,
      provider: 'microsoft',
      provider_account_id: legacyUserId.toUpperCase(),
      provider_email: legacyEmail,
      metadata: JSON.stringify({ legacyNote: 'invite-preserved' }),
    });
    const legacyUpgradeToken = `t014-legacy-upgrade-${randomUUID()}`;
    await db('portal_invitations').insert({
      tenant: tenantId,
      invitation_id: randomUUID(),
      contact_id: legacyContactId,
      token: legacyUpgradeToken,
      email: legacyEmail,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      metadata: JSON.stringify({
        entraPrelink: {
          provider: 'microsoft',
          providerAccountId: `  ${legacyUpgradedOid}  `,
        },
      }),
    });

    const legacyInviteResult = await completePortalSetup(legacyUpgradeToken);
    expect(legacyInviteResult).toMatchObject({
      success: true,
      userId: legacyUserId,
    });
    const legacyLinkAfter = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: legacyUserId, provider: 'microsoft' })
      .first();
    expect(legacyLinkAfter?.provider_account_id).toBe(legacyUpgradedOid);
    expect(legacyLinkAfter?.metadata).toMatchObject({ legacyNote: 'invite-preserved' });
    const legacyUserAfter = await db('users')
      .where({ tenant: tenantId, user_id: legacyUserId })
      .first();
    expect(legacyUserAfter?.is_inactive).toBe(false);
    const legacyInviteAfter = await db('portal_invitations')
      .where({ tenant: tenantId, token: legacyUpgradeToken })
      .first();
    expect(legacyInviteAfter?.used_at).not.toBeNull();

    //    (c) New-user pre-linked invitation with mixed-case OID already owned by another user
    //        rejects and rolls back the newly inserted user row cleanly.
    const revContactId = randomUUID();
    const revEmail = 'invite-new-user-reverse@s9-msp.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: revContactId,
      client_id: inviteClientId,
      full_name: 'Reverse New User',
      email: revEmail,
      is_inactive: false,
    });
    const revNewToken = `t014-new-reverse-${randomUUID()}`;
    await db('portal_invitations').insert({
      tenant: tenantId,
      invitation_id: randomUUID(),
      contact_id: revContactId,
      token: revNewToken,
      email: revEmail,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      metadata: JSON.stringify({
        entraPrelink: {
          provider: 'microsoft',
          providerAccountId: guardedExistingOid.toUpperCase(),
        },
      }),
    });

    const revNewInviteResult = await completePortalSetup(revNewToken);
    expect(revNewInviteResult).toEqual({
      success: false,
      error: 'This Microsoft account is already linked to another portal user',
      errorCode: 'SETUP_FAILED',
    });
    const revNewUsersAfter = await db('users')
      .where({ tenant: tenantId, contact_id: revContactId })
      .select('user_id');
    expect(revNewUsersAfter).toHaveLength(0);
    const revNewInviteAfter = await db('portal_invitations')
      .where({ tenant: tenantId, token: revNewToken })
      .first();
    expect(revNewInviteAfter?.used_at).toBeNull();

    //    (d) Concurrent `completePortalSetup` vs `upsertOAuthAccountLink` on an existing user
    //        holding a legacy placeholder serialize cleanly under the shared
    //        `oauth_account_link_user -> oauth_account_link` hierarchy without deadlocking:
    //        exactly one succeeds and the loser rejects with conflict while preserving the winner.
    const crossRaceContactId = randomUUID();
    const crossRaceEmail = 'invite-vs-upsert-race@s9-msp.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: crossRaceContactId,
      client_id: inviteClientId,
      full_name: 'Cross Writer Race User',
      email: crossRaceEmail,
      is_inactive: false,
    });
    const crossRaceUserId = randomUUID();
    const crossInviteOid = randomUUID();
    const crossUpsertOid = randomUUID();
    await db('users').insert({
      tenant: tenantId,
      user_id: crossRaceUserId,
      username: crossRaceEmail,
      email: crossRaceEmail,
      hashed_password: 'hashed-password',
      first_name: 'Cross',
      last_name: 'Race',
      user_type: 'client',
      contact_id: crossRaceContactId,
      is_inactive: true,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: crossRaceUserId,
      provider: 'microsoft',
      provider_account_id: crossRaceUserId,
      provider_email: crossRaceEmail,
      metadata: JSON.stringify({ legacyNote: 'cross-race-preserved' }),
    });
    const crossRaceToken = `t014-cross-race-${randomUUID()}`;
    await db('portal_invitations').insert({
      tenant: tenantId,
      invitation_id: randomUUID(),
      contact_id: crossRaceContactId,
      token: crossRaceToken,
      email: crossRaceEmail,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      metadata: JSON.stringify({
        entraPrelink: {
          provider: 'microsoft',
          providerAccountId: crossInviteOid,
        },
      }),
    });

    const [inviteRaceOutcome, upsertRaceOutcome] = await Promise.allSettled([
      completePortalSetup(crossRaceToken),
      upsertOAuthAccountLink({
        tenant: tenantId,
        userId: crossRaceUserId,
        provider: 'microsoft',
        providerAccountId: crossUpsertOid,
        providerEmail: crossRaceEmail,
        metadata: { winner: 'upsert' },
      }),
    ]);

    expect(inviteRaceOutcome.status).toBe('fulfilled');
    const inviteRaceRes =
      inviteRaceOutcome.status === 'fulfilled' ? inviteRaceOutcome.value : null;
    const inviteWon = inviteRaceRes?.success === true;
    const upsertWon = upsertRaceOutcome.status === 'fulfilled';
    expect(inviteWon !== upsertWon).toBe(true);
    if (inviteWon) {
      expect(upsertRaceOutcome.status).toBe('rejected');
      if (upsertRaceOutcome.status === 'rejected') {
        expect(upsertRaceOutcome.reason).toBeInstanceOf(OAuthAccountLinkConflictError);
      }
    } else {
      expect(inviteRaceRes).toEqual({
        success: false,
        error: 'This portal user is already linked to a different Microsoft account',
        errorCode: 'SETUP_FAILED',
      });
    }
    const crossRaceLinkAfter = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: crossRaceUserId, provider: 'microsoft' })
      .first();
    expect(crossRaceLinkAfter?.provider_account_id).toBe(
      inviteWon ? crossInviteOid : crossUpsertOid
    );
    expect(crossRaceLinkAfter?.metadata).toMatchObject({ legacyNote: 'cross-race-preserved' });
  }, 60_000);

  it('T014/bulk-sso-placeholder-and-race: bulk SSO email placeholders do not lock out sign-in, upgrade on auto-link/re-link, preserve Option B, and bulk SSO cannot overwrite a genuine Entra OID on conflict', async () => {
    const fixture = await seedTenantFixture();
    const { tenantId } = fixture;
    const externalEntraTid = randomUUID();

    async function runMicrosoftInternalSignInEndToEnd(params: {
      email: string;
      userId: string;
      oid: string;
      tid: string;
      setLinkCookieForUserId?: string;
    }) {
      state.cookies.clear();
      const mspCookie = createSignedMspSsoResolutionCookie({
        provider: 'azure-ad',
        source: 'tenant',
        tenantId,
        userId: params.userId,
        secret: T014_NEXTAUTH_SECRET,
      });
      state.cookies.set(MSP_SSO_RESOLUTION_COOKIE, mspCookie.value);
      if (params.setLinkCookieForUserId) {
        setSignedLinkCookie(params.setLinkCookieForUserId);
      }

      const authOptions = await buildAuthOptions();
      const azureProvider = (authOptions.providers as any[]).find(
        (provider) => provider?.id === 'azure-ad'
      );
      if (!azureProvider || typeof azureProvider.profile !== 'function') {
        throw new Error('Expected azure-ad provider with profile() callback to be registered');
      }
      const mapped = await azureProvider.profile({
        email: params.email,
        oid: params.oid,
        tid: params.tid,
      });
      const signInCallback = authOptions.callbacks?.signIn;
      if (!signInCallback) {
        throw new Error('Expected signIn callback to be defined');
      }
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

    // Ensure autoLink is OFF initially.
    await db('tenant_settings')
      .where({ tenant: tenantId })
      .update({
        settings: JSON.stringify({
          supportEmail: 'support@s9-msp.test',
          supportPhone: '+15550100',
          sso: {
            autoLink: false,
            autoLinkInternal: false,
            autoLinkClient: false,
          },
        }),
      });

    // 1. Seed two internal users: one unlinked (for bulk SSO) and one already linked with a genuine GUID OID.
    const bulkUserId = randomUUID();
    const bulkEmail = 'alice-bulk@s9-msp.test';
    const existingOidUserId = randomUUID();
    const existingOidEmail = 'bob-linked@s9-msp.test';
    const existingGenuineOid = randomUUID();

    await db('users').insert([
      {
        tenant: tenantId,
        user_id: bulkUserId,
        username: bulkEmail,
        email: bulkEmail,
        hashed_password: 'hashed-password',
        first_name: 'Alice',
        last_name: 'Bulk',
        user_type: 'internal',
        is_inactive: false,
      },
      {
        tenant: tenantId,
        user_id: existingOidUserId,
        username: existingOidEmail,
        email: existingOidEmail,
        hashed_password: 'hashed-password',
        first_name: 'Bob',
        last_name: 'Linked',
        user_type: 'internal',
        is_inactive: false,
      },
    ]);
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: existingOidUserId,
      provider: 'microsoft',
      provider_account_id: existingGenuineOid,
      provider_email: existingOidEmail,
      metadata: JSON.stringify({ source: 'genuine-signin' }),
    });

    // Run real bulk SSO assignment across both users: Alice gets email placeholder, Bob keeps genuine OID.
    const bulkRes = await executeBulkSsoAssignment(
      {
        providers: ['microsoft'],
        userIds: [bulkUserId, existingOidUserId],
        userType: 'internal',
        mode: 'link',
      },
      { tenant: tenantId, actorUserId: fixture.adminUserId, adminDb: db }
    );
    expect(bulkRes.summary.providers[0]).toMatchObject({
      provider: 'microsoft',
      candidates: 2,
      linked: 1,
      alreadyLinked: 1,
    });

    const aliceRowAfterBulk = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: bulkUserId, provider: 'microsoft' })
      .first();
    expect(aliceRowAfterBulk?.provider_account_id).toBe(bulkEmail);
    const bobRowAfterBulk = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: existingOidUserId, provider: 'microsoft' })
      .first();
    expect(bobRowAfterBulk?.provider_account_id).toBe(existingGenuineOid);

    // 2. Simulate a race where Bob's genuine OID row is inserted between bulk SSO's existingLinks read and insert:
    //    wrap `adminDb` so the initial `user_auth_accounts` read returns [] while the real Postgres insert hits
    //    `ON CONFLICT (tenant, user_id, provider) DO NOTHING` and preserves Bob's genuine GUID OID.
    let interceptedRead = false;
    const racingAdminDb: any = new Proxy(db, {
      apply(target, thisArg, argArray) {
        const [tableName] = argArray;
        if (tableName === 'user_auth_accounts' && !interceptedRead) {
          const orig = Reflect.apply(target, thisArg, argArray);
          const origSelect = orig.select.bind(orig);
          orig.select = (...selectArgs: unknown[]) => {
            interceptedRead = true;
            const query = origSelect(...selectArgs);
            // Force the read to return empty so bulk SSO attempts to insert Bob's email placeholder into real Postgres.
            return query.whereRaw('1 = 0');
          };
          return orig;
        }
        return Reflect.apply(target, thisArg, argArray);
      },
    });
    await executeBulkSsoAssignment(
      {
        providers: ['microsoft'],
        userIds: [existingOidUserId],
        userType: 'internal',
        mode: 'link',
      },
      { tenant: tenantId, actorUserId: fixture.adminUserId, adminDb: racingAdminDb }
    );
    expect(interceptedRead).toBe(true);
    const bobRowAfterRace = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: existingOidUserId, provider: 'microsoft' })
      .first();
    expect(bobRowAfterRace?.provider_account_id).toBe(existingGenuineOid);
    expect(bobRowAfterRace?.metadata).toMatchObject({ source: 'genuine-signin' });

    // 3. Alice (internal, bulk-SSO email placeholder, auto-link OFF) signs in with Microsoft GUID oid -> succeeds, row untouched.
    const aliceRealOid = randomUUID();
    const aliceAutoOff = await runMicrosoftInternalSignInEndToEnd({
      email: bulkEmail,
      userId: bulkUserId,
      oid: aliceRealOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(aliceAutoOff.mapped)).toBe(false);
    expect(aliceAutoOff.signInResult).toBe(true);
    const aliceRowAfterAutoOff = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: bulkUserId, provider: 'microsoft' })
      .first();
    expect(aliceRowAfterAutoOff?.provider_account_id).toBe(bulkEmail);

    // 4. Mismatched stored email placeholder: Alice's row holds an older email alias;
    //    - presenting the stale alias email fails normal user lookup;
    //    - presenting Alice's real email with Bob's genuine OID fails reverse conflict;
    //    - presenting Alice's real email with auto-link ON upgrades in place to Alice's GUID oid.
    await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: bulkUserId, provider: 'microsoft' })
      .update({ provider_account_id: 'alice-old-alias@s9-msp.test' });

    const staleAliasSignIn = await runMicrosoftInternalSignInEndToEnd({
      email: 'alice-old-alias@s9-msp.test',
      userId: bulkUserId,
      oid: aliceRealOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(staleAliasSignIn.mapped)).toBe(true);
    expect(staleAliasSignIn.mapped.authFailure?.code).toBe('no_matching_user');

    const reverseConflictOnPlaceholder = await runMicrosoftInternalSignInEndToEnd({
      email: bulkEmail,
      userId: bulkUserId,
      oid: existingGenuineOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(reverseConflictOnPlaceholder.mapped)).toBe(true);
    expect(reverseConflictOnPlaceholder.mapped.authFailure?.code).toBe('no_matching_user');

    await db('tenant_settings')
      .where({ tenant: tenantId })
      .update({
        settings: JSON.stringify({
          supportEmail: 'support@s9-msp.test',
          supportPhone: '+15550100',
          sso: {
            autoLink: true,
            autoLinkInternal: true,
            autoLinkClient: false,
          },
        }),
      });
    const aliceAutoOn = await runMicrosoftInternalSignInEndToEnd({
      email: bulkEmail,
      userId: bulkUserId,
      oid: aliceRealOid,
      tid: externalEntraTid,
    });
    expect(isOAuthMappingFailure(aliceAutoOn.mapped)).toBe(false);
    expect(aliceAutoOn.signInResult).toBe(true);
    const aliceRowAfterAutoOn = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: bulkUserId, provider: 'microsoft' })
      .first();
    expect(aliceRowAfterAutoOn?.provider_account_id).toBe(aliceRealOid);

    // 5. Mapped-client portal user with email placeholder (autoLinkClient OFF, no canonical link, no explicit link):
    //    refused fail-closed (Option B preserved), and upgraded cleanly via explicit signed re-link.
    const mappedClientId = await seedClient(tenantId, 'Bulk Email Mapped Client');
    const mappedEntraTid = randomUUID();
    const mappedManagedTenantId = await seedManagedDirectory(
      tenantId,
      mappedEntraTid,
      'Bulk Email Mapped Dir'
    );
    await db('entra_client_tenant_mappings').insert({
      tenant: tenantId,
      mapping_id: randomUUID(),
      managed_tenant_id: mappedManagedTenantId,
      client_id: mappedClientId,
      mapping_state: 'mapped',
      is_active: true,
      client_portal_entra_provisioning_mode: 'built_in',
    });
    const clientContactId = randomUUID();
    const clientUserId = randomUUID();
    const clientEmail = 'portal-email-ph@mapped-bulk.test';
    const clientRealOid = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: clientContactId,
      client_id: mappedClientId,
      full_name: 'Portal Email Placeholder',
      email: clientEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: clientUserId,
      username: clientEmail,
      email: clientEmail,
      hashed_password: 'hashed-password',
      first_name: 'Portal',
      last_name: 'Placeholder',
      user_type: 'client',
      contact_id: clientContactId,
      is_inactive: false,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: clientUserId,
      provider: 'microsoft',
      provider_account_id: clientEmail,
      provider_email: clientEmail,
      metadata: JSON.stringify({ source: 'bulk-assignment' }),
    });

    const mappedClientRefused = await runMicrosoftClientSignInEndToEnd({
      email: clientEmail,
      tenantId,
      oid: clientRealOid,
      tid: mappedEntraTid,
    });
    expect(isOAuthMappingFailure(mappedClientRefused.mapped)).toBe(false);
    expect(mappedClientRefused.signInResult).toBe(false);
    const clientRowAfterRefusal = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: clientUserId, provider: 'microsoft' })
      .first();
    expect(clientRowAfterRefusal?.provider_account_id).toBe(clientEmail);

    const mappedClientExplicitRelink = await runMicrosoftClientSignInEndToEnd({
      email: clientEmail,
      tenantId,
      oid: clientRealOid,
      tid: mappedEntraTid,
      connectSsoClientUserId: clientUserId,
      setLinkCookieForUserId: clientUserId,
    });
    expect(isOAuthMappingFailure(mappedClientExplicitRelink.mapped)).toBe(false);
    expect(mappedClientExplicitRelink.signInResult).toBe(true);
    const clientRowAfterRelink = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: clientUserId, provider: 'microsoft' })
      .first();
    expect(clientRowAfterRelink?.provider_account_id).toBe(clientRealOid);
    expect(clientRowAfterRelink?.metadata).toMatchObject({
      source: 'bulk-assignment',
      linkMode: 'link',
    });
  }, 60_000);

  it('T014 (Defect 2): catches whitespace-padded mixed-case genuine Microsoft OIDs across all reverse checks and normalizes persisted OIDs on PostgreSQL', async () => {
    const fixture = await seedTenantFixture();
    const { tenantId, internalTechRoleId } = fixture;
    const entraTenantId = randomUUID();
    const managedTenantId = await seedManagedDirectory(
      tenantId,
      entraTenantId,
      'Whitespace OID Corp'
    );
    const clientA = await seedClient(tenantId, 'Whitespace OID Client');
    const mappingA = await seedMapping({
      tenantId,
      managedTenantId,
      clientId: clientA,
      partitionCriteria: { version: 1, emailDomains: ['padded-oid.test'] },
      provisioningMode: 'built_in',
      entitlementGroupId: 'grp-padded-oid',
      defaultRoleName: 'User',
    });

    // 1. Seed an existing user holding a whitespace-padded, mixed-case genuine Microsoft GUID OID.
    const existingOwnerId = randomUUID();
    const existingOwnerEmail = 'owner-padded@padded-oid.test';
    const existingOid = randomUUID();
    const paddedUpperOid = `  ${existingOid.toUpperCase()}  `;

    await db('users').insert({
      tenant: tenantId,
      user_id: existingOwnerId,
      username: existingOwnerEmail,
      email: existingOwnerEmail,
      hashed_password: 'hashed-password',
      first_name: 'Owner',
      last_name: 'Padded',
      user_type: 'internal',
      is_inactive: false,
    });
    await db('user_roles').insert({
      tenant: tenantId,
      user_id: existingOwnerId,
      role_id: internalTechRoleId,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: existingOwnerId,
      provider: 'microsoft',
      provider_account_id: paddedUpperOid,
      provider_email: existingOwnerEmail,
      metadata: JSON.stringify({ source: 'legacy-padded-row' }),
    });

    // Seed a second user (client portal user) and an unlinked contact for conflict checks.
    const otherContactId = randomUUID();
    const otherUserId = randomUUID();
    const otherEmail = 'second-user@padded-oid.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: otherContactId,
      client_id: clientA,
      full_name: 'Second User',
      email: otherEmail,
      is_inactive: false,
    });
    await db('users').insert({
      tenant: tenantId,
      user_id: otherUserId,
      username: otherEmail,
      email: otherEmail,
      hashed_password: 'hashed-password',
      first_name: 'Second',
      last_name: 'User',
      user_type: 'client',
      contact_id: otherContactId,
      is_inactive: false,
    });

    const provisionTargetContactId = randomUUID();
    const provisionTargetEmail = 'provision-target@padded-oid.test';
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: provisionTargetContactId,
      client_id: clientA,
      full_name: 'Provision Target',
      email: provisionTargetEmail,
      is_inactive: false,
    });

    // 2a. upsertOAuthAccountLink rejects assigning the same OID to another user.
    await expect(
      upsertOAuthAccountLink(
        {
          tenant: tenantId,
          userId: otherUserId,
          provider: 'microsoft',
          providerAccountId: existingOid,
          providerEmail: otherEmail,
        },
        db
      )
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);

    // 2b. findOAuthAccountLink resolves the existing owner despite stored whitespace + uppercase.
    const resolvedOwner = await findOAuthAccountLink('microsoft', existingOid, tenantId);
    expect(resolvedOwner?.user_id).toBe(existingOwnerId);

    // 2c. Microsoft sign-in validation (`ssoProviders.ts`) rejects and routes an `oauth_link_conflict` to the queue.
    const signInConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: otherEmail,
      profile: { oid: existingOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(signInConflict)).toBe(true);
    expect(signInConflict.authFailure?.code).toBe('no_matching_user');

    const conflictQueueRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        client_id: clientA,
        entra_object_id: existingOid.toLowerCase(),
        status: 'open',
      })
      .select('*');
    expect(conflictQueueRows).toHaveLength(1);
    expect(conflictQueueRows[0].payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'oauth_link_conflict',
      source: 'microsoft_sign_in',
    });

    // 2d. Built-in portal provisioning detects the conflict and returns `skipped_conflict` / `oauth_link_conflict`.
    const provisioningConflict = await handleEligibleClientPortalProvisioning(
      {
        tenantId,
        clientId: clientA,
        managedTenantId,
        mappingId: mappingA,
        contactNameId: provisionTargetContactId,
        defaultRoleName: 'User',
      },
      {
        ...buildSnapshotUser(entraTenantId, existingOid, provisionTargetEmail),
        clientPortalEntitlement: {
          groupId: 'grp-padded-oid',
          membershipMode: 'transitive',
          isMember: true,
        },
      }
    );
    expect(provisioningConflict).toEqual({
      outcome: 'skipped_conflict',
      reason: 'oauth_link_conflict',
    });

    // 2e. Seed a second legacy owner holding a tab+newline-padded mixed-case genuine Microsoft OID
    //     (`\t<OID>\n`). PostgreSQL's bare `trim(text)` only strips ASCII spaces (U+0020), so this
    //     proves on real PostgreSQL that all 5 reverse/lookup SQL predicates strip non-space whitespace.
    const tabNewlineOwnerId = randomUUID();
    const tabNewlineOwnerEmail = 'owner-tab-newline@padded-oid.test';
    const tabNewlineOid = randomUUID();
    const tabNewlinePaddedUpperOid = `\t${tabNewlineOid.toUpperCase()}\n`;

    await db('users').insert({
      tenant: tenantId,
      user_id: tabNewlineOwnerId,
      username: tabNewlineOwnerEmail,
      email: tabNewlineOwnerEmail,
      hashed_password: 'hashed-password',
      first_name: 'Owner',
      last_name: 'TabNewline',
      user_type: 'internal',
      is_inactive: false,
    });
    await db('user_roles').insert({
      tenant: tenantId,
      user_id: tabNewlineOwnerId,
      role_id: internalTechRoleId,
    });
    await db('user_auth_accounts').insert({
      tenant: tenantId,
      user_id: tabNewlineOwnerId,
      provider: 'microsoft',
      provider_account_id: tabNewlinePaddedUpperOid,
      provider_email: tabNewlineOwnerEmail,
      metadata: JSON.stringify({ source: 'legacy-tab-newline-row' }),
    });

    // 2e-i. upsertOAuthAccountLink rejects assigning the tab/newline-padded OID to another user.
    await expect(
      upsertOAuthAccountLink(
        {
          tenant: tenantId,
          userId: otherUserId,
          provider: 'microsoft',
          providerAccountId: tabNewlineOid,
          providerEmail: otherEmail,
        },
        db
      )
    ).rejects.toBeInstanceOf(OAuthAccountLinkConflictError);

    // 2e-ii. findOAuthAccountLink resolves the existing owner despite stored tab+newline + uppercase.
    const resolvedTabNewlineOwner = await findOAuthAccountLink('microsoft', tabNewlineOid, tenantId);
    expect(resolvedTabNewlineOwner?.user_id).toBe(tabNewlineOwnerId);

    // 2e-iii. Microsoft sign-in validation (`ssoProviders.ts`) rejects and queues `oauth_link_conflict`.
    const tabNewlineSignInConflict = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: otherEmail,
      profile: { oid: tabNewlineOid, tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(tabNewlineSignInConflict)).toBe(true);
    expect(tabNewlineSignInConflict.authFailure?.code).toBe('no_matching_user');

    const tabNewlineConflictQueueRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        client_id: clientA,
        entra_object_id: tabNewlineOid.toLowerCase(),
        status: 'open',
      })
      .select('*');
    expect(tabNewlineConflictQueueRows).toHaveLength(1);
    expect(tabNewlineConflictQueueRows[0].payload).toMatchObject({
      reason: ENTRA_PORTAL_CONFLICT_REASON,
      conflictType: 'oauth_link_conflict',
      source: 'microsoft_sign_in',
    });

    // 2e-iv. Built-in portal provisioning detects the tab/newline-padded OID conflict.
    const tabNewlineProvisioningConflict = await handleEligibleClientPortalProvisioning(
      {
        tenantId,
        clientId: clientA,
        managedTenantId,
        mappingId: mappingA,
        contactNameId: provisionTargetContactId,
        defaultRoleName: 'User',
      },
      {
        ...buildSnapshotUser(entraTenantId, tabNewlineOid, provisionTargetEmail),
        clientPortalEntitlement: {
          groupId: 'grp-padded-oid',
          membershipMode: 'transitive',
          isMember: true,
        },
      }
    );
    expect(tabNewlineProvisioningConflict).toEqual({
      outcome: 'skipped_conflict',
      reason: 'oauth_link_conflict',
    });

    // 2e-v. Portal invitation completion (`portalInvitationActions.ts`) rejects linking the
    //       tab/newline-padded OID to another portal user and leaves no user or used token behind.
    const tabNewlineInviteToken = `t014-tab-newline-conflict-${randomUUID()}`;
    await db('portal_invitations').insert({
      tenant: tenantId,
      invitation_id: randomUUID(),
      contact_id: provisionTargetContactId,
      token: tabNewlineInviteToken,
      email: provisionTargetEmail,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      metadata: JSON.stringify({
        entraPrelink: {
          provider: 'microsoft',
          providerAccountId: `\t${tabNewlineOid.toUpperCase()}\n`,
        },
      }),
    });
    const tabNewlineInviteResult = await completePortalSetup(tabNewlineInviteToken);
    expect(tabNewlineInviteResult).toEqual({
      success: false,
      error: 'This Microsoft account is already linked to another portal user',
      errorCode: 'SETUP_FAILED',
    });
    const tabNewlineInviteUsersAfter = await db('users')
      .where({ tenant: tenantId, contact_id: provisionTargetContactId })
      .select('user_id');
    expect(tabNewlineInviteUsersAfter).toHaveLength(0);
    const tabNewlineInviteAfter = await db('portal_invitations')
      .where({ tenant: tenantId, token: tabNewlineInviteToken })
      .first();
    expect(tabNewlineInviteAfter?.used_at).toBeNull();

    // 3. Writing whitespace-padded (space and tab/newline), mixed-case genuine Microsoft OIDs
    //    via `upsertOAuthAccountLink` stores the trimmed+lowercased value in PostgreSQL
    //    (both on initial insert and on conflict merge).
    const freshOid = randomUUID();
    const paddedFreshOid = `  ${freshOid.toUpperCase()}  `;
    await upsertOAuthAccountLink(
      {
        tenant: tenantId,
        userId: otherUserId,
        provider: 'microsoft',
        providerAccountId: paddedFreshOid,
        providerEmail: otherEmail,
        metadata: { linkMode: 'auto-link' },
      },
      db
    );
    const insertedRow = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: otherUserId, provider: 'microsoft' })
      .first();
    expect(insertedRow?.provider_account_id).toBe(freshOid.toLowerCase());

    await upsertOAuthAccountLink(
      {
        tenant: tenantId,
        userId: otherUserId,
        provider: 'microsoft',
        providerAccountId: `\t${freshOid.toUpperCase()}\n`,
        providerEmail: otherEmail,
        metadata: { linkMode: 'login' },
      },
      db
    );
    const mergedRow = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: otherUserId, provider: 'microsoft' })
      .first();
    expect(mergedRow?.provider_account_id).toBe(freshOid.toLowerCase());
    expect(mergedRow?.metadata).toMatchObject({ linkMode: 'login' });

    // Also prove tab/newline normalization on initial insert (not only merge).
    const freshTabNewlineUserId = randomUUID();
    const freshTabNewlineEmail = 'fresh-tab-newline@padded-oid.test';
    const freshTabNewlineOid = randomUUID();
    await db('users').insert({
      tenant: tenantId,
      user_id: freshTabNewlineUserId,
      username: freshTabNewlineEmail,
      email: freshTabNewlineEmail,
      hashed_password: 'hashed-password',
      first_name: 'Fresh',
      last_name: 'TabNewline',
      user_type: 'internal',
      is_inactive: false,
    });
    await upsertOAuthAccountLink(
      {
        tenant: tenantId,
        userId: freshTabNewlineUserId,
        provider: 'microsoft',
        providerAccountId: `\t${freshTabNewlineOid.toUpperCase()}\n`,
        providerEmail: freshTabNewlineEmail,
        metadata: { linkMode: 'link' },
      },
      db
    );
    const insertedTabNewlineRow = await db('user_auth_accounts')
      .where({ tenant: tenantId, user_id: freshTabNewlineUserId, provider: 'microsoft' })
      .first();
    expect(insertedTabNewlineRow?.provider_account_id).toBe(freshTabNewlineOid.toLowerCase());
    expect(insertedTabNewlineRow?.metadata).toMatchObject({ linkMode: 'link' });
  }, 60_000);
});
