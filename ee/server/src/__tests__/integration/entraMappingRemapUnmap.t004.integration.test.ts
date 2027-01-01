/**
 * Isolated PostgreSQL integration tests for Slice S14 (T004, F008):
 *   Mapping-identity live-link impact inspection, explicit link reconciliation
 *   gate, unmap and remap of a single sibling mapping with live links, no
 *   widening of remaining sibling rules, no implicit departures, obsolete queue
 *   action rejection, and tenant isolation.
 *
 * Runs against a throwaway PostgreSQL database with full CE + EE migrations.
 * Never touches or resets the shared development database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';
import { registerAfterCommit, withTransaction } from '@alga-psa/db';
import * as workflowEventPublishers from '@alga-psa/event-bus/publishers';

const legacyRouteState = vi.hoisted(() => ({
  authGate: null as { tenantId: string; userId: string; user: Record<string, unknown> } | null,
  knex: null as Knex | null,
}));

vi.mock('@ee/app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: vi.fn(async () => {
    if (!legacyRouteState.authGate) {
      throw new Error('legacyRouteState.authGate not configured');
    }
    return legacyRouteState.authGate;
  }),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: vi.fn(async () => {
    if (!legacyRouteState.knex) {
      throw new Error('legacyRouteState.knex not configured');
    }
    return { knex: legacyRouteState.knex, tenant: legacyRouteState.authGate?.tenantId ?? null };
  }),
  runWithTenant: vi.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn()),
}));

import {
  confirmEntraMappingsWithDb,
  type ValidateEntraDirectoryGroupsInput,
} from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import {
  inspectEntraMappingAffectedLinksWithDb,
  remapEntraMappingWithDb,
  unmapEntraMappingWithDb,
} from '@ee/lib/integrations/entra/mapping/mappingLifecycleCommands';
import {
  EntraMappingReconciliationRequiredError,
  EntraMappingRevisionConflictError,
  EntraMappingTransferAmbiguousError,
  EntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import {
  clearExcludedContactRetainedDiscrepanciesBatchWithDb,
  dismissEntraQueueItemWithDb,
  queueAmbiguousEntraMatchWithDb,
  queueEntraOwnershipConflictWithDb,
  queueExcludedContactRetainedDiscrepancyWithDb,
  resolveEntraQueueToExistingContactWithDb,
  resolveEntraQueueToNewContactWithDb,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import { upsertEntraContactLinkActive } from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import {
  applyEntraContactDepartureWithDb,
  applyEntraContactExclusionWithDb,
  clearResolvedExcludedDiscrepanciesForPlanWithDb,
} from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import { executeEntraContactTransferWithDb } from '@ee/lib/integrations/entra/sync/contactTransferCommand';
import {
  ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL,
  buildEntraIdentityAdvisoryLockKey,
} from '@ee/lib/integrations/entra/sync/identityLock';
import { planManagedDirectorySyncWithDb } from '@ee/lib/integrations/entra/sync/syncPlanner';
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
    userPrincipalName: email,
    email,
    displayName: overrides.displayName ?? `User ${entraObjectId}`,
    givenName: 'Test',
    surname: 'User',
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

async function getBackendPid(conn: Knex | Knex.Transaction): Promise<number> {
  const result = await conn.raw<{ rows: Array<{ pid: number }> }>(
    'SELECT pg_backend_pid() AS pid'
  );
  const pid = Number(result.rows?.[0]?.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Failed to resolve PostgreSQL backend PID (got ${String(pid)})`);
  }
  return pid;
}

async function waitForBlockedContender(
  observerDb: Knex,
  holderPid: number,
  timeoutMs = 5000
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observerDb.raw<{
      rows: Array<{ pid: number }>;
    }>(
      `
        SELECT a.pid
        FROM pg_stat_activity a
        WHERE a.datname = current_database()
          AND a.pid <> ?
          AND a.wait_event_type = 'Lock'
          AND ? = ANY(pg_blocking_pids(a.pid))
      `,
      [holderPid, holderPid]
    );
    const blockedPids = (result.rows ?? [])
      .map((row) => Number(row.pid))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    if (blockedPids.length > 0) {
      return blockedPids;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const activitySnapshot = await observerDb.raw<{
    rows: Array<{
      pid: number;
      state: string | null;
      wait_event_type: string | null;
      wait_event: string | null;
      blocking_pids: number[] | null;
      query: string | null;
    }>;
  }>(
    `
      SELECT
        a.pid,
        a.state,
        a.wait_event_type,
        a.wait_event,
        pg_blocking_pids(a.pid) AS blocking_pids,
        LEFT(a.query, 160) AS query
      FROM pg_stat_activity a
      WHERE a.datname = current_database()
    `
  );
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for a contender session to block on holder PID ${holderPid}. ` +
      `Active sessions: ${JSON.stringify(activitySnapshot.rows ?? [])}`
  );
}

describe('Entra mapping-identity remap & unmap with link reconciliation (S14 — T004, F008)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  async function seedTenant(label: string, clientNames: string[]) {
    const tenantId = randomUUID();
    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S14 Tenant ${label}`,
      email: `s14-${label}-${tenantId}@example.test`,
    });

    const [user] = await db('users')
      .insert({
        tenant: tenantId,
        username: `s14-user-${label}-${randomUUID().slice(0, 8)}`,
        email: `s14-user-${label}-${tenantId}@example.test`,
        hashed_password: 'hashed_password_here',
        is_inactive: false,
        user_type: 'internal',
      })
      .returning('user_id');

    const clientIds: string[] = [];
    for (const name of clientNames) {
      const [client] = await db('clients')
        .insert({
          tenant: tenantId,
          client_name: name,
        })
        .returning('client_id');
      clientIds.push(String(client.client_id));
    }

    return { tenantId, userId: String(user.user_id), clientIds };
  }

  async function seedManagedTenant(
    tenantId: string,
    opts: { displayName: string; primaryDomain: string; entraTenantId?: string }
  ) {
    const managedTenantId = randomUUID();
    const entraTenantId = opts.entraTenantId ?? `entra-${randomUUID()}`;
    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: opts.displayName,
      primary_domain: opts.primaryDomain,
      source_user_count: 20,
    });
    return { managedTenantId, entraTenantId };
  }

  async function seedSyncSettingsAndRuns(
    tenantId: string,
    managedTenantId: string,
    clientId: string,
    opts?: { deactivateExcludedContactsDefault?: boolean }
  ) {
    await db('entra_sync_settings')
      .insert({
        tenant: tenantId,
        settings_id: randomUUID(),
        sync_enabled: true,
        sync_interval_minutes: 60,
        field_sync_config: JSON.stringify({ displayName: true }),
        user_filter_config: JSON.stringify({
          deactivateExcludedContacts: opts?.deactivateExcludedContactsDefault ?? true,
        }),
      })
      .onConflict('tenant')
      .merge({
        user_filter_config: JSON.stringify({
          deactivateExcludedContacts: opts?.deactivateExcludedContactsDefault ?? true,
        }),
      });

    const runId = randomUUID();
    const runTenantId = randomUUID();
    await db('entra_sync_runs').insert({
      tenant: tenantId,
      run_id: runId,
      workflow_id: `wf-${runId}`,
      run_type: 'scheduled',
      status: 'completed',
      total_tenants: 1,
      processed_tenants: 1,
      succeeded_tenants: 1,
      failed_tenants: 0,
    });
    await db('entra_sync_run_tenants').insert({
      tenant: tenantId,
      run_tenant_id: runTenantId,
      run_id: runId,
      managed_tenant_id: managedTenantId,
      client_id: clientId,
      status: 'completed',
      created_count: 1,
      linked_count: 1,
    });
    return { runId, runTenantId };
  }

  async function seedLinkedContact(params: {
    tenantId: string;
    clientId: string;
    entraTenantId: string;
    entraObjectId: string;
    fullName: string;
    email: string;
    isInactive?: boolean;
    entraSyncStatusReason?: string | null;
    linkIsActive?: boolean;
    role?: string;
  }) {
    const contactNameId = randomUUID();
    const linkId = randomUUID();
    await db('contacts').insert({
      tenant: params.tenantId,
      contact_name_id: contactNameId,
      client_id: params.clientId,
      full_name: params.fullName,
      email: params.email,
      role: params.role ?? null,
      is_inactive: params.isInactive ?? false,
      entra_object_id: params.entraObjectId,
      entra_user_principal_name: params.email,
      entra_account_enabled: true,
      entra_sync_source: 'entra_sync',
      entra_sync_status: params.isInactive ? 'inactive' : 'active',
      entra_sync_status_reason: params.entraSyncStatusReason ?? null,
    });

    const isActive = params.linkIsActive ?? true;
    await db('entra_contact_links').insert({
      tenant: params.tenantId,
      link_id: linkId,
      contact_name_id: contactNameId,
      client_id: params.clientId,
      entra_tenant_id: params.entraTenantId,
      entra_object_id: params.entraObjectId,
      link_status: isActive ? 'active' : 'inactive',
      is_active: isActive,
    });

    return { contactNameId, linkId };
  }

  async function snapshotDirectoryState(tenantId: string, managedTenantId: string) {
    const [mappings, links, contacts, clients, transitions, runs, runTenants, settings] =
      await Promise.all([
        db('entra_client_tenant_mappings')
          .where({ tenant: tenantId, managed_tenant_id: managedTenantId })
          .orderBy('mapping_id')
          .select(
            'mapping_id',
            'client_id',
            'mapping_state',
            'partition_criteria',
            'deactivate_excluded_contacts',
            'revision',
            'is_active',
            'client_portal_entra_provisioning_mode',
            'client_portal_entitlement_group_id',
            'client_portal_entitlement_membership_mode',
            'client_portal_default_role_name',
            'client_portal_workflow_target',
            'client_portal_workflow_config'
          ),
        db('entra_contact_links')
          .where({ tenant: tenantId })
          .orderBy('link_id')
          .select('link_id', 'contact_name_id', 'client_id', 'entra_object_id', 'is_active', 'link_status'),
        db('contacts')
          .where({ tenant: tenantId })
          .orderBy('contact_name_id')
          .select('contact_name_id', 'client_id', 'email', 'is_inactive', 'entra_sync_status_reason'),
        db('clients')
          .where({ tenant: tenantId })
          .orderBy('client_id')
          .select('client_id', 'entra_tenant_id', 'entra_primary_domain'),
        db('entra_contact_link_transitions')
          .where({ tenant: tenantId })
          .orderBy('transition_id')
          .select('transition_id', 'transition_kind', 'reason'),
        db('entra_sync_runs')
          .where({ tenant: tenantId })
          .orderBy('run_id')
          .select('run_id', 'status', 'processed_tenants'),
        db('entra_sync_run_tenants')
          .where({ tenant: tenantId })
          .orderBy('run_tenant_id')
          .select('run_tenant_id', 'managed_tenant_id', 'client_id', 'status'),
        db('entra_sync_settings')
          .where({ tenant: tenantId })
          .orderBy('settings_id')
          .select('settings_id', 'sync_enabled', 'sync_interval_minutes', 'user_filter_config'),
      ]);
    return { mappings, links, contacts, clients, transitions, runs, runTenants, settings };
  }

  beforeAll(async () => {
    admin = connectTo('postgres', 2);
    dbName = `entra_s14_t004_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await admin.raw(`CREATE DATABASE "${dbName}"`);
    db = connectTo(dbName, 8);
    await db.raw('select 1');

    const ceMigrationsDir = path.resolve(repoRoot, 'server', 'migrations');
    const eeMigrationsDir = path.resolve(repoRoot, 'ee', 'server', 'migrations');
    await db.migrate.latest({
      migrationSource: new OverlayMigrationSource([ceMigrationsDir, eeMigrationsDir]) as never,
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    await admin
      ?.raw(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`)
      .catch(() => undefined);
    await admin?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('1. Inspects live affected links strictly for the selected mapping row (zero sibling/inactive/cross-tenant leakage, zero writes)', async () => {
    const tenant1 = await seedTenant('inspect-t1', ['Alpha Co', 'Beta Co']);
    const [clientA, clientB] = tenant1.clientIds;
    const dir1 = await seedManagedTenant(tenant1.tenantId, {
      displayName: 'Shared Dir 1',
      primaryDomain: 'shared1.example.test',
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenant1.tenantId,
      userId: tenant1.userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir1.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['alpha.example.test'] },
          deactivateExcludedContacts: false,
        },
        {
          managedTenantId: dir1.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['beta.example.test'] },
          deactivateExcludedContacts: true,
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;

    // Seed 2 active links + 1 inactive link in Client A, 1 active link in sibling Client B
    const activeA1 = await seedLinkedContact({
      tenantId: tenant1.tenantId,
      clientId: clientA,
      entraTenantId: dir1.entraTenantId,
      entraObjectId: 'obj-a-1',
      fullName: 'Alice Alpha',
      email: 'alice@alpha.example.test',
    });
    const activeA2 = await seedLinkedContact({
      tenantId: tenant1.tenantId,
      clientId: clientA,
      entraTenantId: dir1.entraTenantId,
      entraObjectId: 'obj-a-2',
      fullName: 'Aaron Alpha',
      email: 'aaron@alpha.example.test',
    });
    await seedLinkedContact({
      tenantId: tenant1.tenantId,
      clientId: clientA,
      entraTenantId: dir1.entraTenantId,
      entraObjectId: 'obj-a-inactive',
      fullName: 'Inactive Alpha',
      email: 'inactive@alpha.example.test',
      isInactive: true,
      linkIsActive: false,
    });
    await seedLinkedContact({
      tenantId: tenant1.tenantId,
      clientId: clientB,
      entraTenantId: dir1.entraTenantId,
      entraObjectId: 'obj-b-1',
      fullName: 'Bob Beta',
      email: 'bob@beta.example.test',
    });

    // Seed another PSA tenant using the EXACT same entraTenantId + objectId to prove isolation
    const tenant2 = await seedTenant('inspect-t2', ['Other Tenant Client']);
    await seedManagedTenant(tenant2.tenantId, {
      displayName: 'Other Tenant Dir',
      primaryDomain: 'shared1.example.test',
      entraTenantId: dir1.entraTenantId,
    });
    await seedLinkedContact({
      tenantId: tenant2.tenantId,
      clientId: tenant2.clientIds[0],
      entraTenantId: dir1.entraTenantId,
      entraObjectId: 'obj-t2-1',
      fullName: 'Foreign Tenant User',
      email: 'foreign@alpha.example.test',
    });

    const before = await snapshotDirectoryState(tenant1.tenantId, dir1.managedTenantId);

    const impact = await inspectEntraMappingAffectedLinksWithDb(db, {
      tenant: tenant1.tenantId,
      mappingId: mappingA.mappingId,
      managedTenantId: dir1.managedTenantId,
    });

    expect(impact).toMatchObject({
      mappingId: mappingA.mappingId,
      managedTenantId: dir1.managedTenantId,
      entraTenantId: dir1.entraTenantId,
      clientId: clientA,
      revision: mappingA.revision,
      deactivateExcludedContacts: false,
      siblingCount: 1,
      affectedLinkCount: 2,
    });
    expect(impact.affectedLinks).toEqual([
      {
        linkId: activeA1.linkId,
        contactNameId: activeA1.contactNameId,
        clientId: clientA,
        entraTenantId: dir1.entraTenantId,
        entraObjectId: 'obj-a-1',
        fullName: 'Alice Alpha',
        email: 'alice@alpha.example.test',
        linkStatus: 'active',
      },
      {
        linkId: activeA2.linkId,
        contactNameId: activeA2.contactNameId,
        clientId: clientA,
        entraTenantId: dir1.entraTenantId,
        entraObjectId: 'obj-a-2',
        fullName: 'Aaron Alpha',
        email: 'aaron@alpha.example.test',
        linkStatus: 'active',
      },
    ]);

    // Strictly read-only
    expect(await snapshotDirectoryState(tenant1.tenantId, dir1.managedTenantId)).toEqual(before);
  });

  it('2. Refuses unmap and remap without explicit linkReconciliation when live links exist (DB unchanged), and allows omission when 0 links exist', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('gate', [
      'Client A',
      'Client B',
      'Client C',
    ]);
    const [clientA, clientB, clientC] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Gate Dir',
      primaryDomain: 'gate.example.test',
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['a.gate.test'] },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.gate.test'] },
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    const liveA = await seedLinkedContact({
      tenantId,
      clientId: clientA,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-gate-a',
      fullName: 'Live A',
      email: 'live@a.gate.test',
    });

    const before = await snapshotDirectoryState(tenantId, dir.managedTenantId);

    // Unmap without linkReconciliation -> 409 ORPHANED_LINKS_RECONCILIATION_REQUIRED
    let unmapError: unknown;
    try {
      await unmapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        expectedRevision: mappingA.revision,
        allowSharedDirectoryWrites: true,
      });
    } catch (error) {
      unmapError = error;
    }
    expect(unmapError).toBeInstanceOf(EntraMappingReconciliationRequiredError);
    expect(unmapError).toMatchObject({
      status: 409,
      code: 'ORPHANED_LINKS_RECONCILIATION_REQUIRED',
      affectedLinkCount: 1,
      affectedLinks: [expect.objectContaining({ linkId: liveA.linkId, contactNameId: liveA.contactNameId })],
    });
    expect(await snapshotDirectoryState(tenantId, dir.managedTenantId)).toEqual(before);

    // Remap without linkReconciliation -> 409 ORPHANED_LINKS_RECONCILIATION_REQUIRED
    let remapError: unknown;
    try {
      await remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        expectedRevision: mappingA.revision,
        allowSharedDirectoryWrites: true,
      });
    } catch (error) {
      remapError = error;
    }
    expect(remapError).toBeInstanceOf(EntraMappingReconciliationRequiredError);
    expect(remapError).toMatchObject({
      status: 409,
      code: 'ORPHANED_LINKS_RECONCILIATION_REQUIRED',
      affectedLinkCount: 1,
    });
    expect(await snapshotDirectoryState(tenantId, dir.managedTenantId)).toEqual(before);

    // Mapping B has 0 active links -> unmap succeeds without linkReconciliation
    const unmapZero = await unmapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingB.mappingId,
      expectedRevision: mappingB.revision,
      allowSharedDirectoryWrites: true,
    });
    expect(unmapZero).toMatchObject({
      mappingId: mappingB.mappingId,
      status: 'unmapped',
      remainingActiveMappingCount: 1,
      unassignedMappingId: null,
      reconciledLinks: { affectedLinkCount: 0, deactivatedLinks: 0 },
    });
  });

  it('3. Unmaps one sibling with live links (deactivate & retain modes), preserves siblings/jobs/manual-inactivity, never widens remaining rules, and never produces a departure', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('unmap', [
      'Alpha Co',
      'Beta Co',
      'Gamma Co',
    ]);
    const [clientA, clientB, clientC] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Unmap Shared Dir',
      primaryDomain: 'unmap.example.test',
    });

    await seedSyncSettingsAndRuns(tenantId, dir.managedTenantId, clientB, {
      deactivateExcludedContactsDefault: true,
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['alpha.unmap.test'] },
          deactivateExcludedContacts: true,
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['beta.unmap.test'], departments: ['Finance'] },
          deactivateExcludedContacts: false,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-beta-portal',
          clientPortalDefaultRoleName: 'Client User',
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientC,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['gamma.unmap.test'] },
          deactivateExcludedContacts: false,
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;
    const mappingC = confirmed.mappings!.find((m) => m.clientId === clientC)!;

    // Seed active contact + manually inactive contact in A, active contact in C, active contact in B
    const activeA = await seedLinkedContact({
      tenantId,
      clientId: clientA,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-a-active',
      fullName: 'Alice Active',
      email: 'alice@alpha.unmap.test',
    });
    const manualInactiveA = await seedLinkedContact({
      tenantId,
      clientId: clientA,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-a-manual',
      fullName: 'Manny Manual',
      email: 'manny@alpha.unmap.test',
      isInactive: true,
      entraSyncStatusReason: null,
      linkIsActive: true,
    });
    // Open excluded_contact_retained discrepancy for activeA should be cleared on deactivate
    await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId,
      clientId: clientA,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-a-active',
      contactNameId: activeA.contactNameId,
      linkId: activeA.linkId,
      mappingId: mappingA.mappingId,
      mappingRevision: mappingA.revision,
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });

    const activeB = await seedLinkedContact({
      tenantId,
      clientId: clientB,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-b-active',
      fullName: 'Bob Beta',
      email: 'bob@beta.unmap.test',
    });
    const activeC = await seedLinkedContact({
      tenantId,
      clientId: clientC,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-c-active',
      fullName: 'Carla Gamma',
      email: 'carla@gamma.unmap.test',
    });

    const beforeBMapping = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: mappingB.mappingId })
      .first();
    const beforeRuns = await db('entra_sync_runs').where({ tenant: tenantId }).select('*');
    const beforeRunTenants = await db('entra_sync_run_tenants').where({ tenant: tenantId }).select('*');
    const beforeSettings = await db('entra_sync_settings').where({ tenant: tenantId }).select('*');

    // (a) Unmap A with deactivate_links_and_contacts
    const unmapAResult = await unmapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingA.mappingId,
      expectedRevision: mappingA.revision,
      linkReconciliation: 'deactivate_links_and_contacts',
      allowSharedDirectoryWrites: true,
    });

    expect(unmapAResult).toMatchObject({
      mappingId: mappingA.mappingId,
      status: 'unmapped',
      remainingActiveMappingCount: 2,
      unassignedMappingId: null,
      linkReconciliation: 'deactivate_links_and_contacts',
      reconciledLinks: {
        affectedLinkCount: 2,
        deactivatedLinks: 2,
        deactivatedContacts: 1,
        retainedContacts: 0,
        preservedManualInactivityCount: 1,
      },
    });
    expect(unmapAResult.reconciledLinks.transitionIds).toHaveLength(2);

    // Active A contact deactivated with excluded_by_filter (NEVER disabled_upstream / deleted_upstream)
    const activeAContact = await db('contacts')
      .where({ tenant: tenantId, contact_name_id: activeA.contactNameId })
      .first();
    expect(activeAContact.is_inactive).toBe(true);
    expect(activeAContact.entra_sync_status_reason).toBe('excluded_by_filter');

    // Manually inactive A contact kept its manual inactivity (entra_sync_status_reason stays NULL)
    const manualAContact = await db('contacts')
      .where({ tenant: tenantId, contact_name_id: manualInactiveA.contactNameId })
      .first();
    expect(manualAContact.is_inactive).toBe(true);
    expect(manualAContact.entra_sync_status_reason).toBeNull();

    // Both links in A deactivated
    const aLinks = await db('entra_contact_links')
      .where({ tenant: tenantId, client_id: clientA })
      .select('is_active', 'link_status');
    expect(aLinks.every((l) => l.is_active === false && l.link_status === 'inactive')).toBe(true);

    // Open retained discrepancy for activeA was cleared
    const openDiscrepancies = await db('entra_contact_reconciliation_queue')
      .where({ tenant: tenantId, client_id: clientA, status: 'open' })
      .select('*');
    expect(openDiscrepancies).toHaveLength(0);

    // Client A entra metadata cleared; Client B metadata untouched
    expect(
      await db('clients').where({ tenant: tenantId, client_id: clientA }).first('entra_tenant_id')
    ).toEqual({ entra_tenant_id: null });
    expect(
      await db('clients').where({ tenant: tenantId, client_id: clientB }).first('entra_tenant_id')
    ).toEqual({ entra_tenant_id: dir.entraTenantId });

    // (b) Unmap C with retain_contacts_release_links -> leaves ONLY sibling B active
    const unmapCResult = await unmapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingC.mappingId,
      expectedRevision: mappingC.revision,
      linkReconciliation: 'retain_contacts_release_links',
      allowSharedDirectoryWrites: true,
    });
    expect(unmapCResult).toMatchObject({
      mappingId: mappingC.mappingId,
      status: 'unmapped',
      remainingActiveMappingCount: 1,
      unassignedMappingId: null,
      linkReconciliation: 'retain_contacts_release_links',
      reconciledLinks: {
        affectedLinkCount: 1,
        deactivatedLinks: 1,
        deactivatedContacts: 0,
        retainedContacts: 1,
        preservedManualInactivityCount: 0,
      },
    });

    // Carla in Client C stays active & untouched; her link is released/inactive
    const carlaContact = await db('contacts')
      .where({ tenant: tenantId, contact_name_id: activeC.contactNameId })
      .first();
    expect(carlaContact.is_inactive).toBe(false);
    expect(carlaContact.entra_sync_status_reason).toBeNull();
    const carlaLink = await db('entra_contact_links')
      .where({ tenant: tenantId, link_id: activeC.linkId })
      .first();
    expect(carlaLink.is_active).toBe(false);
    expect(carlaLink.link_status).toBe('inactive');

    // Transitions table has ONLY 'exclusion' rows and ZERO 'departure' rows
    const allTransitions = await db('entra_contact_link_transitions')
      .where({ tenant: tenantId })
      .select('transition_kind', 'reason', 'source_deactivated');
    expect(allTransitions).toHaveLength(3);
    expect(allTransitions.every((t) => t.transition_kind === 'exclusion')).toBe(true);
    expect(allTransitions.every((t) => t.reason === 'mapping_unmapped')).toBe(true);
    expect(allTransitions.filter((t) => t.transition_kind === 'departure')).toHaveLength(0);

    // No active 'unmapped' row exists while sibling B remains active
    const activeMappingsAfterUnmapAC = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId, is_active: true })
      .select('*');
    expect(activeMappingsAfterUnmapAC).toHaveLength(1);
    expect(activeMappingsAfterUnmapAC[0].mapping_id).toBe(mappingB.mappingId);

    // Sibling B's row (including explicit partition_criteria, revision, portal settings), link, contact, and sync tables are byte-for-byte unchanged
    expect(activeMappingsAfterUnmapAC[0]).toEqual(beforeBMapping);
    expect(
      await db('entra_contact_links').where({ tenant: tenantId, link_id: activeB.linkId }).first('is_active')
    ).toEqual({ is_active: true });
    expect(
      await db('contacts').where({ tenant: tenantId, contact_name_id: activeB.contactNameId }).first('is_inactive')
    ).toEqual({ is_inactive: false });
    expect(await db('entra_sync_runs').where({ tenant: tenantId }).select('*')).toEqual(beforeRuns);
    expect(await db('entra_sync_run_tenants').where({ tenant: tenantId }).select('*')).toEqual(beforeRunTenants);
    expect(await db('entra_sync_settings').where({ tenant: tenantId }).select('*')).toEqual(beforeSettings);

    // NO WIDENING & NO IMPLICIT DEPARTURE: plan a subsequent directory sync with only sibling B remaining.
    // Alice (former Alpha user) must NOT match B (B's partition_criteria was NOT widened) and must NOT be a departure.
    const snapshot = buildSnapshot(dir.managedTenantId, dir.entraTenantId, [
      buildSnapshotUser(dir.entraTenantId, 'obj-a-active', 'alice@alpha.unmap.test', {
        department: 'Sales',
      }),
      buildSnapshotUser(dir.entraTenantId, 'obj-b-active', 'bob@beta.unmap.test', {
        department: 'Finance',
      }),
    ]);
    const planned = await planManagedDirectorySyncWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      snapshot,
    });
    expect(planned).not.toBeNull();
    const aliceTransition = planned!.plan.transitions.find(
      (t) => t.identity.entraObjectId === 'obj-a-active'
    );
    const bobTransition = planned!.plan.transitions.find(
      (t) => t.identity.entraObjectId === 'obj-b-active'
    );
    expect(aliceTransition).toMatchObject({
      kind: 'unassigned',
      targetClientId: null,
      unassignedReason: 'no_matching_rule',
    });
    expect(bobTransition).toMatchObject({
      kind: 'same_owner',
      targetClientId: clientB,
    });
    expect(planned!.plan.transitions.filter((t) => t.kind === 'departure')).toHaveLength(0);

    // (c) Unmapping the LAST active mapped row (B) inserts one active mapping_state = 'unmapped' row
    const unmapLast = await unmapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingB.mappingId,
      expectedRevision: mappingB.revision,
      linkReconciliation: 'retain_contacts_release_links',
    });
    expect(unmapLast.remainingActiveMappingCount).toBe(0);
    expect(unmapLast.unassignedMappingId).toBeTruthy();

    const activeRowsAfterLastUnmap = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId, is_active: true })
      .select('mapping_id', 'client_id', 'mapping_state');
    expect(activeRowsAfterLastUnmap).toEqual([
      {
        mapping_id: unmapLast.unassignedMappingId,
        client_id: null,
        mapping_state: 'unmapped',
      },
    ]);
  });

  it('4. Remaps one sibling with transfer_to_target (both explicit false and true on retired source), ambiguous B-local handling, exclusion modes, and atomic validation rejections', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('remap', [
      'Client A',
      'Client B',
      'Client C',
      'Client D',
      'Client E',
    ]);
    const [clientA, clientB, clientC, clientD, clientE] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Remap Shared Dir',
      primaryDomain: 'remap.example.test',
    });

    // Tenant default deactivateExcludedContacts is TRUE — used to prove retired A's explicit FALSE is honored!
    await seedSyncSettingsAndRuns(tenantId, dir.managedTenantId, clientB, {
      deactivateExcludedContactsDefault: true,
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, groupIds: ['grp-a'] },
          deactivateExcludedContacts: false,
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-portal-a',
          clientPortalDefaultRoleName: 'Portal Member',
          clientPortalWorkflowTarget: 'wf-target-a',
          clientPortalWorkflowConfig: { step: 'welcome' },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, groupIds: ['grp-b'] },
          deactivateExcludedContacts: true,
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    const linkA1 = await seedLinkedContact({
      tenantId,
      clientId: clientA,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-remap-a1',
      fullName: 'Alice Remap',
      email: 'alice@remap.example.test',
      role: 'VP',
    });
    const linkB1 = await seedLinkedContact({
      tenantId,
      clientId: clientB,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-remap-b1',
      fullName: 'Bob Untouched',
      email: 'bob@remap.example.test',
    });

    const beforeBMapping = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: mappingB.mappingId })
      .first();

    // --- Validation rejections (all atomic, zero DB changes) ---
    const beforeRejections = await snapshotDirectoryState(tenantId, dir.managedTenantId);

    // Explicit closed capability gate on shared directory (rollback posture)
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        expectedRevision: mappingA.revision,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: false,
      })
    ).rejects.toMatchObject({ code: 'SHARED_DIRECTORY_WRITES_DISABLED', status: 400 });

    // Same client
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientA,
        expectedRevision: mappingA.revision,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toMatchObject({ code: 'SAME_CLIENT', status: 400 });

    // Duplicate active sibling
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientB,
        expectedRevision: mappingA.revision,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toMatchObject({ code: 'DUPLICATE_CLIENT', status: 400 });

    // Foreign / non-existent targetClientId
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: randomUUID(),
        expectedRevision: mappingA.revision,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toMatchObject({ code: 'CLIENT_NOT_FOUND', status: 400 });

    // Missing expectedRevision on shared directory
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toMatchObject({ code: 'MISSING_EXPECTED_REVISION', status: 400 });

    // Stale expectedRevision -> 409 STALE_REVISION
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        expectedRevision: mappingA.revision + 99,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toBeInstanceOf(EntraMappingRevisionConflictError);

    // Missing positive selector on shared directory (department-only narrowing is insufficient)
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        expectedRevision: mappingA.revision,
        partitionCriteria: { version: 1, departments: ['Engineering'] },
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toMatchObject({ code: 'MISSING_POSITIVE_SELECTOR', status: 400 });

    // External directory group validation runs OUTSIDE the transaction and rejects invalid group
    const groupValidatorCalls: ValidateEntraDirectoryGroupsInput[] = [];
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        expectedRevision: mappingA.revision,
        partitionCriteria: { version: 1, groupIds: ['grp-foreign'] },
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
        validateDirectoryGroups: async (input) => {
          groupValidatorCalls.push(input);
          throw new EntraMappingValidationError('Foreign group rejected.', 'INVALID_PARTITION_GROUP');
        },
      })
    ).rejects.toMatchObject({ code: 'INVALID_PARTITION_GROUP', status: 400 });
    expect(groupValidatorCalls).toEqual([
      {
        tenant: tenantId,
        managedTenantId: dir.managedTenantId,
        entraTenantId: dir.entraTenantId,
        partitionGroupIds: ['grp-foreign'],
        entitlementGroupIds: ['grp-portal-a'],
      },
    ]);

    expect(await snapshotDirectoryState(tenantId, dir.managedTenantId)).toEqual(beforeRejections);

    // --- (a) Remap A -> C with transfer_to_target honoring retired A's explicit deactivate_excluded_contacts: false ---
    // Even though tenant default is TRUE and we pass override deactivateExcludedContacts: true for new mapping C,
    // retired source mapping A had explicit FALSE, so A's source contact MUST stay active!
    const remapAC = await remapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingA.mappingId,
      targetClientId: clientC,
      expectedRevision: mappingA.revision,
      deactivateExcludedContacts: true,
      linkReconciliation: 'transfer_to_target',
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups: async () => undefined,
    });

    expect(remapAC).toMatchObject({
      retiredMappingId: mappingA.mappingId,
      managedTenantId: dir.managedTenantId,
      sourceClientId: clientA,
      targetClientId: clientC,
      status: 'remapped',
      deactivateExcludedContacts: true,
      linkReconciliation: 'transfer_to_target',
      reconciledLinks: {
        affectedLinkCount: 1,
        transferredCount: 1,
        ambiguousCount: 0,
        deactivatedContacts: 0,
        retainedContacts: 1,
      },
    });
    expect(remapAC.mappingId).not.toBe(mappingA.mappingId);
    expect(remapAC.revision).toBeGreaterThan(mappingA.revision);

    // Old mapping A retired; new mapping C active with carried-forward partition & portal fields
    const retiredA = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: mappingA.mappingId })
      .first();
    expect(retiredA.is_active).toBe(false);

    const activeC = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: remapAC.mappingId })
      .first();
    expect(activeC).toMatchObject({
      is_active: true,
      client_id: clientC,
      mapping_state: 'mapped',
      deactivate_excluded_contacts: true,
      client_portal_entra_provisioning_mode: 'built_in',
      client_portal_entitlement_group_id: 'grp-portal-a',
      client_portal_default_role_name: 'Portal Member',
      client_portal_workflow_target: 'wf-target-a',
      client_portal_workflow_config: { step: 'welcome' },
    });

    // Source contact in A stayed ACTIVE (honoring retired mapping A's explicit false!)
    const sourceContactA = await db('contacts')
      .where({ tenant: tenantId, contact_name_id: linkA1.contactNameId })
      .first();
    expect(sourceContactA.is_inactive).toBe(false);
    expect(sourceContactA.entra_sync_status_reason).toBeNull();

    // Sole canonical active link now points to Client C's new contact
    const canonicalLinkAfterAC = await db('entra_contact_links')
      .where({ tenant: tenantId, entra_object_id: 'obj-remap-a1' })
      .select('*');
    expect(canonicalLinkAfterAC).toHaveLength(1);
    expect(canonicalLinkAfterAC[0]).toMatchObject({
      link_id: linkA1.linkId,
      client_id: clientC,
      is_active: true,
      link_status: 'active',
    });

    // Sibling B completely untouched
    expect(
      await db('entra_client_tenant_mappings')
        .where({ tenant: tenantId, mapping_id: mappingB.mappingId })
        .first()
    ).toEqual(beforeBMapping);
    expect(
      await db('entra_contact_links').where({ tenant: tenantId, link_id: linkB1.linkId }).first('is_active')
    ).toEqual({ is_active: true });

    // --- (b) Remap C -> D with transfer_to_target (now retired C has explicit true!) AND ambiguous D-local match ---
    // Add a second active link in C whose email matches TWO local contacts in D!
    const linkCAmbiguous = await seedLinkedContact({
      tenantId,
      clientId: clientC,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-remap-c-ambig',
      fullName: 'Ambiguous Person',
      email: 'dup@remap.example.test',
    });
    const dupDContact1Id = randomUUID();
    const dupDContact2Id = randomUUID();
    await db('contacts').insert([
      {
        tenant: tenantId,
        contact_name_id: dupDContact1Id,
        client_id: clientD,
        full_name: 'Dup One',
        email: 'DUP@remap.example.test',
        is_inactive: false,
      },
      {
        tenant: tenantId,
        contact_name_id: dupDContact2Id,
        client_id: clientD,
        full_name: 'Dup Two',
        email: 'Dup@remap.example.test',
        is_inactive: false,
      },
    ]);

    const aliceInCContactId = remapAC.reconciledLinks.transferredItems[0].toContactNameId;

    // Remapping C -> D with transfer_to_target MUST reject atomically with 409
    // REMAP_TRANSFER_AMBIGUOUS_DESTINATION before retiring mapping C, inserting
    // mapping D, mutating clients, transferring Alice, or creating an unusable D queue item.
    let ambigErr: unknown;
    try {
      await remapEntraMappingWithDb(db, {
        tenant: tenantId,
        userId,
        mappingId: remapAC.mappingId,
        targetClientId: clientD,
        expectedRevision: remapAC.revision,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      });
    } catch (err) {
      ambigErr = err;
    }

    expect(ambigErr).toBeInstanceOf(EntraMappingTransferAmbiguousError);
    expect(ambigErr).toMatchObject({
      status: 409,
      code: 'REMAP_TRANSFER_AMBIGUOUS_DESTINATION',
      mappingId: remapAC.mappingId,
      sourceClientId: clientC,
      targetClientId: clientD,
      ambiguousCount: 1,
    });
    expect((ambigErr as EntraMappingTransferAmbiguousError).ambiguousLinks[0].candidates).toHaveLength(2);

    // Zero writes persisted: mapping C is still active at its original revision, zero mapping D row exists.
    const mappingCAfterReject = await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: remapAC.mappingId })
      .first();
    expect(mappingCAfterReject).toMatchObject({
      is_active: true,
      client_id: clientC,
      revision: remapAC.revision,
    });
    expect(
      await db('entra_client_tenant_mappings').where({
        tenant: tenantId,
        managed_tenant_id: dir.managedTenantId,
        client_id: clientD,
      })
    ).toHaveLength(0);

    // Clients metadata untouched (C still linked, D still null).
    expect(
      await db('clients').where({ tenant: tenantId, client_id: clientC }).first('entra_tenant_id')
    ).toEqual({ entra_tenant_id: dir.entraTenantId });
    expect(
      await db('clients').where({ tenant: tenantId, client_id: clientD }).first('entra_tenant_id')
    ).toEqual({ entra_tenant_id: null });

    // Both links remain active on C, and Alice's C contact was NOT partially transferred/deactivated.
    const activeLinksOnCAfterReject = await db('entra_contact_links')
      .where({ tenant: tenantId, client_id: clientC, is_active: true })
      .select('link_id', 'entra_object_id');
    expect(activeLinksOnCAfterReject).toHaveLength(2);

    const aliceInCAfterReject = await db('contacts')
      .where({ tenant: tenantId, contact_name_id: aliceInCContactId })
      .first();
    expect(aliceInCAfterReject.is_inactive).toBe(false);
    expect(aliceInCAfterReject.entra_sync_status_reason).toBeNull();

    // Zero queue items created in D.
    expect(
      await db('entra_contact_reconciliation_queue').where({ tenant: tenantId, client_id: clientD })
    ).toHaveLength(0);

    // Eliminate destination ambiguity in D (remove the duplicate email collision on Dup Two).
    await db('contacts')
      .where({ tenant: tenantId, contact_name_id: dupDContact2Id })
      .update({ email: 'dup-two-renamed@remap.example.test' });

    const remapCD = await remapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: remapAC.mappingId,
      targetClientId: clientD,
      expectedRevision: remapAC.revision,
      linkReconciliation: 'transfer_to_target',
      allowSharedDirectoryWrites: true,
    });

    expect(remapCD.reconciledLinks.affectedLinkCount).toBe(2);
    expect(remapCD.reconciledLinks.transferredCount).toBe(2);
    expect(remapCD.reconciledLinks.ambiguousCount).toBe(0);
    expect(remapCD.reconciledLinks.deactivatedContacts).toBe(2);

    // Zero active links remain on retired client C; both links are now active on D.
    expect(
      await db('entra_contact_links').where({
        tenant: tenantId,
        client_id: clientC,
        is_active: true,
      })
    ).toHaveLength(0);
    expect(
      await db('entra_contact_links').where({
        tenant: tenantId,
        client_id: clientD,
        is_active: true,
      })
    ).toHaveLength(2);

    // Alice's contact in C was deactivated with transferred_out (retired mapping C had deactivate_excluded_contacts: true)
    const aliceInC = await db('contacts')
      .where({ tenant: tenantId, contact_name_id: aliceInCContactId })
      .first();
    expect(aliceInC.is_inactive).toBe(true);
    expect(aliceInC.entra_sync_status_reason).toBe('transferred_out');

    // Ambiguous person's contact in C was also deactivated and transferred cleanly to Dup One in D.
    const ambigLinkRow = await db('entra_contact_links')
      .where({ tenant: tenantId, link_id: linkCAmbiguous.linkId })
      .first();
    expect(ambigLinkRow).toMatchObject({
      client_id: clientD,
      contact_name_id: dupDContact1Id,
      is_active: true,
    });

    // --- (c) Remap D -> E with deactivate_links_and_contacts, then E -> A with retain_contacts_release_links ---
    const remapDE = await remapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: remapCD.mappingId,
      targetClientId: clientE,
      expectedRevision: remapCD.revision,
      linkReconciliation: 'deactivate_links_and_contacts',
      allowSharedDirectoryWrites: true,
    });
    expect(remapDE.reconciledLinks).toMatchObject({
      affectedLinkCount: 2,
      deactivatedLinks: 2,
      deactivatedContacts: 2,
    });

    const linkInE = await seedLinkedContact({
      tenantId,
      clientId: clientE,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-remap-e-retain',
      fullName: 'Erin Retain',
      email: 'erin@remap.example.test',
    });
    const remapEA = await remapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: remapDE.mappingId,
      targetClientId: clientA,
      expectedRevision: remapDE.revision,
      linkReconciliation: 'retain_contacts_release_links',
      allowSharedDirectoryWrites: true,
    });
    expect(remapEA.reconciledLinks).toMatchObject({
      affectedLinkCount: 1,
      deactivatedLinks: 1,
      deactivatedContacts: 0,
      retainedContacts: 1,
    });
    expect(
      await db('contacts').where({ tenant: tenantId, contact_name_id: linkInE.contactNameId }).first('is_inactive')
    ).toEqual({ is_inactive: false });

    // ZERO departure transitions across the entire remap lifecycle
    const allTransitions = await db('entra_contact_link_transitions')
      .where({ tenant: tenantId })
      .select('transition_kind', 'reason');
    expect(allTransitions.filter((t) => t.transition_kind === 'departure')).toHaveLength(0);
    expect(allTransitions.some((t) => t.transition_kind === 'transfer')).toBe(true);
    expect(allTransitions.some((t) => t.transition_kind === 'exclusion' && t.reason === 'mapping_remapped')).toBe(true);
  });

  it('5. Rejects obsolete queue actions for retired mapping A across resolve-existing, resolve-new, and dismiss (including ownership_conflict), while sibling B queue item still resolves', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('obsolete-queue', [
      'Client A',
      'Client B',
      'Client C',
    ]);
    const [clientA, clientB, clientC] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Queue Dir',
      primaryDomain: 'queue.example.test',
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['a.queue.test'] },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.queue.test'] },
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    const contactAId = randomUUID();
    const contactBId = randomUUID();
    await db('contacts').insert([
      {
        tenant: tenantId,
        contact_name_id: contactAId,
        client_id: clientA,
        full_name: 'Candidate A',
        email: 'cand-a@a.queue.test',
        is_inactive: false,
      },
      {
        tenant: tenantId,
        contact_name_id: contactBId,
        client_id: clientB,
        full_name: 'Candidate B',
        email: 'cand-b@b.queue.test',
        is_inactive: false,
      },
    ]);

    const queueA = await queueAmbiguousEntraMatchWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      clientId: clientA,
      mappingId: mappingA.mappingId,
      mappingRevision: mappingA.revision,
      user: buildSnapshotUser(dir.entraTenantId, 'obj-q-a', 'cand-a@a.queue.test'),
      candidates: [
        { contactNameId: contactAId, clientId: clientA, email: 'cand-a@a.queue.test', fullName: 'Candidate A', isInactive: false },
      ],
    });

    const queueConflict = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-q-conflict',
      userPrincipalName: 'overlap@queue.test',
      displayName: 'Overlap User',
      email: 'overlap@queue.test',
      competingOwners: [
        {
          mappingId: mappingA.mappingId,
          clientId: clientA,
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [],
            mailDomains: ['a.queue.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
        {
          mappingId: mappingB.mappingId,
          clientId: clientB,
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [],
            mailDomains: ['b.queue.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
      ],
    });

    const queueConflictActive = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-q-conflict-active',
      userPrincipalName: 'overlap-active@queue.test',
      displayName: 'Overlap Active User',
      email: 'overlap-active@queue.test',
      competingOwners: [
        {
          mappingId: mappingA.mappingId,
          clientId: clientA,
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [],
            mailDomains: ['a.queue.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
        {
          mappingId: mappingB.mappingId,
          clientId: clientB,
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [],
            mailDomains: ['b.queue.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
      ],
    });

    const queueExcludedA = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId,
      clientId: clientA,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-q-excluded-a',
      userPrincipalName: 'excl-a@a.queue.test',
      displayName: 'Excluded Retained A',
      email: 'excl-a@a.queue.test',
      contactNameId: contactAId,
      mappingId: mappingA.mappingId,
      mappingRevision: mappingA.revision,
      unassignedReason: 'excluded',
      exclusionReason: 'guest_user',
    });

    const queueB = await queueAmbiguousEntraMatchWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      clientId: clientB,
      mappingId: mappingB.mappingId,
      mappingRevision: mappingB.revision,
      user: buildSnapshotUser(dir.entraTenantId, 'obj-q-b', 'cand-b@b.queue.test'),
      candidates: [
        { contactNameId: contactBId, clientId: clientB, email: 'cand-b@b.queue.test', fullName: 'Candidate B', isInactive: false },
      ],
    });

    const actor = { user_id: userId, user_type: 'internal', tenant: tenantId } as any;

    // While all competingOwners remain active: resolve-existing and resolve-new on ownership_conflict
    // reject with 409 UNSUPPORTED_QUEUE_ITEM_REASON, while dismiss succeeds.
    await expect(
      resolveEntraQueueToExistingContactWithDb(db, {
        tenantId,
        queueItemId: queueConflictActive.queueItemId,
        contactNameId: contactAId,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_QUEUE_ITEM_REASON', httpStatus: 409 });

    await expect(
      resolveEntraQueueToNewContactWithDb(db, {
        tenantId,
        queueItemId: queueConflictActive.queueItemId,
        actor,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_QUEUE_ITEM_REASON', httpStatus: 409 });

    const dismissedActiveConflict = await dismissEntraQueueItemWithDb(db, {
      tenantId,
      queueItemId: queueConflictActive.queueItemId,
      userId,
      reason: 'reviewed while mappings still active',
    });
    expect(dismissedActiveConflict).toEqual({
      queueItemId: queueConflictActive.queueItemId,
      status: 'dismissed',
    });

    // Remap mapping A -> Client C (retiring mappingA.mappingId)
    await remapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingA.mappingId,
      targetClientId: clientC,
      expectedRevision: mappingA.revision,
      allowSharedDirectoryWrites: true,
    });

    // All three queue actions against retired mapping A reject with 409 OBSOLETE_MAPPING
    await expect(
      resolveEntraQueueToExistingContactWithDb(db, {
        tenantId,
        queueItemId: queueA.queueItemId,
        contactNameId: contactAId,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    await expect(
      resolveEntraQueueToNewContactWithDb(db, {
        tenantId,
        queueItemId: queueA.queueItemId,
        actor,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    await expect(
      dismissEntraQueueItemWithDb(db, {
        tenantId,
        queueItemId: queueA.queueItemId,
        userId,
        reason: 'trying to dismiss obsolete item',
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    // Directory-scoped ownership_conflict referencing retired mappingA.mappingId rejects with
    // 409 OBSOLETE_MAPPING across ALL THREE actions (dismiss, resolve-existing, resolve-new).
    await expect(
      dismissEntraQueueItemWithDb(db, {
        tenantId,
        queueItemId: queueConflict.queueItemId,
        userId,
        reason: 'trying to dismiss obsolete conflict',
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    await expect(
      resolveEntraQueueToExistingContactWithDb(db, {
        tenantId,
        queueItemId: queueConflict.queueItemId,
        contactNameId: contactBId,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    await expect(
      resolveEntraQueueToNewContactWithDb(db, {
        tenantId,
        queueItemId: queueConflict.queueItemId,
        actor,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    // Client-scoped excluded_contact_retained referencing retired mappingA.mappingId ALSO rejects
    // with 409 OBSOLETE_MAPPING across ALL THREE actions (dismiss, resolve-existing, resolve-new).
    await expect(
      dismissEntraQueueItemWithDb(db, {
        tenantId,
        queueItemId: queueExcludedA.queueItemId,
        userId,
        reason: 'trying to dismiss obsolete excluded item',
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    await expect(
      resolveEntraQueueToExistingContactWithDb(db, {
        tenantId,
        queueItemId: queueExcludedA.queueItemId,
        contactNameId: contactAId,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    await expect(
      resolveEntraQueueToNewContactWithDb(db, {
        tenantId,
        queueItemId: queueExcludedA.queueItemId,
        actor,
        resolvedBy: userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });

    // Sibling mapping B's open queue item STILL resolves normally
    const resolvedB = await resolveEntraQueueToExistingContactWithDb(db, {
      tenantId,
      queueItemId: queueB.queueItemId,
      contactNameId: contactBId,
      resolvedBy: userId,
    });
    expect(resolvedB).toEqual({
      queueItemId: queueB.queueItemId,
      contactNameId: contactBId,
    });

    // Also prove unmapping the remaining mapping rejects any open queue item referencing it
    const queueCAfterRemap = await queueAmbiguousEntraMatchWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      clientId: clientB,
      mappingId: mappingB.mappingId,
      mappingRevision: mappingB.revision,
      user: buildSnapshotUser(dir.entraTenantId, 'obj-q-b2', 'cand-b2@b.queue.test'),
      candidates: [],
    });
    await unmapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingB.mappingId,
      expectedRevision: mappingB.revision,
      linkReconciliation: 'retain_contacts_release_links',
      allowSharedDirectoryWrites: true,
    });
    await expect(
      dismissEntraQueueItemWithDb(db, {
        tenantId,
        queueItemId: queueCAfterRemap.queueItemId,
        userId,
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });
  });

  it('6. Enforces strict tenant isolation on inspect, unmap, and remap', async () => {
    const tenant1 = await seedTenant('iso-1', ['T1 Client A', 'T1 Client B']);
    const tenant2 = await seedTenant('iso-2', ['T2 Client X']);
    const dir1 = await seedManagedTenant(tenant1.tenantId, {
      displayName: 'T1 Dir',
      primaryDomain: 't1.iso.test',
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenant1.tenantId,
      userId: tenant1.userId,
      mappings: [
        {
          managedTenantId: dir1.managedTenantId,
          clientId: tenant1.clientIds[0],
          mappingState: 'mapped',
        },
      ],
    });
    const t1Mapping = confirmed.mappings![0];
    const beforeT1 = await snapshotDirectoryState(tenant1.tenantId, dir1.managedTenantId);

    // Tenant 2 cannot inspect, unmap, or remap Tenant 1's mappingId
    await expect(
      inspectEntraMappingAffectedLinksWithDb(db, {
        tenant: tenant2.tenantId,
        mappingId: t1Mapping.mappingId,
      })
    ).rejects.toMatchObject({ code: 'MAPPING_NOT_FOUND', status: 400 });

    await expect(
      unmapEntraMappingWithDb(db, {
        tenant: tenant2.tenantId,
        userId: tenant2.userId,
        mappingId: t1Mapping.mappingId,
      })
    ).rejects.toMatchObject({ code: 'MAPPING_NOT_FOUND', status: 400 });

    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenant2.tenantId,
        userId: tenant2.userId,
        mappingId: t1Mapping.mappingId,
        targetClientId: tenant2.clientIds[0],
      })
    ).rejects.toMatchObject({ code: 'MAPPING_NOT_FOUND', status: 400 });

    // Tenant 1 cannot remap to Tenant 2's clientId
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: tenant1.tenantId,
        userId: tenant1.userId,
        mappingId: t1Mapping.mappingId,
        targetClientId: tenant2.clientIds[0],
      })
    ).rejects.toMatchObject({ code: 'CLIENT_NOT_FOUND', status: 400 });

    expect(await snapshotDirectoryState(tenant1.tenantId, dir1.managedTenantId)).toEqual(beforeT1);
  });

  it('7. Canonical lock order eliminates PostgreSQL deadlocks (40P01) between transfer/unmap and unmap/queue-dismiss', async () => {
    const assertNoDeadlock = (settled: PromiseSettledResult<unknown>[]) => {
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          const err = outcome.reason as { code?: string; message?: string } | undefined;
          expect(err?.code).not.toBe('40P01');
          expect(String(err?.message ?? '')).not.toMatch(/deadlock detected/i);
        }
      }
    };

    // --- (a) Barrier + race test: executeEntraContactTransferWithDb vs unmapEntraMappingWithDb ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('lock-transfer-unmap', [
        'Lock Client A',
        'Lock Client B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Lock Transfer Dir',
        primaryDomain: 'lock-transfer.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['a.lock.test'] },
          },
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientB,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['b.lock.test'] },
          },
        ],
      });
      const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
      const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;
      const linkA = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-lock-transfer',
        fullName: 'Lock User',
        email: 'lock-user@a.lock.test',
      });

      // Barrier: T1 locks entra_managed_tenants FOR UPDATE first, then starts T2 (transfer).
      // Under canonical lock order, T2 blocks on entra_managed_tenants WITHOUT locking
      // entra_contact_links first, so T1 can lock entra_contact_links inside unmap without 40P01.
      let releaseT1!: () => void;
      const t1LockedDir = new Promise<void>((resolve) => {
        releaseT1 = resolve;
      });
      let t2Started!: () => void;
      const waitT2Started = new Promise<void>((resolve) => {
        t2Started = resolve;
      });

      const t1Promise = db.transaction(async (trx) => {
        const holderPid = await getBackendPid(trx);
        await trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        releaseT1();
        await waitT2Started;
        await waitForBlockedContender(db, holderPid);
        return unmapEntraMappingWithDb(trx, {
          tenant: tenantId,
          userId,
          mappingId: mappingA.mappingId,
          expectedRevision: mappingA.revision,
          linkReconciliation: 'deactivate_links_and_contacts',
          allowSharedDirectoryWrites: true,
        });
      });

      await t1LockedDir;
      const t2Promise = (async () => {
        t2Started();
        return executeEntraContactTransferWithDb(db, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          fromClientId: clientA,
          fromContactNameId: linkA.contactNameId,
          fromLinkId: linkA.linkId,
          fromMappingId: mappingA.mappingId,
          expectedFromMappingRevision: mappingA.revision,
          toClientId: clientB,
          toMappingId: mappingB.mappingId,
          expectedToMappingRevision: mappingB.revision,
          user: buildSnapshotUser(dir.entraTenantId, 'obj-lock-transfer', 'lock-user@a.lock.test'),
        });
      })();

      const settled = await Promise.allSettled([t1Promise, t2Promise]);
      assertNoDeadlock(settled);
      expect(settled[0].status).toBe('fulfilled');
      expect(settled[1].status).toBe('rejected');
      expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({
        code: 'INACTIVE_MAPPING',
      });
    }

    // --- (b) Barrier + race test: unmapEntraMappingWithDb clearing excluded_contact_retained vs dismissEntraQueueItemWithDb ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('lock-unmap-dismiss', [
        'Queue Lock Client A',
        'Queue Lock Client B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Lock Queue Dir',
        primaryDomain: 'lock-queue.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['a.qlock.test'] },
          },
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientB,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['b.qlock.test'] },
          },
        ],
      });
      const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
      const linkA = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-lock-queue',
        fullName: 'Queue Lock User',
        email: 'qlock@a.qlock.test',
      });
      const queued = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
        tenantId,
        clientId: clientA,
        managedTenantId: dir.managedTenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-lock-queue',
        userPrincipalName: 'qlock@a.qlock.test',
        displayName: 'Queue Lock User',
        email: 'qlock@a.qlock.test',
        contactNameId: linkA.contactNameId,
        linkId: linkA.linkId,
        mappingId: mappingA.mappingId,
        mappingRevision: mappingA.revision,
        unassignedReason: 'excluded',
        exclusionReason: 'guest_user',
      });

      let releaseT1!: () => void;
      const t1LockedDir = new Promise<void>((resolve) => {
        releaseT1 = resolve;
      });
      let t2Started!: () => void;
      const waitT2Started = new Promise<void>((resolve) => {
        t2Started = resolve;
      });

      const t1Promise = db.transaction(async (trx) => {
        const holderPid = await getBackendPid(trx);
        await trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        releaseT1();
        await waitT2Started;
        await waitForBlockedContender(db, holderPid);
        // Unmap updates the open excluded_contact_retained row in entra_contact_reconciliation_queue.
        // If T2 had locked entra_contact_reconciliation_queue first, this would immediately deadlock (40P01).
        return unmapEntraMappingWithDb(trx, {
          tenant: tenantId,
          userId,
          mappingId: mappingA.mappingId,
          expectedRevision: mappingA.revision,
          linkReconciliation: 'deactivate_links_and_contacts',
          allowSharedDirectoryWrites: true,
        });
      });

      await t1LockedDir;
      const t2Promise = (async () => {
        t2Started();
        return dismissEntraQueueItemWithDb(db, {
          tenantId,
          queueItemId: queued.queueItemId,
          userId,
          reason: 'concurrent operator dismiss',
        });
      })();

      const settled = await Promise.allSettled([t1Promise, t2Promise]);
      assertNoDeadlock(settled);
      expect(settled[0].status).toBe('fulfilled');
      expect(settled[1].status).toBe('rejected');
      expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({
        code: 'OBSOLETE_MAPPING',
        httpStatus: 409,
      });

      const finalQueueRow = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId, queue_item_id: queued.queueItemId })
        .first('status');
      expect(finalQueueRow).toEqual({ status: 'resolved' });
    }
  });

  it('8. Caller-owned WithDb transfer rolls back atomically with zero partial source writes or spurious afterCommit hooks on FOREIGN_OWNER and create failure', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('savepoint-transfer', [
      'Savepoint Source A',
      'Savepoint Target B',
      'Savepoint Other C',
    ]);
    const [clientA, clientB, clientC] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Savepoint Dir',
      primaryDomain: 'savepoint.test',
    });
    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          deactivateExcludedContacts: true,
          partitionCriteria: { version: 1, emailDomains: ['a.sp.test'] },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.sp.test'] },
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    const publishSpy = vi
      .spyOn(workflowEventPublishers, 'publishWorkflowEvent')
      .mockResolvedValue(undefined as never);

    try {
      // --- (a) Destination contact in B is already actively linked to a different Entra identity (FOREIGN_OWNER) ---
      const sourceLinkForeign = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-sp-source-1',
        fullName: 'Source One',
        email: 'source-one@a.sp.test',
      });
      // Seed destination B contact actively linked to a different Entra object, matching user's email
      await seedLinkedContact({
        tenantId,
        clientId: clientB,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-sp-foreign-owner',
        fullName: 'Foreign Owner In B',
        email: 'shared-dest@b.sp.test',
      });

      let caughtForeignErr: unknown;
      await withTransaction(db, async (callerTrx) => {
        try {
          await executeEntraContactTransferWithDb(callerTrx, {
            tenantId,
            managedTenantId: dir.managedTenantId,
            fromClientId: clientA,
            fromContactNameId: sourceLinkForeign.contactNameId,
            fromLinkId: sourceLinkForeign.linkId,
            fromMappingId: mappingA.mappingId,
            expectedFromMappingRevision: mappingA.revision,
            toClientId: clientB,
            toMappingId: mappingB.mappingId,
            expectedToMappingRevision: mappingB.revision,
            user: buildSnapshotUser(dir.entraTenantId, 'obj-sp-source-1', 'shared-dest@b.sp.test'),
          });
        } catch (err) {
          caughtForeignErr = err;
        }
        // Outer caller transaction commits cleanly after catching the transfer failure.
      });

      expect(caughtForeignErr).toMatchObject({ code: 'FOREIGN_OWNER' });

      // Source link and contact in A are completely intact; zero transitions written; zero afterCommit events fired.
      expect(
        await db('entra_contact_links')
          .where({ tenant: tenantId, link_id: sourceLinkForeign.linkId })
          .first(['client_id', 'contact_name_id', 'is_active'])
      ).toEqual({
        client_id: clientA,
        contact_name_id: sourceLinkForeign.contactNameId,
        is_active: true,
      });
      expect(
        await db('contacts')
          .where({ tenant: tenantId, contact_name_id: sourceLinkForeign.contactNameId })
          .first(['is_inactive', 'email', 'entra_sync_status_reason'])
      ).toEqual({
        is_inactive: false,
        email: 'source-one@a.sp.test',
        entra_sync_status_reason: null,
      });
      expect(
        await db('entra_contact_link_transitions').where({
          tenant: tenantId,
          entra_object_id: 'obj-sp-source-1',
        })
      ).toHaveLength(0);
      expect(publishSpy).not.toHaveBeenCalled();

      // --- (b) Later destination ContactModel.createContact failure inside callerTrx rolls back savepoint + hooks ---
      const sourceLinkCreateFail = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-sp-source-2',
        fullName: 'Source Two',
        email: 'source-two@a.sp.test',
      });
      // Seed an unrelated contact in Client C holding 'taken-globally@b.sp.test' so B-local preflight
      // finds 0 matches in B and tries ContactModel.createContact, which fails unique email constraint
      // AFTER source A's link/contact deactivation would have run inside the savepoint.
      await db('contacts').insert({
        tenant: tenantId,
        contact_name_id: randomUUID(),
        client_id: clientC,
        full_name: 'Unrelated Holder In C',
        email: 'taken-globally@b.sp.test',
        is_inactive: false,
      });

      let caughtCreateErr: unknown;
      const outerHook = vi.fn();
      await withTransaction(db, async (callerTrx) => {
        registerAfterCommit(callerTrx, outerHook);
        try {
          await executeEntraContactTransferWithDb(callerTrx, {
            tenantId,
            managedTenantId: dir.managedTenantId,
            fromClientId: clientA,
            fromContactNameId: sourceLinkCreateFail.contactNameId,
            fromLinkId: sourceLinkCreateFail.linkId,
            fromMappingId: mappingA.mappingId,
            expectedFromMappingRevision: mappingA.revision,
            toClientId: clientB,
            toMappingId: mappingB.mappingId,
            expectedToMappingRevision: mappingB.revision,
            user: buildSnapshotUser(
              dir.entraTenantId,
              'obj-sp-source-2',
              'taken-globally@b.sp.test'
            ),
          });
        } catch (err) {
          caughtCreateErr = err;
        }
        // Outer caller transaction commits cleanly after catching the transfer failure.
      });

      expect(caughtCreateErr).toBeInstanceOf(Error);
      expect((caughtCreateErr as Error).message).toContain(
        'EMAIL_EXISTS: A contact with this email address already exists in the system'
      );

      // Savepoint rolled back ALL A-side writes AND discarded A's afterCommit hooks,
      // while the unrelated outer afterCommit hook fired exactly once on outer commit.
      expect(
        await db('entra_contact_links')
          .where({ tenant: tenantId, link_id: sourceLinkCreateFail.linkId })
          .first(['client_id', 'contact_name_id', 'is_active'])
      ).toEqual({
        client_id: clientA,
        contact_name_id: sourceLinkCreateFail.contactNameId,
        is_active: true,
      });
      expect(
        await db('contacts')
          .where({ tenant: tenantId, contact_name_id: sourceLinkCreateFail.contactNameId })
          .first(['is_inactive', 'email', 'entra_sync_status_reason'])
      ).toEqual({
        is_inactive: false,
        email: 'source-two@a.sp.test',
        entra_sync_status_reason: null,
      });
      expect(
        await db('entra_contact_link_transitions').where({
          tenant: tenantId,
          entra_object_id: 'obj-sp-source-2',
        })
      ).toHaveLength(0);
      expect(outerHook).toHaveBeenCalledTimes(1);
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      publishSpy.mockRestore();
    }
  });

  it('9. Legacy unmap route serializes on entra_managed_tenants FOR UPDATE against concurrent sibling additions and remaps', async () => {
    const { POST: legacyUnmapPost } = await import(
      '../../app/api/integrations/entra/mappings/unmap/route'
    );

    // --- Case (a): concurrent sibling addition while legacy unmap waits on directory lock -> 409 MULTIPLE_ACTIVE_MAPPINGS ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('legacy-race-sibling', [
        'Legacy Sibling A',
        'Legacy Sibling B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Legacy Sibling Dir',
        primaryDomain: 'legacy-sib.test',
      });
      const initial = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
          },
        ],
      });
      const mappingA = initial.mappings![0];

      legacyRouteState.authGate = {
        tenantId,
        userId,
        user: { user_id: userId, tenant: tenantId, user_type: 'internal' },
      };
      legacyRouteState.knex = db;

      let dirLocked!: () => void;
      const waitDirLocked = new Promise<void>((resolve) => {
        dirLocked = resolve;
      });
      let unmapStarted!: () => void;
      const waitUnmapStarted = new Promise<void>((resolve) => {
        unmapStarted = resolve;
      });

      const siblingCommitPromise = db.transaction(async (trx) => {
        const holderPid = await getBackendPid(trx);
        await trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        dirLocked();
        await waitUnmapStarted;
        await waitForBlockedContender(db, holderPid);

        await confirmEntraMappingsWithDb(trx, {
          tenant: tenantId,
          userId,
          allowSharedDirectoryWrites: true,
          mappings: [
            {
              mappingId: mappingA.mappingId,
              managedTenantId: dir.managedTenantId,
              clientId: clientA,
              mappingState: 'mapped',
              expectedRevision: mappingA.revision,
              partitionCriteria: { version: 1, emailDomains: ['a.leg.test'] },
            },
            {
              managedTenantId: dir.managedTenantId,
              clientId: clientB,
              mappingState: 'mapped',
              partitionCriteria: { version: 1, emailDomains: ['b.leg.test'] },
            },
          ],
        });
      });

      await waitDirLocked;
      const unmapPromise = (async () => {
        unmapStarted();
        return legacyUnmapPost(
          new Request('http://localhost/api/integrations/entra/mappings/unmap', {
            method: 'POST',
            body: JSON.stringify({ managedTenantId: dir.managedTenantId }),
          })
        );
      })();

      const [, unmapRes] = await Promise.all([siblingCommitPromise, unmapPromise]);
      expect(unmapRes.status).toBe(409);
      expect(await unmapRes.json()).toMatchObject({
        success: false,
        code: 'MULTIPLE_ACTIVE_MAPPINGS',
      });

      // Both active siblings and both clients' Entra metadata remain intact.
      const activeRows = await db('entra_client_tenant_mappings')
        .where({
          tenant: tenantId,
          managed_tenant_id: dir.managedTenantId,
          is_active: true,
          mapping_state: 'mapped',
        })
        .select('client_id');
      expect(activeRows.map((r) => r.client_id).sort()).toEqual([clientA, clientB].sort());
      expect(
        await db('clients').where({ tenant: tenantId, client_id: clientA }).first('entra_tenant_id')
      ).toEqual({ entra_tenant_id: dir.entraTenantId });
      expect(
        await db('clients').where({ tenant: tenantId, client_id: clientB }).first('entra_tenant_id')
      ).toEqual({ entra_tenant_id: dir.entraTenantId });
    }

    // --- Case (b): concurrent remap A -> B while legacy unmap waits on directory lock -> retires B & clears B's metadata ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('legacy-race-remap', [
        'Legacy Remap A',
        'Legacy Remap B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Legacy Remap Dir',
        primaryDomain: 'legacy-remap.test',
      });
      const initial = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
          },
        ],
      });
      const mappingA = initial.mappings![0];

      legacyRouteState.authGate = {
        tenantId,
        userId,
        user: { user_id: userId, tenant: tenantId, user_type: 'internal' },
      };
      legacyRouteState.knex = db;

      let dirLocked!: () => void;
      const waitDirLocked = new Promise<void>((resolve) => {
        dirLocked = resolve;
      });
      let unmapStarted!: () => void;
      const waitUnmapStarted = new Promise<void>((resolve) => {
        unmapStarted = resolve;
      });

      const remapCommitPromise = db.transaction(async (trx) => {
        const holderPid = await getBackendPid(trx);
        await trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        dirLocked();
        await waitUnmapStarted;
        await waitForBlockedContender(db, holderPid);

        await remapEntraMappingWithDb(trx, {
          tenant: tenantId,
          userId,
          mappingId: mappingA.mappingId,
          targetClientId: clientB,
          expectedRevision: mappingA.revision,
        });
      });

      await waitDirLocked;
      const unmapPromise = (async () => {
        unmapStarted();
        return legacyUnmapPost(
          new Request('http://localhost/api/integrations/entra/mappings/unmap', {
            method: 'POST',
            body: JSON.stringify({ managedTenantId: dir.managedTenantId }),
          })
        );
      })();

      const [, unmapRes] = await Promise.all([remapCommitPromise, unmapPromise]);
      expect(unmapRes.status).toBe(200);

      // Client B's mapping was retired and replaced with active unmapped; BOTH A and B have cleared Entra metadata.
      const activeRows = await db('entra_client_tenant_mappings')
        .where({
          tenant: tenantId,
          managed_tenant_id: dir.managedTenantId,
          is_active: true,
        })
        .select('client_id', 'mapping_state');
      expect(activeRows).toEqual([{ client_id: null, mapping_state: 'unmapped' }]);

      expect(
        await db('clients').where({ tenant: tenantId, client_id: clientA }).first('entra_tenant_id')
      ).toEqual({ entra_tenant_id: null });
      expect(
        await db('clients').where({ tenant: tenantId, client_id: clientB }).first('entra_tenant_id')
      ).toEqual({ entra_tenant_id: null });
    }
  });

  it('10. Caller-owned remapEntraMappingWithDb rolls back the entire remap savepoint and discards inner afterCommit hooks on late link transfer failure', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('remap-savepoint', [
      'Remap SP Source A',
      'Remap SP Target B',
      'Remap SP Holder C',
    ]);
    const [clientA, clientB, clientC] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Remap Savepoint Dir',
      primaryDomain: 'remap-sp.test',
    });
    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          deactivateExcludedContacts: true,
        },
      ],
    });
    const mappingA = confirmed.mappings![0];

    // Link 1 transfers cleanly (entra_object_id sorts first) and queues contact create/update hooks.
    const link1 = await seedLinkedContact({
      tenantId,
      clientId: clientA,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-remap-sp-01-clean',
      fullName: 'Clean Transfer User',
      email: 'clean-transfer@remap-sp.test',
    });

    // Link 2 (entra_object_id sorts second) has email=null on source contact with UPN matching an
    // unrelated contact in clientC, so destination preflight in clientB sees 0 matches and late
    // ContactModel.createContact throws EMAIL_EXISTS AFTER mapping retirement and Link 1 transfer.
    const link2ContactId = randomUUID();
    const link2Id = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: link2ContactId,
      client_id: clientA,
      full_name: 'Late Fail User',
      email: null,
      is_inactive: false,
      entra_object_id: 'obj-remap-sp-02-fail',
      entra_user_principal_name: 'taken-in-client-c@remap-sp.test',
      entra_account_enabled: true,
      entra_sync_source: 'entra_sync',
      entra_sync_status: 'active',
      entra_sync_status_reason: null,
    });
    await db('entra_contact_links').insert({
      tenant: tenantId,
      link_id: link2Id,
      client_id: clientA,
      contact_name_id: link2ContactId,
      entra_tenant_id: dir.entraTenantId,
      entra_object_id: 'obj-remap-sp-02-fail',
      is_active: true,
      link_status: 'active',
    });
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: randomUUID(),
      client_id: clientC,
      full_name: 'Unrelated Holder In C',
      email: 'taken-in-client-c@remap-sp.test',
      is_inactive: false,
    });

    const publishSpy = vi
      .spyOn(workflowEventPublishers, 'publishWorkflowEvent')
      .mockResolvedValue(undefined as never);

    try {
      const outerHook = vi.fn();
      let caughtErr: unknown;

      await withTransaction(db, async (callerTrx) => {
        registerAfterCommit(callerTrx, outerHook);
        try {
          await remapEntraMappingWithDb(callerTrx, {
            tenant: tenantId,
            userId,
            mappingId: mappingA.mappingId,
            targetClientId: clientB,
            expectedRevision: mappingA.revision,
            linkReconciliation: 'transfer_to_target',
          });
        } catch (err) {
          caughtErr = err;
        }
        // Caller catches the remap error and commits its outer transaction cleanly.
      });

      expect(caughtErr).toBeInstanceOf(Error);
      expect((caughtErr as Error).message).toContain(
        'EMAIL_EXISTS: A contact with this email address already exists in the system'
      );

      // Whole-remap savepoint rolled back ALL mutations:
      // 1. Original mapping remains active; zero replacement active mappings exist.
      const activeMappings = await db('entra_client_tenant_mappings')
        .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId, is_active: true })
        .select(['mapping_id', 'client_id', 'mapping_state', 'revision']);
      expect(activeMappings).toEqual([
        {
          mapping_id: mappingA.mappingId,
          client_id: clientA,
          mapping_state: 'mapped',
          revision: mappingA.revision,
        },
      ]);

      // 2. Source & target clients.entra_tenant_id are unchanged.
      expect(
        await db('clients').where({ tenant: tenantId, client_id: clientA }).first('entra_tenant_id')
      ).toEqual({ entra_tenant_id: dir.entraTenantId });
      expect(
        await db('clients').where({ tenant: tenantId, client_id: clientB }).first('entra_tenant_id')
      ).toEqual({ entra_tenant_id: null });

      // 3. ALL source links (including Link 1) remain active on clientA and contacts untouched.
      const links = await db('entra_contact_links')
        .where({ tenant: tenantId, entra_tenant_id: dir.entraTenantId })
        .orderBy('entra_object_id', 'asc')
        .select(['link_id', 'client_id', 'contact_name_id', 'is_active']);
      expect(links).toEqual([
        {
          link_id: link1.linkId,
          client_id: clientA,
          contact_name_id: link1.contactNameId,
          is_active: true,
        },
        {
          link_id: link2Id,
          client_id: clientA,
          contact_name_id: link2ContactId,
          is_active: true,
        },
      ]);
      expect(
        await db('contacts')
          .where({ tenant: tenantId, contact_name_id: link1.contactNameId })
          .first(['is_inactive', 'email', 'entra_sync_status_reason'])
      ).toEqual({
        is_inactive: false,
        email: 'clean-transfer@remap-sp.test',
        entra_sync_status_reason: null,
      });

      // 4. Zero destination contacts created in clientB; zero transition rows written.
      expect(
        await db('contacts').where({ tenant: tenantId, client_id: clientB }).select('contact_name_id')
      ).toHaveLength(0);
      expect(
        await db('entra_contact_link_transitions').where({ tenant: tenantId })
      ).toHaveLength(0);

      // 5. Outer hook fired once; zero inner publishWorkflowEvent calls fired.
      expect(outerHook).toHaveBeenCalledTimes(1);
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      publishSpy.mockRestore();
    }
  });

  it('11. Queue actions reject TOCTOU payload mutations between unlocked read and FOR UPDATE lock without mutating stale rows', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('queue-toctou', [
      'TOCTOU Client A',
      'TOCTOU Client B',
      'TOCTOU Client C',
    ]);
    const [clientA, clientB, clientC] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'TOCTOU Dir',
      primaryDomain: 'toctou.test',
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['a.toctou.test'] },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.toctou.test'] },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientC,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['c.toctou.test'] },
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;
    const mappingC = confirmed.mappings!.find((m) => m.clientId === clientC)!;

    // Retire mappingC so any queue payload referencing mappingC is obsolete.
    await unmapEntraMappingWithDb(db, {
      tenant: tenantId,
      userId,
      mappingId: mappingC.mappingId,
      expectedRevision: mappingC.revision,
      allowSharedDirectoryWrites: true,
    });

    const makeMatched = (domain: string) => ({
      legacyUnrestricted: false,
      groupIds: [],
      mailDomains: [domain],
      upnSuffixes: [],
      departments: [],
      companyNames: [],
    });

    // --- (a) ownership_conflict TOCTOU on dismissEntraQueueItemWithDb ---
    const conflictItem = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-toctou-conflict',
      userPrincipalName: 'overlap@toctou.test',
      displayName: 'Overlap User',
      email: 'overlap@toctou.test',
      competingOwners: [
        { mappingId: mappingA.mappingId, clientId: clientA, matchedCriteria: makeMatched('a.toctou.test') },
        { mappingId: mappingB.mappingId, clientId: clientB, matchedCriteria: makeMatched('b.toctou.test') },
      ],
    });

    // (a.1) Owned transaction: T2 replaces competingOwners with [mappingA, retired mappingC] while
    //       holding the queue row lock; T1 reads old committed payload unlocked, blocks on FOR UPDATE,
    //       detects mismatch after T2 commits, rolls back & restarts fresh -> 409 OBSOLETE_MAPPING.
    {
      let t2Updated!: () => void;
      const waitT2Updated = new Promise<void>((resolve) => {
        t2Updated = resolve;
      });
      let t1Started!: () => void;
      const waitT1Started = new Promise<void>((resolve) => {
        t1Started = resolve;
      });

      const t2Promise = db.transaction(async (t2Trx) => {
        const holderPid = await getBackendPid(t2Trx);
        await queueEntraOwnershipConflictWithDb(t2Trx, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          entraTenantId: dir.entraTenantId,
          entraObjectId: 'obj-toctou-conflict',
          userPrincipalName: 'overlap@toctou.test',
          displayName: 'Overlap User',
          email: 'overlap@toctou.test',
          competingOwners: [
            { mappingId: mappingA.mappingId, clientId: clientA, matchedCriteria: makeMatched('a.toctou.test') },
            { mappingId: mappingC.mappingId, clientId: clientC, matchedCriteria: makeMatched('c.toctou.test') },
          ],
        });
        t2Updated();
        await waitT1Started;
        await waitForBlockedContender(db, holderPid);
      });

      await waitT2Updated;
      const t1Promise = (async () => {
        t1Started();
        return dismissEntraQueueItemWithDb(db, {
          tenantId,
          queueItemId: conflictItem.queueItemId,
          userId,
          reason: 'attempt dismiss on stale snapshot',
        });
      })();

      const [t2Result, t1Result] = await Promise.allSettled([t2Promise, t1Promise]);
      expect(t2Result.status).toBe('fulfilled');
      expect(t1Result.status).toBe('rejected');
      expect((t1Result as PromiseRejectedResult).reason).toMatchObject({
        code: 'OBSOLETE_MAPPING',
        httpStatus: 409,
      });

      expect(
        await db('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId, queue_item_id: conflictItem.queueItemId })
          .first('status')
      ).toEqual({ status: 'open' });
    }

    // (a.2) Caller-owned trx: restore competingOwners to [mappingA, mappingB], then mutate to
    //       [mappingA, retired mappingC] while caller-owned dismiss waits on FOR UPDATE ->
    //       rejects with 409 QUEUE_ITEM_CONCURRENTLY_MODIFIED without mutating the row.
    {
      await queueEntraOwnershipConflictWithDb(db, {
        tenantId,
        managedTenantId: dir.managedTenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-toctou-conflict',
        userPrincipalName: 'overlap@toctou.test',
        displayName: 'Overlap User',
        email: 'overlap@toctou.test',
        competingOwners: [
          { mappingId: mappingA.mappingId, clientId: clientA, matchedCriteria: makeMatched('a.toctou.test') },
          { mappingId: mappingB.mappingId, clientId: clientB, matchedCriteria: makeMatched('b.toctou.test') },
        ],
      });

      let t2Updated!: () => void;
      const waitT2Updated = new Promise<void>((resolve) => {
        t2Updated = resolve;
      });
      let t1Started!: () => void;
      const waitT1Started = new Promise<void>((resolve) => {
        t1Started = resolve;
      });

      const t2Promise = db.transaction(async (t2Trx) => {
        const holderPid = await getBackendPid(t2Trx);
        await queueEntraOwnershipConflictWithDb(t2Trx, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          entraTenantId: dir.entraTenantId,
          entraObjectId: 'obj-toctou-conflict',
          userPrincipalName: 'overlap@toctou.test',
          displayName: 'Overlap User',
          email: 'overlap@toctou.test',
          competingOwners: [
            { mappingId: mappingA.mappingId, clientId: clientA, matchedCriteria: makeMatched('a.toctou.test') },
            { mappingId: mappingC.mappingId, clientId: clientC, matchedCriteria: makeMatched('c.toctou.test') },
          ],
        });
        t2Updated();
        await waitT1Started;
        await waitForBlockedContender(db, holderPid);
      });

      await waitT2Updated;
      const t1Promise = (async () => {
        t1Started();
        return withTransaction(db, (callerTrx) =>
          dismissEntraQueueItemWithDb(callerTrx, {
            tenantId,
            queueItemId: conflictItem.queueItemId,
            userId,
            reason: 'caller-owned dismiss on stale snapshot',
          })
        );
      })();

      const [t2Result, t1Result] = await Promise.allSettled([t2Promise, t1Promise]);
      expect(t2Result.status).toBe('fulfilled');
      expect(t1Result.status).toBe('rejected');
      expect((t1Result as PromiseRejectedResult).reason).toMatchObject({
        code: 'QUEUE_ITEM_CONCURRENTLY_MODIFIED',
        httpStatus: 409,
      });

      expect(
        await db('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId, queue_item_id: conflictItem.queueItemId })
          .first('status')
      ).toEqual({ status: 'open' });
    }

    // --- (b) Client-scoped TOCTOU on resolveEntraQueueToExistingContactWithDb & resolveEntraQueueToNewContactWithDb ---
    const contactAId = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactAId,
      client_id: clientA,
      full_name: 'Candidate A',
      email: 'ambig-a@a.toctou.test',
      is_inactive: false,
    });

    const ambigItem = await queueAmbiguousEntraMatchWithDb(db, {
      tenantId,
      managedTenantId: dir.managedTenantId,
      clientId: clientA,
      mappingId: mappingA.mappingId,
      mappingRevision: mappingA.revision,
      user: buildSnapshotUser(dir.entraTenantId, 'obj-toctou-ambig', 'ambig-a@a.toctou.test'),
      candidates: [
        {
          contactNameId: contactAId,
          clientId: clientA,
          email: 'ambig-a@a.toctou.test',
          fullName: 'Candidate A',
          isInactive: false,
        },
      ],
    });

    // (b.1) resolveEntraQueueToExistingContactWithDb (owned trx): payload.mappingId mutated to
    //       retired mappingC before FOR UPDATE -> restarts and rejects with 409 OBSOLETE_MAPPING.
    {
      let t2Updated!: () => void;
      const waitT2Updated = new Promise<void>((resolve) => {
        t2Updated = resolve;
      });
      let t1Started!: () => void;
      const waitT1Started = new Promise<void>((resolve) => {
        t1Started = resolve;
      });

      const t2Promise = db.transaction(async (t2Trx) => {
        const holderPid = await getBackendPid(t2Trx);
        await queueAmbiguousEntraMatchWithDb(t2Trx, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingId: mappingC.mappingId,
          mappingRevision: mappingC.revision,
          user: buildSnapshotUser(dir.entraTenantId, 'obj-toctou-ambig', 'ambig-a@a.toctou.test'),
          candidates: [
            {
              contactNameId: contactAId,
              clientId: clientA,
              email: 'ambig-a@a.toctou.test',
              fullName: 'Candidate A',
              isInactive: false,
            },
          ],
        });
        t2Updated();
        await waitT1Started;
        await waitForBlockedContender(db, holderPid);
      });

      await waitT2Updated;
      const t1Promise = (async () => {
        t1Started();
        return resolveEntraQueueToExistingContactWithDb(db, {
          tenantId,
          queueItemId: ambigItem.queueItemId,
          contactNameId: contactAId,
          resolvedBy: userId,
        });
      })();

      const [t2Result, t1Result] = await Promise.allSettled([t2Promise, t1Promise]);
      expect(t2Result.status).toBe('fulfilled');
      expect(t1Result.status).toBe('rejected');
      expect((t1Result as PromiseRejectedResult).reason).toMatchObject({
        code: 'OBSOLETE_MAPPING',
        httpStatus: 409,
      });

      expect(
        await db('entra_contact_links').where({
          tenant: tenantId,
          entra_object_id: 'obj-toctou-ambig',
        })
      ).toHaveLength(0);
      expect(
        await db('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId, queue_item_id: ambigItem.queueItemId })
          .first('status')
      ).toEqual({ status: 'open' });
    }

    // (b.2) resolveEntraQueueToNewContactWithDb (caller-owned trx): restore payload.mappingId to
    //       active mappingA, mutate to retired mappingC while waiting on FOR UPDATE ->
    //       409 QUEUE_ITEM_CONCURRENTLY_MODIFIED, zero contacts/links/queue mutations.
    {
      await queueAmbiguousEntraMatchWithDb(db, {
        tenantId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        mappingId: mappingA.mappingId,
        mappingRevision: mappingA.revision,
        user: buildSnapshotUser(dir.entraTenantId, 'obj-toctou-ambig', 'ambig-new@a.toctou.test'),
        candidates: [
          {
            contactNameId: contactAId,
            clientId: clientA,
            email: 'ambig-a@a.toctou.test',
            fullName: 'Candidate A',
            isInactive: false,
          },
        ],
      });

      const actor = { user_id: userId, user_type: 'internal', tenant: tenantId } as any;
      let t2Updated!: () => void;
      const waitT2Updated = new Promise<void>((resolve) => {
        t2Updated = resolve;
      });
      let t1Started!: () => void;
      const waitT1Started = new Promise<void>((resolve) => {
        t1Started = resolve;
      });

      const t2Promise = db.transaction(async (t2Trx) => {
        const holderPid = await getBackendPid(t2Trx);
        await queueAmbiguousEntraMatchWithDb(t2Trx, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingId: mappingC.mappingId,
          mappingRevision: mappingC.revision,
          user: buildSnapshotUser(dir.entraTenantId, 'obj-toctou-ambig', 'ambig-new@a.toctou.test'),
          candidates: [
            {
              contactNameId: contactAId,
              clientId: clientA,
              email: 'ambig-a@a.toctou.test',
              fullName: 'Candidate A',
              isInactive: false,
            },
          ],
        });
        t2Updated();
        await waitT1Started;
        await waitForBlockedContender(db, holderPid);
      });

      await waitT2Updated;
      const t1Promise = (async () => {
        t1Started();
        return withTransaction(db, (callerTrx) =>
          resolveEntraQueueToNewContactWithDb(callerTrx, {
            tenantId,
            queueItemId: ambigItem.queueItemId,
            actor,
            resolvedBy: userId,
          })
        );
      })();

      const [t2Result, t1Result] = await Promise.allSettled([t2Promise, t1Promise]);
      expect(t2Result.status).toBe('fulfilled');
      expect(t1Result.status).toBe('rejected');
      expect((t1Result as PromiseRejectedResult).reason).toMatchObject({
        code: 'QUEUE_ITEM_CONCURRENTLY_MODIFIED',
        httpStatus: 409,
      });

      expect(
        await db('contacts').where({ tenant: tenantId, email: 'ambig-new@a.toctou.test' })
      ).toHaveLength(0);
      expect(
        await db('entra_contact_links').where({
          tenant: tenantId,
          entra_object_id: 'obj-toctou-ambig',
        })
      ).toHaveLength(0);
      expect(
        await db('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId, queue_item_id: ambigItem.queueItemId })
          .first('status')
      ).toEqual({ status: 'open' });
    }
  });

  it('12. Multi-link unmap/remap and standalone transfer acquire queue row locks once in strictly ascending queue_item_id order without deadlocking on inverted UUIDs', async () => {
    const seedExcludedQueueRow = async (params: {
      tenantId: string;
      queueItemId: string;
      managedTenantId: string;
      clientId: string;
      entraTenantId: string;
      entraObjectId: string;
      email: string;
      contactNameId: string;
    }) => {
      const now = new Date();
      await db('entra_contact_reconciliation_queue').insert({
        tenant: params.tenantId,
        queue_item_id: params.queueItemId,
        managed_tenant_id: params.managedTenantId,
        client_id: params.clientId,
        entra_tenant_id: params.entraTenantId,
        entra_object_id: params.entraObjectId,
        user_principal_name: params.email,
        display_name: params.entraObjectId,
        email: params.email,
        candidate_contacts: JSON.stringify([]),
        status: 'open',
        payload: JSON.stringify({
          reason: 'excluded_contact_retained',
          contactNameId: params.contactNameId,
          unassignedReason: 'excluded',
          exclusionReason: 'guest_user',
        }),
        created_at: now,
        updated_at: now,
      });
    };

    const runInvertedQueueLockProof = async <T>(params: {
      tenantId: string;
      lowQueueId: string;
      highQueueId: string;
      runOperation: () => Promise<T>;
    }): Promise<T> => {
      let lowLocked!: () => void;
      const waitLowLocked = new Promise<void>((resolve) => {
        lowLocked = resolve;
      });
      let opStarted!: () => void;
      const waitOpStarted = new Promise<void>((resolve) => {
        opStarted = resolve;
      });

      // T1 locks lowQueueId FIRST, waits until T2 blocks on lowQueueId, then locks highQueueId.
      // If T2 had locked highQueueId before lowQueueId, T1's second lock would immediately trigger
      // PostgreSQL 40P01 deadlock! Succeeding with zero deadlock proves T2 locks low -> high.
      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await t1Trx('entra_contact_reconciliation_queue')
          .where({ tenant: params.tenantId, queue_item_id: params.lowQueueId })
          .forUpdate()
          .first();
        lowLocked();
        await waitOpStarted;
        await waitForBlockedContender(db, holderPid);
        await t1Trx('entra_contact_reconciliation_queue')
          .where({ tenant: params.tenantId, queue_item_id: params.highQueueId })
          .forUpdate()
          .first();
      });

      await waitLowLocked;
      const t2Promise = (async () => {
        opStarted();
        return params.runOperation();
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('fulfilled');
      return (t2Settled as PromiseFulfilledResult<T>).value;
    };

    // --- (a) Multi-link unmap (deactivate_links_and_contacts): obj-01 has HIGH UUID, obj-02 has LOW UUID ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('qorder-unmap', [
        'QOrder Unmap A',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'QOrder Unmap Dir',
        primaryDomain: 'qorder-unmap.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
          },
        ],
      });
      const mappingA = confirmed.mappings![0];
      const link1 = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-01-first',
        fullName: 'First Object',
        email: 'first@qorder-unmap.test',
      });
      const link2 = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-02-second',
        fullName: 'Second Object',
        email: 'second@qorder-unmap.test',
      });

      const highQueueId = `ffffff01-${randomUUID().slice(9)}`;
      const lowQueueId = `00000001-${randomUUID().slice(9)}`;
      await seedExcludedQueueRow({
        tenantId,
        queueItemId: highQueueId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-01-first',
        email: 'first@qorder-unmap.test',
        contactNameId: link1.contactNameId,
      });
      await seedExcludedQueueRow({
        tenantId,
        queueItemId: lowQueueId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-02-second',
        email: 'second@qorder-unmap.test',
        contactNameId: link2.contactNameId,
      });

      await runInvertedQueueLockProof({
        tenantId,
        lowQueueId,
        highQueueId,
        runOperation: () =>
          unmapEntraMappingWithDb(db, {
            tenant: tenantId,
            userId,
            mappingId: mappingA.mappingId,
            expectedRevision: mappingA.revision,
            linkReconciliation: 'deactivate_links_and_contacts',
          }),
      });

      const queueRows = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId })
        .whereIn('queue_item_id', [lowQueueId, highQueueId])
        .orderBy('queue_item_id', 'asc')
        .select(['queue_item_id', 'status']);
      expect(queueRows).toEqual([
        { queue_item_id: lowQueueId, status: 'resolved' },
        { queue_item_id: highQueueId, status: 'resolved' },
      ]);
    }

    // --- (b) Standalone transfer A -> B: clientA has HIGH UUID, clientB has LOW UUID ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('qorder-transfer', [
        'QOrder Transfer A',
        'QOrder Transfer B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'QOrder Transfer Dir',
        primaryDomain: 'qorder-xfer.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['a.qxfer.test'] },
          },
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientB,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['b.qxfer.test'] },
          },
        ],
      });
      const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
      const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;
      const linkA = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-qxfer-1',
        fullName: 'Transfer User',
        email: 'xfer@a.qxfer.test',
      });

      const highQueueId = `ffffff02-${randomUUID().slice(9)}`;
      const lowQueueId = `00000002-${randomUUID().slice(9)}`;
      await seedExcludedQueueRow({
        tenantId,
        queueItemId: highQueueId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-qxfer-1',
        email: 'xfer@a.qxfer.test',
        contactNameId: linkA.contactNameId,
      });
      await seedExcludedQueueRow({
        tenantId,
        queueItemId: lowQueueId,
        managedTenantId: dir.managedTenantId,
        clientId: clientB,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-qxfer-1',
        email: 'xfer@a.qxfer.test',
        contactNameId: randomUUID(),
      });

      await runInvertedQueueLockProof({
        tenantId,
        lowQueueId,
        highQueueId,
        runOperation: () =>
          executeEntraContactTransferWithDb(db, {
            tenantId,
            managedTenantId: dir.managedTenantId,
            fromClientId: clientA,
            fromContactNameId: linkA.contactNameId,
            fromLinkId: linkA.linkId,
            fromMappingId: mappingA.mappingId,
            expectedFromMappingRevision: mappingA.revision,
            toClientId: clientB,
            toMappingId: mappingB.mappingId,
            expectedToMappingRevision: mappingB.revision,
            user: buildSnapshotUser(dir.entraTenantId, 'obj-qxfer-1', 'xfer@a.qxfer.test'),
          }),
      });

      const queueRows = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId })
        .whereIn('queue_item_id', [lowQueueId, highQueueId])
        .orderBy('queue_item_id', 'asc')
        .select(['queue_item_id', 'status']);
      expect(queueRows).toEqual([
        { queue_item_id: lowQueueId, status: 'resolved' },
        { queue_item_id: highQueueId, status: 'resolved' },
      ]);
    }

    // --- (c) Multi-link remap (transfer_to_target): obj-01/source has HIGH UUID, obj-02/target has LOW UUID ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('qorder-remap', [
        'QOrder Remap A',
        'QOrder Remap B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'QOrder Remap Dir',
        primaryDomain: 'qorder-remap.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
          },
        ],
      });
      const mappingA = confirmed.mappings![0];
      const link1 = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-remap-01',
        fullName: 'Remap User One',
        email: 'one@qorder-remap.test',
      });
      const link2 = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-remap-02',
        fullName: 'Remap User Two',
        email: 'two@qorder-remap.test',
      });

      const highQueueId = `ffffff03-${randomUUID().slice(9)}`;
      const lowQueueId = `00000003-${randomUUID().slice(9)}`;
      await seedExcludedQueueRow({
        tenantId,
        queueItemId: highQueueId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-remap-01',
        email: 'one@qorder-remap.test',
        contactNameId: link1.contactNameId,
      });
      await seedExcludedQueueRow({
        tenantId,
        queueItemId: lowQueueId,
        managedTenantId: dir.managedTenantId,
        clientId: clientB,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-remap-02',
        email: 'two@qorder-remap.test',
        contactNameId: link2.contactNameId,
      });

      await runInvertedQueueLockProof({
        tenantId,
        lowQueueId,
        highQueueId,
        runOperation: () =>
          remapEntraMappingWithDb(db, {
            tenant: tenantId,
            userId,
            mappingId: mappingA.mappingId,
            targetClientId: clientB,
            expectedRevision: mappingA.revision,
            linkReconciliation: 'transfer_to_target',
          }),
      });

      const queueRows = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId })
        .whereIn('queue_item_id', [lowQueueId, highQueueId])
        .orderBy('queue_item_id', 'asc')
        .select(['queue_item_id', 'status']);
      expect(queueRows).toEqual([
        { queue_item_id: lowQueueId, status: 'resolved' },
        { queue_item_id: highQueueId, status: 'resolved' },
      ]);
    }
  });

  it('13. Enforces sorted per-identity advisory lock order on multi-link unmap/remap and eliminates missing-link queue resolution lock inversion without 40P01 deadlock', async () => {
    const runInvertedAdvisoryLockProof = async <T>(params: {
      lowKey: string;
      highKey: string;
      runOperation: () => Promise<T>;
    }): Promise<T> => {
      let lowLocked!: () => void;
      const waitLowLocked = new Promise<void>((resolve) => {
        lowLocked = resolve;
      });
      let opStarted!: () => void;
      const waitOpStarted = new Promise<void>((resolve) => {
        opStarted = resolve;
      });

      // T1 acquires lowKey FIRST, waits until T2 blocks on T1 (proving T2 requests lowKey
      // before highKey), then acquires highKey. If T2 had requested highKey before lowKey,
      // PostgreSQL would immediately raise 40P01 deadlock!
      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await t1Trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [params.lowKey]);
        lowLocked();
        await waitOpStarted;
        await waitForBlockedContender(db, holderPid);
        await t1Trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [params.highKey]);
      });

      await waitLowLocked;
      const t2Promise = (async () => {
        opStarted();
        return params.runOperation();
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('fulfilled');
      return (t2Settled as PromiseFulfilledResult<T>).value;
    };

    // --- (a.1) Multi-link unmap acquires per-identity advisory locks in deterministic sorted key order ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('adv-unmap', ['Adv Unmap Client']);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Adv Unmap Dir',
        primaryDomain: 'adv-unmap.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      // Seed high key first and mixed-case to verify normalized canonical sort order.
      await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'OBJ-Z-HIGH',
        fullName: 'Z High',
        email: 'z@adv-unmap.test',
      });
      await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-a-low',
        fullName: 'A Low',
        email: 'a@adv-unmap.test',
      });

      const lowKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-a-low',
      });
      const highKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'OBJ-Z-HIGH',
      });
      expect(lowKey < highKey).toBe(true);

      const unmapRes = await runInvertedAdvisoryLockProof({
        lowKey,
        highKey,
        runOperation: () =>
          unmapEntraMappingWithDb(db, {
            tenant: tenantId,
            userId,
            mappingId: mappingA.mappingId,
            expectedRevision: mappingA.revision,
            linkReconciliation: 'deactivate_links_and_contacts',
          }),
      });
      expect(unmapRes.reconciledLinks.deactivatedLinks).toBe(2);
    }

    // --- (a.2) Multi-link remap acquires per-identity advisory locks in deterministic sorted key order ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('adv-remap', [
        'Adv Remap Source',
        'Adv Remap Target',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Adv Remap Dir',
        primaryDomain: 'adv-remap.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'OBJ-Z-REMAP',
        fullName: 'Z Remap',
        email: 'z@adv-remap.test',
      });
      await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-a-remap',
        fullName: 'A Remap',
        email: 'a@adv-remap.test',
      });

      const lowKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-a-remap',
      });
      const highKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'OBJ-Z-REMAP',
      });
      expect(lowKey < highKey).toBe(true);

      const remapRes = await runInvertedAdvisoryLockProof({
        lowKey,
        highKey,
        runOperation: () =>
          remapEntraMappingWithDb(db, {
            tenant: tenantId,
            userId,
            mappingId: mappingA.mappingId,
            targetClientId: clientB,
            expectedRevision: mappingA.revision,
            linkReconciliation: 'transfer_to_target',
          }),
      });
      expect(remapRes.reconciledLinks.transferredCount).toBe(2);
    }

    // --- (b.1) Missing-link resolve-existing acquires stage-3 advisory lock BEFORE stage-5 queue lock ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('missing-link-existing', [
        'Missing Link Client A',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Missing Link Dir',
        primaryDomain: 'missing-existing.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      const contactAId = randomUUID();
      await db('contacts').insert({
        tenant: tenantId,
        contact_name_id: contactAId,
        client_id: clientA,
        full_name: 'Missing Link Contact',
        email: 'missing@missing-existing.test',
        is_inactive: false,
      });

      // Zero entra_contact_links row exists for obj-missing-existing!
      const queued = await queueAmbiguousEntraMatchWithDb(db, {
        tenantId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        mappingId: mappingA.mappingId,
        mappingRevision: mappingA.revision,
        user: buildSnapshotUser(dir.entraTenantId, 'obj-missing-existing', 'missing@missing-existing.test'),
        candidates: [
          {
            contactNameId: contactAId,
            clientId: clientA,
            email: 'missing@missing-existing.test',
            fullName: 'Missing Link Contact',
            isInactive: false,
          },
        ],
      });

      const identityKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-missing-existing',
      });

      let advLocked!: () => void;
      const waitAdvLocked = new Promise<void>((resolve) => {
        advLocked = resolve;
      });
      let resolveStarted!: () => void;
      const waitResolveStarted = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });

      // T1 holds stage-3 advisory lock FIRST, waits for T2 (resolve-existing) to block on T1,
      // then locks stage-5 queue row FOR UPDATE. Without stage-3 advisory lock before stage-5,
      // T2 would lock queue row first and deadlock (40P01) against T1!
      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await t1Trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [identityKey]);
        advLocked();
        await waitResolveStarted;
        await waitForBlockedContender(db, holderPid);
        await t1Trx('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId, queue_item_id: queued.queueItemId })
          .forUpdate()
          .first();
      });

      await waitAdvLocked;
      const t2Promise = (async () => {
        resolveStarted();
        return resolveEntraQueueToExistingContactWithDb(db, {
          tenantId,
          queueItemId: queued.queueItemId,
          contactNameId: contactAId,
          resolvedBy: userId,
        });
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('fulfilled');
      expect((t2Settled as PromiseFulfilledResult<{ contactNameId: string }>).value.contactNameId).toBe(
        contactAId
      );

      expect(
        await db('entra_contact_links')
          .where({ tenant: tenantId, entra_object_id: 'obj-missing-existing' })
          .first('client_id', 'contact_name_id', 'is_active')
      ).toEqual({
        client_id: clientA,
        contact_name_id: contactAId,
        is_active: true,
      });
    }

    // --- (b.2) Missing-link resolve-new serializes cleanly against concurrent upsertEntraContactLinkActive insert without 40P01 deadlock ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('missing-link-new-race', [
        'Missing New Client A',
        'Missing New Client B',
      ]);
      const [clientA, clientB] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Missing New Dir',
        primaryDomain: 'missing-new.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        allowSharedDirectoryWrites: true,
        mappings: [
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientA,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['a.missing-new.test'] },
          },
          {
            managedTenantId: dir.managedTenantId,
            clientId: clientB,
            mappingState: 'mapped',
            partitionCriteria: { version: 1, emailDomains: ['b.missing-new.test'] },
          },
        ],
      });
      const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
      const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

      const contactBId = randomUUID();
      await db('contacts').insert({
        tenant: tenantId,
        contact_name_id: contactBId,
        client_id: clientB,
        full_name: 'Client B Winner',
        email: 'winner@b.missing-new.test',
        is_inactive: false,
      });

      const queuedA = await queueAmbiguousEntraMatchWithDb(db, {
        tenantId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        mappingId: mappingA.mappingId,
        mappingRevision: mappingA.revision,
        user: buildSnapshotUser(dir.entraTenantId, 'obj-missing-new', 'new-a@a.missing-new.test'),
        candidates: [],
      });

      let t1Inserted!: () => void;
      const waitT1Inserted = new Promise<void>((resolve) => {
        t1Inserted = resolve;
      });
      let t2Started!: () => void;
      const waitT2Started = new Promise<void>((resolve) => {
        t2Started = resolve;
      });

      // T1 runs real upsertEntraContactLinkActive (acquiring stages 1-4 & inserting brand-new link
      // for Client B), waits for T2 (resolve-new on missing link for Client A) to block on T1,
      // then locks queue row (stage 5) and commits. Zero 40P01 deadlock!
      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await upsertEntraContactLinkActive(t1Trx, {
          tenantId,
          clientId: clientB,
          contactNameId: contactBId,
          managedTenantId: dir.managedTenantId,
          mappingId: mappingB.mappingId,
          expectedMappingRevision: mappingB.revision,
          user: buildSnapshotUser(dir.entraTenantId, 'obj-missing-new', 'winner@b.missing-new.test'),
        });
        t1Inserted();
        await waitT2Started;
        await waitForBlockedContender(db, holderPid);
        await t1Trx('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId, queue_item_id: queuedA.queueItemId })
          .forUpdate()
          .first();
      });

      await waitT1Inserted;
      const actor = { user_id: userId, user_type: 'internal', tenant: tenantId } as any;
      const t2Promise = (async () => {
        t2Started();
        return resolveEntraQueueToNewContactWithDb(db, {
          tenantId,
          queueItemId: queuedA.queueItemId,
          actor,
          resolvedBy: userId,
        });
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('rejected');
      expect((t2Settled as PromiseRejectedResult).reason).toMatchObject({
        code: 'FOREIGN_OWNER',
        httpStatus: 409,
      });

      // Zero orphaned contact created in client A; client B remains sole canonical link owner.
      expect(
        await db('contacts').where({ tenant: tenantId, client_id: clientA, email: 'new-a@a.missing-new.test' })
      ).toHaveLength(0);
      expect(
        await db('entra_contact_links')
          .where({ tenant: tenantId, entra_object_id: 'obj-missing-new' })
          .first('client_id', 'contact_name_id')
      ).toEqual({
        client_id: clientB,
        contact_name_id: contactBId,
      });
    }

    // --- (b.3) Concurrent missing-link resolve-existing vs unmapEntraMappingWithDb: zero 40P01 deadlock ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('missing-link-unmap-race', [
        'Missing Unmap Client',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Missing Unmap Dir',
        primaryDomain: 'missing-unmap.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      const contactAId = randomUUID();
      await db('contacts').insert({
        tenant: tenantId,
        contact_name_id: contactAId,
        client_id: clientA,
        full_name: 'Race Contact',
        email: 'race@missing-unmap.test',
        is_inactive: false,
      });

      const queued = await queueAmbiguousEntraMatchWithDb(db, {
        tenantId,
        managedTenantId: dir.managedTenantId,
        clientId: clientA,
        mappingId: mappingA.mappingId,
        mappingRevision: mappingA.revision,
        user: buildSnapshotUser(dir.entraTenantId, 'obj-missing-unmap', 'race@missing-unmap.test'),
        candidates: [
          {
            contactNameId: contactAId,
            clientId: clientA,
            email: 'race@missing-unmap.test',
            fullName: 'Race Contact',
            isInactive: false,
          },
        ],
      });

      const [resolveSettled, unmapSettled] = await Promise.allSettled([
        resolveEntraQueueToExistingContactWithDb(db, {
          tenantId,
          queueItemId: queued.queueItemId,
          contactNameId: contactAId,
          resolvedBy: userId,
        }),
        unmapEntraMappingWithDb(db, {
          tenant: tenantId,
          userId,
          mappingId: mappingA.mappingId,
          expectedRevision: mappingA.revision,
          linkReconciliation: 'deactivate_links_and_contacts',
        }),
      ]);

      for (const settled of [resolveSettled, unmapSettled]) {
        if (settled.status === 'rejected') {
          expect((settled.reason as { code?: string })?.code).not.toBe('40P01');
        }
      }
      expect(unmapSettled.status).toBe('fulfilled');
      if (resolveSettled.status === 'rejected') {
        expect(resolveSettled.reason).toMatchObject({ code: 'OBSOLETE_MAPPING', httpStatus: 409 });
      }
      // After unmap completes, zero active links may remain on the unmapped client.
      expect(
        await db('entra_contact_links').where({
          tenant: tenantId,
          client_id: clientA,
          is_active: true,
        })
      ).toHaveLength(0);
    }
  });

  it('14. Retained-exclusion cleanup owns a PostgreSQL transaction on pool db handles, holds FOR UPDATE across SELECT and UPDATE, and preserves concurrent payload updates', async () => {
    const { tenantId, userId, clientIds } = await seedTenant('pool-cleanup-trx', [
      'Pool Cleanup Client A',
      'Pool Cleanup Client B',
    ]);
    const [clientA, clientB] = clientIds;
    const dir = await seedManagedTenant(tenantId, {
      displayName: 'Pool Cleanup Dir',
      primaryDomain: 'pool-cleanup.test',
    });

    await confirmEntraMappingsWithDb(db, {
      tenant: tenantId,
      userId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['a.pool-cleanup.test'] },
        },
        {
          managedTenantId: dir.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.pool-cleanup.test'] },
        },
      ],
    });

    const contactAId = randomUUID();
    const contactBId = randomUUID();
    await db('contacts').insert([
      {
        tenant: tenantId,
        contact_name_id: contactAId,
        client_id: clientA,
        full_name: 'Pool User A',
        email: 'a@a.pool-cleanup.test',
        is_inactive: false,
      },
      {
        tenant: tenantId,
        contact_name_id: contactBId,
        client_id: clientB,
        full_name: 'Pool User B',
        email: 'b@b.pool-cleanup.test',
        is_inactive: false,
      },
    ]);

    // --- (a) Real pool db executes SELECT ... FOR UPDATE and UPDATE inside ONE PostgreSQL transaction ---
    const queuedBatch = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId,
      clientId: clientA,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-pool-batch-1',
      userPrincipalName: 'a@a.pool-cleanup.test',
      displayName: 'Pool User A',
      email: 'a@a.pool-cleanup.test',
      contactNameId: contactAId,
      unassignedReason: 'excluded',
      exclusionReason: 'guest_user',
      snapshotId: 'snap-initial',
    });

    const observedQueries: Array<{ sql: string; txId: string | undefined }> = [];
    const onQuery = (q: { sql?: string; __knexTxId?: string }) => {
      if (q.sql && q.sql.includes('entra_contact_reconciliation_queue')) {
        observedQueries.push({ sql: q.sql, txId: q.__knexTxId });
      }
    };
    db.on('query', onQuery);
    try {
      const res = await clearExcludedContactRetainedDiscrepanciesBatchWithDb(db, {
        tenantId,
        entraTenantId: dir.entraTenantId,
        targets: [{ clientId: clientA, entraObjectId: 'obj-pool-batch-1' }],
        clearedReason: 'matched_again',
        snapshotId: 'snap-resolved',
      });
      expect(res).toEqual({ resolved: 1, queueItemIds: [queuedBatch.queueItemId] });
    } finally {
      db.off('query', onQuery);
    }

    const selectQuery = observedQueries.find(
      (q) => /^\s*select\b/i.test(q.sql) && /\bfor\s+update\b/i.test(q.sql)
    );
    const updateQuery = observedQueries.find((q) => /^\s*update\b/i.test(q.sql));
    expect(selectQuery).toBeDefined();
    expect(updateQuery).toBeDefined();
    expect(updateQuery).not.toBe(selectQuery);
    expect(selectQuery?.txId).toBeTruthy();
    expect(updateQuery?.txId).toBe(selectQuery?.txId);

    // --- (b) Pool cleanup acquires SELECT ... FOR UPDATE first and holds the row lock until its UPDATE commits while concurrent refresh blocks on it ---
    const queuedConcurrent = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId,
      clientId: clientA,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      entraObjectId: 'obj-pool-concurrent',
      userPrincipalName: 'a@a.pool-cleanup.test',
      displayName: 'Pool User A',
      email: 'a@a.pool-cleanup.test',
      contactNameId: contactAId,
      unassignedReason: 'excluded',
      exclusionReason: 'guest_user',
      snapshotId: 'snap-before-refresh',
    });

    const planForConcurrent = {
      tenantId,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      snapshotId: 'snap-clear-pass',
      snapshotRevision: 'rev-clear-pass',
      transitions: [
        {
          kind: 'same_owner',
          targetClientId: clientA,
          identity: {
            entraTenantId: dir.entraTenantId,
            entraObjectId: 'obj-pool-concurrent',
          },
        },
      ],
    } as any;

    // Use a dedicated real Knex pool with a test-only barrier right before cleanup's UPDATE
    // so SELECT ... FOR UPDATE runs first inside the pool transaction and pauses before UPDATE
    // is dispatched. If pool cleanup did NOT hold a single transaction across SELECT FOR UPDATE
    // and UPDATE, the row lock would have been released on autocommit and the concurrent refresh
    // would not block on cleanup's backend PID.
    const gatedPoolDb = connectTo(dbName, 2);
    let cleanupPid = 0;
    let sawSelectForUpdateBeforeUpdate = false;
    let cleanupSelectLocked!: () => void;
    const waitCleanupSelectLocked = new Promise<void>((resolve) => {
      cleanupSelectLocked = resolve;
    });
    let allowCleanupUpdate!: () => void;
    const waitAllowCleanupUpdate = new Promise<void>((resolve) => {
      allowCleanupUpdate = resolve;
    });

    const originalAcquire = (gatedPoolDb.client as any).acquireConnection.bind(gatedPoolDb.client);
    (gatedPoolDb.client as any).acquireConnection = async () => {
      const conn = await originalAcquire();
      if (!conn.__testBarrierWrapped) {
        conn.__testBarrierWrapped = true;
        const originalConnQuery = conn.query.bind(conn);
        conn.query = (config: any, cb?: any) => {
          const sql = typeof config === 'string' ? config : String(config?.text ?? '');
          if (
            /^\s*select\b/i.test(sql) &&
            /\bfor\s+update\b/i.test(sql) &&
            sql.includes('entra_contact_reconciliation_queue') &&
            typeof cb === 'function'
          ) {
            return originalConnQuery(config, (err: unknown, res: unknown) => {
              if (!err) {
                sawSelectForUpdateBeforeUpdate = true;
              }
              cb(err, res);
            });
          }
          if (
            /^\s*update\b/i.test(sql) &&
            sql.includes('entra_contact_reconciliation_queue')
          ) {
            cleanupPid = Number(conn.processID);
            cleanupSelectLocked();
            waitAllowCleanupUpdate.then(
              () => originalConnQuery(config, cb),
              (err) => (typeof cb === 'function' ? cb(err) : undefined)
            );
            return;
          }
          return originalConnQuery(config, cb);
        };
      }
      return conn;
    };

    try {
      const cleanupPromise = clearResolvedExcludedDiscrepanciesForPlanWithDb(
        gatedPoolDb,
        planForConcurrent
      );

      await waitCleanupSelectLocked;
      expect(sawSelectForUpdateBeforeUpdate).toBe(true);
      expect(Number.isInteger(cleanupPid) && cleanupPid > 0).toBe(true);

      // Start concurrent refresh AFTER cleanup's SELECT ... FOR UPDATE has acquired the row lock
      // and BEFORE cleanup's UPDATE runs.
      const refreshPromise = queueExcludedContactRetainedDiscrepancyWithDb(db, {
        tenantId,
        clientId: clientA,
        managedTenantId: dir.managedTenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId: 'obj-pool-concurrent',
        userPrincipalName: 'a@a.pool-cleanup.test',
        displayName: 'Pool User A',
        email: 'a@a.pool-cleanup.test',
        contactNameId: contactAId,
        unassignedReason: 'excluded',
        exclusionReason: 'no_matching_rule',
        snapshotId: 'snap-concurrent-refresh',
      });

      const blockedPids = await waitForBlockedContender(db, cleanupPid);
      expect(blockedPids.length).toBeGreaterThan(0);

      // Confirm via pg_locks that the blocked refresh session is genuinely waiting on a lock
      // while cleanup's transaction holds its SELECT ... FOR UPDATE lock.
      const waitingLocks = await db.raw<{ rows: Array<{ pid: number; locktype: string }> }>(
        `
          SELECT pid, locktype
          FROM pg_locks
          WHERE NOT granted
            AND pid = ANY(?::int[])
        `,
        [blockedPids]
      );
      expect(waitingLocks.rows.length).toBeGreaterThan(0);

      // Release cleanup's UPDATE so cleanup commits and the blocked refresh proceeds serially.
      allowCleanupUpdate();

      const [cleanupSettled, refreshSettled] = await Promise.allSettled([
        cleanupPromise,
        refreshPromise,
      ]);
      expect(cleanupSettled.status).toBe('fulfilled');
      expect(refreshSettled.status).toBe('fulfilled');

      const cleanupResult = (
        cleanupSettled as PromiseFulfilledResult<{ resolved: number; queueItemIds: string[] }>
      ).value;
      const refreshResult = (
        refreshSettled as PromiseFulfilledResult<{
          queueItemId: string;
          action: 'inserted' | 'updated';
        }>
      ).value;

      expect(cleanupResult).toEqual({
        resolved: 1,
        queueItemIds: [queuedConcurrent.queueItemId],
      });
      expect(refreshResult.action).toBe('inserted');
      expect(refreshResult.queueItemId).not.toBe(queuedConcurrent.queueItemId);

      // Post-commit state: original row is resolved with cleanup metadata, and the serialized
      // concurrent refresh cleanly created a new open row without being clobbered.
      const resolvedRow = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId, queue_item_id: queuedConcurrent.queueItemId })
        .first('status', 'payload');
      expect(resolvedRow.status).toBe('resolved');
      expect(resolvedRow.payload).toMatchObject({
        reason: 'excluded_contact_retained',
        exclusionReason: 'guest_user',
        snapshotId: 'snap-before-refresh',
        clearedReason: 'matched_again',
        resolvedSnapshotId: 'snap-clear-pass',
      });

      const refreshedRow = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId, queue_item_id: refreshResult.queueItemId })
        .first('status', 'payload');
      expect(refreshedRow.status).toBe('open');
      expect(refreshedRow.payload).toMatchObject({
        reason: 'excluded_contact_retained',
        exclusionReason: 'no_matching_rule',
        snapshotId: 'snap-concurrent-refresh',
      });
    } finally {
      allowCleanupUpdate();
      await gatedPoolDb.destroy().catch(() => undefined);
    }

    // --- (c) Plan-level pool cleanup locks multiple inverted-UUID rows in one transaction in ascending queue_item_id order ---
    const highQueueId = `ffffff09-${randomUUID().slice(9)}`;
    const lowQueueId = `00000009-${randomUUID().slice(9)}`;
    const now = new Date();
    await db('entra_contact_reconciliation_queue').insert([
      {
        tenant: tenantId,
        queue_item_id: highQueueId,
        managed_tenant_id: dir.managedTenantId,
        client_id: clientA,
        entra_tenant_id: dir.entraTenantId,
        entra_object_id: 'obj-plan-order-1',
        user_principal_name: 'a@a.pool-cleanup.test',
        display_name: 'Plan Order 1',
        email: 'a@a.pool-cleanup.test',
        candidate_contacts: JSON.stringify([]),
        status: 'open',
        payload: JSON.stringify({
          reason: 'excluded_contact_retained',
          contactNameId: contactAId,
          unassignedReason: 'excluded',
          exclusionReason: 'guest_user',
        }),
        created_at: now,
        updated_at: now,
      },
      {
        tenant: tenantId,
        queue_item_id: lowQueueId,
        managed_tenant_id: dir.managedTenantId,
        client_id: clientB,
        entra_tenant_id: dir.entraTenantId,
        entra_object_id: 'obj-plan-order-2',
        user_principal_name: 'b@b.pool-cleanup.test',
        display_name: 'Plan Order 2',
        email: 'b@b.pool-cleanup.test',
        candidate_contacts: JSON.stringify([]),
        status: 'open',
        payload: JSON.stringify({
          reason: 'excluded_contact_retained',
          contactNameId: contactBId,
          unassignedReason: 'excluded',
          exclusionReason: 'guest_user',
        }),
        created_at: now,
        updated_at: now,
      },
    ]);

    const multiPlan = {
      tenantId,
      managedTenantId: dir.managedTenantId,
      entraTenantId: dir.entraTenantId,
      snapshotId: 'snap-multi-plan',
      snapshotRevision: 'rev-multi-plan',
      transitions: [
        {
          kind: 'same_owner',
          targetClientId: clientA,
          identity: { entraTenantId: dir.entraTenantId, entraObjectId: 'obj-plan-order-1' },
        },
        {
          kind: 'same_owner',
          targetClientId: clientB,
          identity: { entraTenantId: dir.entraTenantId, entraObjectId: 'obj-plan-order-2' },
        },
      ],
    } as any;

    let lowLocked!: () => void;
    const waitLowLocked = new Promise<void>((resolve) => {
      lowLocked = resolve;
    });
    let planStarted!: () => void;
    const waitPlanStarted = new Promise<void>((resolve) => {
      planStarted = resolve;
    });

    const lockHolderPromise = db.transaction(async (holderTrx) => {
      const holderPid = await getBackendPid(holderTrx);
      await holderTrx('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId, queue_item_id: lowQueueId })
        .forUpdate()
        .first();
      lowLocked();
      await waitPlanStarted;
      await waitForBlockedContender(db, holderPid);
      await holderTrx('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId, queue_item_id: highQueueId })
        .forUpdate()
        .first();
    });

    await waitLowLocked;
    const planCleanupPromise = (async () => {
      planStarted();
      return clearResolvedExcludedDiscrepanciesForPlanWithDb(db, multiPlan);
    })();

    const [holderSettled, cleanupSettled] = await Promise.allSettled([
      lockHolderPromise,
      planCleanupPromise,
    ]);
    expect(holderSettled.status).toBe('fulfilled');
    expect(cleanupSettled.status).toBe('fulfilled');
    expect((cleanupSettled as PromiseFulfilledResult<{ queueItemIds: string[] }>).value).toEqual({
      resolved: 2,
      queueItemIds: [lowQueueId, highQueueId],
    });
  });

  it('15. First retained-exclusion queue INSERT and departure acquire canonical stages 1–2 before stage 3 and never deadlock (40P01) against directory-first writers', async () => {
    const assertNoAdvisoryLockHeld = async (pids: number[]) => {
      const heldAdvisory = await db.raw<{ rows: Array<{ pid: number; locktype: string }> }>(
        `
          SELECT pid, locktype
          FROM pg_locks
          WHERE granted = true
            AND locktype = 'advisory'
            AND pid = ANY(?::int[])
        `,
        [pids]
      );
      expect(heldAdvisory.rows).toHaveLength(0);
    };

    // --- (a) First retained-exclusion queue INSERT (explicit managedTenantId) vs directory-first writer ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('excl-fk-stage1-race', [
        'Excl FK Client',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Excl FK Dir',
        primaryDomain: 'excl-fk.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      const entraObjectId = 'obj-excl-first-insert-race';
      const { contactNameId: contactAId, linkId } = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
        fullName: 'Excluded Retained Contact',
        email: 'retained@excl-fk.test',
      });

      // Confirm zero pre-existing open queue rows so exclusion executes a fresh INSERT
      // hitting the entra_managed_tenants FK.
      expect(
        await db('entra_contact_reconciliation_queue').where({
          tenant: tenantId,
          entra_object_id: entraObjectId,
        })
      ).toHaveLength(0);

      let dirLocked!: () => void;
      const waitDirLocked = new Promise<void>((resolve) => {
        dirLocked = resolve;
      });
      let exclStarted!: () => void;
      const waitExclStarted = new Promise<void>((resolve) => {
        exclStarted = resolve;
      });

      const advisoryKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
      });

      // T1: directory-first writer holds entra_managed_tenants FOR UPDATE (stage 1), waits for
      // T2 (applyEntraContactExclusionWithDb) to block on stage 1 BEFORE stage 3, verifies T2
      // holds no advisory lock yet, and then acquires the same stage-3 advisory lock.
      // Without stages 1–2 in applyEntraContactExclusionWithDb, T2 would hold stage 3 while
      // blocking on the entra_managed_tenants FK during INSERT, causing an immediate 40P01 deadlock.
      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await t1Trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        dirLocked();
        await waitExclStarted;
        const blockedPids = await waitForBlockedContender(db, holderPid);
        await assertNoAdvisoryLockHeld(blockedPids);
        await t1Trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [advisoryKey]);
      });

      await waitDirLocked;
      const t2Promise = (async () => {
        exclStarted();
        return applyEntraContactExclusionWithDb(db, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          snapshotId: 'snap-excl-fk-1',
          snapshotRevision: 'rev-excl-fk-1',
          snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
          transition: {
            kind: 'exclusion',
            identity: { entraTenantId: dir.entraTenantId, entraObjectId },
            targetClientId: clientA,
            targetMappingId: mappingA.mappingId,
            targetMappingRevision: mappingA.revision,
            priorOwner: {
              linkId,
              contactNameId: contactAId,
              clientId: clientA,
              entraTenantId: dir.entraTenantId,
              entraObjectId,
              isActive: true,
              linkStatus: 'active',
            },
            unassignedReason: 'excluded',
            exclusionReason: 'guest_user',
            priorMappingDeactivatePolicy: false,
            deactivateExcludedContacts: false,
            user: buildSnapshotUser(dir.entraTenantId, entraObjectId, 'retained@excl-fk.test', {
              userType: 'Guest',
            }),
          },
        });
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('fulfilled');

      const exclResult = (
        t2Settled as PromiseFulfilledResult<Awaited<ReturnType<typeof applyEntraContactExclusionWithDb>>>
      ).value;
      expect(exclResult).toMatchObject({
        action: 'retained_discrepancy',
        deactivated: false,
        discrepancySurfaced: true,
        discrepancyAction: 'inserted',
        linkId,
        contactNameId: contactAId,
      });
      expect(exclResult.queueItemId).toBeTruthy();
      expect(exclResult.transitionId).toBeTruthy();

      const queueRow = await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId, queue_item_id: exclResult.queueItemId })
        .first('status', 'managed_tenant_id', 'client_id', 'payload');
      expect(queueRow).toMatchObject({
        status: 'open',
        managed_tenant_id: dir.managedTenantId,
        client_id: clientA,
        payload: expect.objectContaining({
          reason: 'excluded_contact_retained',
          exclusionReason: 'guest_user',
          snapshotId: 'snap-excl-fk-1',
        }),
      });
      expect(
        await db('contacts').where({ tenant: tenantId, contact_name_id: contactAId }).first('is_inactive')
      ).toEqual({ is_inactive: false });
      expect(
        await db('entra_contact_links').where({ tenant: tenantId, link_id: linkId }).first('is_active')
      ).toEqual({ is_active: true });
    }

    // --- (b) First retained-exclusion queue INSERT with managedTenantId omitted (null) vs directory-first writer ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('excl-null-mt-race', [
        'Excl Null MT Client',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Excl Null MT Dir',
        primaryDomain: 'excl-null-mt.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      const entraObjectId = 'obj-excl-null-mt-race';
      const { contactNameId: contactAId, linkId } = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
        fullName: 'Excluded Null MT Contact',
        email: 'null-mt@excl-null-mt.test',
      });

      let dirLocked!: () => void;
      const waitDirLocked = new Promise<void>((resolve) => {
        dirLocked = resolve;
      });
      let exclStarted!: () => void;
      const waitExclStarted = new Promise<void>((resolve) => {
        exclStarted = resolve;
      });

      const advisoryKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
      });

      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await t1Trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        dirLocked();
        await waitExclStarted;
        const blockedPids = await waitForBlockedContender(db, holderPid);
        await assertNoAdvisoryLockHeld(blockedPids);
        await t1Trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [advisoryKey]);
      });

      await waitDirLocked;
      const t2Promise = (async () => {
        exclStarted();
        return applyEntraContactExclusionWithDb(db, {
          tenantId,
          managedTenantId: null,
          transition: {
            kind: 'exclusion',
            identity: { entraTenantId: dir.entraTenantId, entraObjectId },
            targetClientId: clientA,
            targetMappingId: mappingA.mappingId,
            targetMappingRevision: mappingA.revision,
            priorOwner: {
              linkId,
              contactNameId: contactAId,
              clientId: clientA,
              entraTenantId: dir.entraTenantId,
              entraObjectId,
              isActive: true,
              linkStatus: 'active',
            },
            unassignedReason: 'excluded',
            exclusionReason: 'guest_user',
            priorMappingDeactivatePolicy: false,
            deactivateExcludedContacts: false,
            user: buildSnapshotUser(dir.entraTenantId, entraObjectId, 'null-mt@excl-null-mt.test', {
              userType: 'Guest',
            }),
          },
        });
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('fulfilled');
      expect(
        (t2Settled as PromiseFulfilledResult<Awaited<ReturnType<typeof applyEntraContactExclusionWithDb>>>).value
      ).toMatchObject({
        action: 'retained_discrepancy',
        discrepancyAction: 'inserted',
      });
    }

    // --- (c) Departure transition acquires stages 1–2 before stage 3 against directory-first writer ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('dep-stage1-race', [
        'Dep Stage1 Client',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Dep Stage1 Dir',
        primaryDomain: 'dep-stage1.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      const entraObjectId = 'obj-dep-stage1-race';
      const { contactNameId: contactAId, linkId } = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
        fullName: 'Departing Contact',
        email: 'depart@dep-stage1.test',
      });

      let dirLocked!: () => void;
      const waitDirLocked = new Promise<void>((resolve) => {
        dirLocked = resolve;
      });
      let depStarted!: () => void;
      const waitDepStarted = new Promise<void>((resolve) => {
        depStarted = resolve;
      });

      const advisoryKey = buildEntraIdentityAdvisoryLockKey({
        tenantId,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
      });

      const t1Promise = db.transaction(async (t1Trx) => {
        const holderPid = await getBackendPid(t1Trx);
        await t1Trx('entra_managed_tenants')
          .where({ tenant: tenantId, managed_tenant_id: dir.managedTenantId })
          .forUpdate()
          .first();
        dirLocked();
        await waitDepStarted;
        const blockedPids = await waitForBlockedContender(db, holderPid);
        await assertNoAdvisoryLockHeld(blockedPids);
        await t1Trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [advisoryKey]);
      });

      await waitDirLocked;
      const t2Promise = (async () => {
        depStarted();
        return applyEntraContactDepartureWithDb(db, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          clientId: clientA,
          markInactiveWhenDisabled: true,
          transition: {
            kind: 'departure',
            identity: { entraTenantId: dir.entraTenantId, entraObjectId },
            departureReason: 'disabled',
            targetClientId: clientA,
            targetMappingId: mappingA.mappingId,
            targetMappingRevision: mappingA.revision,
            priorOwner: {
              linkId,
              contactNameId: contactAId,
              clientId: clientA,
              entraTenantId: dir.entraTenantId,
              entraObjectId,
              isActive: true,
              linkStatus: 'active',
            },
            user: buildSnapshotUser(dir.entraTenantId, entraObjectId, 'depart@dep-stage1.test', {
              accountEnabled: false,
            }),
          },
        });
      })();

      const [t1Settled, t2Settled] = await Promise.allSettled([t1Promise, t2Promise]);
      expect(t1Settled.status).toBe('fulfilled');
      expect(t2Settled.status).toBe('fulfilled');
      expect(
        (t2Settled as PromiseFulfilledResult<Awaited<ReturnType<typeof applyEntraContactDepartureWithDb>>>).value
      ).toMatchObject({
        action: 'deactivated',
        deactivated: true,
        linkId,
        contactNameId: contactAId,
      });

      expect(
        await db('contacts')
          .where({ tenant: tenantId, contact_name_id: contactAId })
          .first('is_inactive', 'entra_sync_status_reason')
      ).toEqual({
        is_inactive: true,
        entra_sync_status_reason: 'disabled_upstream',
      });
    }

    // --- (d) Concurrent first retained-exclusion INSERT vs real unmapEntraMappingWithDb: zero 40P01 deadlock ---
    {
      const { tenantId, userId, clientIds } = await seedTenant('excl-unmap-live-race', [
        'Excl Unmap Client',
      ]);
      const [clientA] = clientIds;
      const dir = await seedManagedTenant(tenantId, {
        displayName: 'Excl Unmap Dir',
        primaryDomain: 'excl-unmap.test',
      });
      const confirmed = await confirmEntraMappingsWithDb(db, {
        tenant: tenantId,
        userId,
        mappings: [{ managedTenantId: dir.managedTenantId, clientId: clientA, mappingState: 'mapped' }],
      });
      const mappingA = confirmed.mappings![0];

      const entraObjectId = 'obj-excl-unmap-live-race';
      const { contactNameId: contactAId, linkId } = await seedLinkedContact({
        tenantId,
        clientId: clientA,
        entraTenantId: dir.entraTenantId,
        entraObjectId,
        fullName: 'Excl Unmap Contact',
        email: 'live@excl-unmap.test',
      });

      const [exclSettled, unmapSettled] = await Promise.allSettled([
        applyEntraContactExclusionWithDb(db, {
          tenantId,
          managedTenantId: dir.managedTenantId,
          transition: {
            kind: 'exclusion',
            identity: { entraTenantId: dir.entraTenantId, entraObjectId },
            targetClientId: clientA,
            targetMappingId: mappingA.mappingId,
            targetMappingRevision: mappingA.revision,
            priorOwner: {
              linkId,
              contactNameId: contactAId,
              clientId: clientA,
              entraTenantId: dir.entraTenantId,
              entraObjectId,
              isActive: true,
              linkStatus: 'active',
            },
            unassignedReason: 'excluded',
            exclusionReason: 'guest_user',
            priorMappingDeactivatePolicy: false,
            deactivateExcludedContacts: false,
            user: buildSnapshotUser(dir.entraTenantId, entraObjectId, 'live@excl-unmap.test', {
              userType: 'Guest',
            }),
          },
        }),
        unmapEntraMappingWithDb(db, {
          tenant: tenantId,
          userId,
          mappingId: mappingA.mappingId,
          expectedRevision: mappingA.revision,
          linkReconciliation: 'deactivate_links_and_contacts',
        }),
      ]);

      for (const settled of [exclSettled, unmapSettled]) {
        if (settled.status === 'rejected') {
          expect((settled.reason as { code?: string })?.code).not.toBe('40P01');
        }
      }
      expect(exclSettled.status).toBe('fulfilled');
      expect(unmapSettled.status).toBe('fulfilled');

      // After both commit cleanly in serialized order, zero active links and zero open
      // retained-exclusion queue rows remain on the unmapped client.
      expect(
        await db('entra_contact_links').where({
          tenant: tenantId,
          client_id: clientA,
          is_active: true,
        })
      ).toHaveLength(0);
      expect(
        await db('entra_contact_reconciliation_queue')
          .where({
            tenant: tenantId,
            client_id: clientA,
            entra_object_id: entraObjectId,
            status: 'open',
          })
      ).toHaveLength(0);
    }
  });
});
