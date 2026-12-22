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
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({
  conn: null as unknown as Knex,
  activeTenantId: '' as string,
  activeActor: null as any,
  publishedWorkflowEvents: [] as Array<{ eventType: string; payload: Record<string, unknown> }>,
  sentInvitationEmails: [] as Array<Record<string, unknown>>,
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
    createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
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
  upsertOAuthAccountLink,
} from '@ee/lib/auth/oauthAccountLinks';
import {
  isOAuthMappingFailure,
  mapOAuthProfileToExtendedUser,
} from '@ee/lib/auth/ssoProviders';
import {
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
  }, HOOK_TIMEOUT);

  afterAll(async () => {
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
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_QUEUE_REASON', httpStatus: 409 });

    await expect(
      resolveEntraQueueToNewContact({
        tenantId,
        queueItemId: portalConflictItemId,
        actor: state.activeActor,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_QUEUE_REASON', httpStatus: 409 });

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

    // 9. S9/SECURITY (Issue 1): unbound client-portal user (no user_auth_accounts, no entra_contact_links, no metadata)
    // with autoLinkClient disabled is rejected on Microsoft sign-in, and missing `oid` is rejected.
    const unboundEmail = 'unbound-client@conflict.test';
    const unboundContactId = randomUUID();
    const unboundUserId = randomUUID();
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

    const unboundMicrosoftSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: unboundEmail,
      profile: { oid: randomUUID(), tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(unboundMicrosoftSignIn)).toBe(true);
    expect(unboundMicrosoftSignIn.authFailure).toEqual({
      code: 'no_matching_user',
      providerEmail: unboundEmail,
      userType: 'client',
    });

    const missingOidSignIn = await mapOAuthProfileToExtendedUser({
      provider: 'microsoft',
      email: unboundEmail,
      profile: { tid: entraTenantId },
      tenantHint: tenantId,
      userTypeHint: 'client',
    });
    expect(isOAuthMappingFailure(missingOidSignIn)).toBe(true);
    expect(missingOidSignIn.authFailure?.code).toBe('no_matching_user');
  }, 60_000);
});
