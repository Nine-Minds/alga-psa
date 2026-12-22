/**
 * PostgreSQL integration tests for Slice S6 ("Every sync path plans from one ownership decision"):
 *   Covers plan pl-f9418610 features F021, F029 and test T009 on an isolated throwaway
 *   PostgreSQL database with full CE + EE migrations (including S1).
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
  activeSnapshot: null as any,
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: () => ({
    connectionType: 'direct',
    collectDirectorySnapshot: async () => state.activeSnapshot,
    listSecurityGroupMemberIds: async () => new Set<string>(),
  }),
}));

import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { upsertEntraContactLinkActive } from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import { runEntraPreflight } from '@ee/lib/integrations/entra/sync/preflightService';
import {
  planManagedDirectorySyncWithDb,
  reconcilePlannedDirectoryConflictsWithDb,
} from '@ee/lib/integrations/entra/sync/syncPlanner';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  ENTRA_OWNERSHIP_RESOLVED_ACTION,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import type {
  EntraDirectorySnapshot,
  EntraDirectorySnapshotUser,
} from '@ee/lib/integrations/entra/snapshot/types';
import { recordSyncTenantResultWithDb } from '../../../../temporal-workflows/src/activities/entra-sync-activities';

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

describe('Entra shared directory sync planning & overlap hold (S6 — T009, F021, F029)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    dbName = `alga_entra_s6_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

  async function runDirectorySyncForAllSiblings(params: {
    tenantId: string;
    managedTenantId: string;
    snapshot: EntraDirectorySnapshot;
  }) {
    const planned = await planManagedDirectorySyncWithDb(db, {
      tenantId: params.tenantId,
      managedTenantId: params.managedTenantId,
      snapshot: params.snapshot,
    });
    if (!planned) {
      throw new Error('Expected planned managed directory sync result');
    }

    const queueSummary = await reconcilePlannedDirectoryConflictsWithDb(db, planned.plan, {
      dryRun: false,
    });

    const resultsByClient: Record<string, Awaited<ReturnType<typeof executeEntraSync>>> = {};
    for (const slice of planned.plan.clientSlices) {
      resultsByClient[slice.mapping.clientId] = await executeEntraSync({
        tenantId: params.tenantId,
        clientId: slice.mapping.clientId,
        managedTenantId: params.managedTenantId,
        mappingId: slice.mapping.mappingId,
        expectedMappingRevision: slice.mapping.revision,
        users: slice.users,
        fieldSyncConfig: planned.context.fieldSyncConfig,
        dryRun: false,
        disabledIdentities: slice.disabledIdentities,
        deletedIdentities: slice.deletedIdentities,
        excludedIdentities: slice.excludedIdentities,
        deactivateExcludedContacts: slice.deactivateExcludedContacts,
        heldConflicts: slice.heldConflicts,
        deferredIdentities: slice.deferredIdentities,
        enabledSourceUserCount: planned.plan.enabledSourceUserCount,
        directoryEligibleUserCount: planned.plan.directoryEligibleUserCount,
        entraTenantId: planned.plan.entraTenantId,
      });
    }

    return { planned, queueSummary, resultsByClient };
  }

  it('T009: preview overlap writes nothing; repeated real runs deduplicate one conflict queue row with no link changes; incomplete read defers without clearing; corrected rules clear and converge', async () => {
    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-t009-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();
    const clientB = randomUUID();
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const connectionId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S6 T009 MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s6.test`,
    });
    await db('clients').insert([
      { tenant: tenantId, client_id: clientA, client_name: 'Client Alpha' },
      { tenant: tenantId, client_id: clientB, client_name: 'Client Beta' },
    ]);
    await db('entra_partner_connections').insert({
      tenant: tenantId,
      connection_id: connectionId,
      connection_type: 'direct',
      status: 'connected',
      is_active: true,
    });
    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: 'Shared Corp T009',
    });

    // Overlapping rules: BOTH clientA (emailDomains: ['shared.test']) and clientB (groupIds: ['grp-overlap']) match Alice!
    await db('entra_client_tenant_mappings').insert([
      {
        tenant: tenantId,
        mapping_id: mappingA,
        managed_tenant_id: managedTenantId,
        client_id: clientA,
        mapping_state: 'mapped',
        is_active: true,
        revision: 1,
        partition_criteria: JSON.stringify({
          version: 1,
          groupIds: [],
          emailDomains: ['shared.test'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
        deactivate_excluded_contacts: false,
      },
      {
        tenant: tenantId,
        mapping_id: mappingB,
        managed_tenant_id: managedTenantId,
        client_id: clientB,
        mapping_state: 'mapped',
        is_active: true,
        revision: 1,
        partition_criteria: JSON.stringify({
          version: 1,
          groupIds: ['grp-overlap'],
          emailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
        deactivate_excluded_contacts: true,
      },
    ]);

    // Seed prior canonical owner link for Alice in clientA.
    const aliceContact = await db.transaction((trx) =>
      ContactModel.createContact(
        {
          full_name: 'Prior Owner Alice',
          email: 'alice@shared.test',
          client_id: clientA,
        },
        tenantId,
        trx
      )
    );
    const aliceUser = buildSnapshotUser(entraTenantId, 'obj-alice', 'alice@shared.test', {
      displayName: 'Alice Overlap',
    });
    const bobUser = buildSnapshotUser(entraTenantId, 'obj-bob', 'bob@beta.test', {
      displayName: 'Bob Beta',
    });

    await db.transaction((trx) =>
      upsertEntraContactLinkActive(trx, {
        tenantId,
        clientId: clientA,
        contactNameId: String(aliceContact.contact_name_id),
        user: aliceUser,
        managedTenantId,
        mappingId: mappingA,
        expectedMappingRevision: 1,
      })
    );

    const overlapSnapshot = buildSnapshot(managedTenantId, entraTenantId, [aliceUser, bobUser], {
      requestedGroupIds: ['grp-overlap'],
      groupMemberships: {
        'grp-overlap': {
          status: 'known',
          groupId: 'grp-overlap',
          memberObjectIds: ['obj-alice', 'obj-bob'],
          pages: 1,
        },
      },
    });
    state.activeSnapshot = overlapSnapshot;

    // -------------------------------------------------------------------------
    // 1. Capture DB state BEFORE preview (dry run)
    // -------------------------------------------------------------------------
    const readDomainTables = async () => ({
      contacts: await db('contacts').where({ tenant: tenantId }).orderBy('contact_name_id'),
      links: await db('entra_contact_links').where({ tenant: tenantId }).orderBy('link_id'),
      queue: await db('entra_contact_reconciliation_queue')
        .where({ tenant: tenantId })
        .orderBy('queue_item_id'),
    });

    const beforePreview = await readDomainTables();

    const preflightA = await runEntraPreflight({
      tenantId,
      managedTenantId,
      clientId: clientA,
    });
    expect(preflightA.counters.ambiguous).toBe(1);
    const needsDecisionBucket = preflightA.buckets.find((b) => b.bucket === 'needs_decision');
    expect(needsDecisionBucket?.count).toBe(1);
    expect(needsDecisionBucket?.samples[0]).toMatchObject({
      entraObjectId: 'obj-alice',
      reason: 'ownership_conflict',
    });

    // Compare DB state BEFORE and AFTER preview — ZERO domain/queue writes!
    const afterPreview = await readDomainTables();
    expect(afterPreview).toEqual(beforePreview);

    // -------------------------------------------------------------------------
    // 2. Run REAL sync TWICE with overlapping rules
    // -------------------------------------------------------------------------
    const run1 = await runDirectorySyncForAllSiblings({
      tenantId,
      managedTenantId,
      snapshot: overlapSnapshot,
    });
    const run2 = await runDirectorySyncForAllSiblings({
      tenantId,
      managedTenantId,
      snapshot: overlapSnapshot,
    });

    expect(run1.queueSummary).toMatchObject({ inserted: 1, updated: 0, resolved: 0 });
    expect(run2.queueSummary).toMatchObject({ inserted: 0, updated: 1, resolved: 0 });

    // Alice's prior link in clientA is completely untouched; zero link changes; zero provisioning for Alice in clientB.
    const linksAfterOverlap = await db('entra_contact_links')
      .where({ tenant: tenantId, entra_tenant_id: entraTenantId })
      .orderBy('entra_object_id');
    const aliceLinkAfterOverlap = linksAfterOverlap.find(
      (l: any) => l.entra_object_id === 'obj-alice'
    );
    expect(aliceLinkAfterOverlap).toMatchObject({
      client_id: clientA,
      contact_name_id: aliceContact.contact_name_id,
      is_active: true,
      link_status: 'active',
    });

    // Bob (unambiguous in clientB) was provisioned in clientB cleanly.
    const bobLink = linksAfterOverlap.find((l: any) => l.entra_object_id === 'obj-bob');
    expect(bobLink).toMatchObject({
      client_id: clientB,
      is_active: true,
    });
    // Alice was NOT created in clientB.
    const aliceContacts = await db('contacts').where({
      tenant: tenantId,
      email: 'alice@shared.test',
    });
    expect(aliceContacts).toHaveLength(1);
    expect(aliceContacts[0].client_id).toBe(clientA);

    // EXACTLY ONE deduplicated open ownership-conflict queue row recording competing owners & prior owner.
    const queueAfterOverlap = await db('entra_contact_reconciliation_queue').where({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
    });
    expect(queueAfterOverlap).toHaveLength(1);
    expect(queueAfterOverlap[0]).toMatchObject({
      client_id: null,
      entra_tenant_id: entraTenantId,
      entra_object_id: 'obj-alice',
      status: 'open',
      candidate_contacts: [],
    });
    expect(queueAfterOverlap[0].payload).toMatchObject({
      reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
      priorOwner: {
        clientId: clientA,
        contactNameId: aliceContact.contact_name_id,
        isActive: true,
      },
    });
    const competingClientIds = (
      queueAfterOverlap[0].payload.competingOwners as Array<{ clientId: string }>
    )
      .map((o) => o.clientId)
      .sort();
    expect(competingClientIds).toEqual([clientA, clientB].sort());

    // -------------------------------------------------------------------------
    // 3. Incomplete snapshot (missing page & unknown group read): defers with
    //    zero inferred departures, zero link changes, and NEVER clears conflict queue!
    // -------------------------------------------------------------------------
    const incompleteSnapshot = buildSnapshot(managedTenantId, entraTenantId, [], {
      requestedGroupIds: ['grp-overlap'],
      users: {
        status: 'incomplete',
        pages: 1,
        reasons: ['missing_page'],
        items: [],
      },
      groupMemberships: {
        'grp-overlap': {
          status: 'unknown',
          groupId: 'grp-overlap',
          reason: 'group_read_failed',
        },
      },
      complete: false,
      incompleteReasons: ['group_read_failed', 'missing_page'],
    });

    const incompleteRun = await runDirectorySyncForAllSiblings({
      tenantId,
      managedTenantId,
      snapshot: incompleteSnapshot,
    });
    expect(incompleteRun.planned.plan.deferredTransitions.length).toBeGreaterThanOrEqual(2);
    expect(incompleteRun.queueSummary).toMatchObject({ inserted: 0, updated: 0, resolved: 0 });

    const queueAfterIncomplete = await db('entra_contact_reconciliation_queue').where({
      tenant: tenantId,
      queue_item_id: queueAfterOverlap[0].queue_item_id,
    });
    expect(queueAfterIncomplete[0].status).toBe('open');

    const linksAfterIncomplete = await db('entra_contact_links').where({
      tenant: tenantId,
      is_active: true,
    });
    expect(linksAfterIncomplete).toHaveLength(2); // Both Alice and Bob remain active — zero inferred departures!

    // -------------------------------------------------------------------------
    // 4. Correct sibling rules to remove overlap and re-run sync:
    //    conflict queue row clears (resolved) and ownership converges cleanly!
    // -------------------------------------------------------------------------
    await db('entra_client_tenant_mappings')
      .where({ tenant: tenantId, mapping_id: mappingB })
      .update({
        revision: 2,
        partition_criteria: JSON.stringify({
          version: 1,
          groupIds: [],
          emailDomains: ['beta.test'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
      });

    const resolvedSnapshot = buildSnapshot(managedTenantId, entraTenantId, [aliceUser, bobUser]);
    const resolvedRun = await runDirectorySyncForAllSiblings({
      tenantId,
      managedTenantId,
      snapshot: resolvedSnapshot,
    });

    expect(resolvedRun.queueSummary).toMatchObject({ inserted: 0, updated: 0, resolved: 1 });

    const queueAfterResolve = await db('entra_contact_reconciliation_queue')
      .where({ tenant: tenantId, queue_item_id: queueAfterOverlap[0].queue_item_id })
      .first();
    expect(queueAfterResolve).toMatchObject({
      status: 'resolved',
      resolution_action: ENTRA_OWNERSHIP_RESOLVED_ACTION,
    });
    expect(queueAfterResolve.resolved_at).not.toBeNull();
    expect(queueAfterResolve.payload).toMatchObject({
      reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
      resolvedOutcome: 'owned',
    });

    // Alice converged cleanly as same_owner in clientA and Bob in clientB.
    expect(resolvedRun.resultsByClient[clientA].counters).toMatchObject({
      linked: 1,
      ambiguous: 0,
      failed: 0,
    });
    expect(resolvedRun.resultsByClient[clientB].counters).toMatchObject({
      linked: 1,
      ambiguous: 0,
      failed: 0,
    });

    // -------------------------------------------------------------------------
    // 5. Verify sibling run-tenant persistence in entra_sync_run_tenants never
    //    overwrites sibling rows sharing (run_id, managed_tenant_id)
    // -------------------------------------------------------------------------
    const runId = randomUUID();
    await db('entra_sync_runs').insert({
      tenant: tenantId,
      run_id: runId,
      run_type: 'all-tenants',
      status: 'running',
    });

    await recordSyncTenantResultWithDb(db, {
      tenantId,
      runId,
      result: {
        managedTenantId,
        clientId: clientA,
        status: 'completed',
        eligibleUserCount: 2,
        created: 0,
        linked: 1,
        updated: 0,
        ambiguous: 0,
        inactivated: 0,
        skipped: 0,
        failed: 0,
      },
    });
    await recordSyncTenantResultWithDb(db, {
      tenantId,
      runId,
      result: {
        managedTenantId,
        clientId: clientB,
        status: 'completed',
        eligibleUserCount: 2,
        created: 1,
        linked: 0,
        updated: 0,
        ambiguous: 0,
        inactivated: 0,
        skipped: 0,
        failed: 0,
      },
    });

    const runTenantRows = await db('entra_sync_run_tenants')
      .where({ tenant: tenantId, run_id: runId, managed_tenant_id: managedTenantId })
      .orderBy('client_id');
    expect(runTenantRows).toHaveLength(2);
    expect(runTenantRows.map((r: any) => r.client_id).sort()).toEqual([clientA, clientB].sort());

    const managedTenantAfter = await db('entra_managed_tenants')
      .where({ tenant: tenantId, managed_tenant_id: managedTenantId })
      .first(['last_successful_sync_user_count']);
    expect(Number(managedTenantAfter.last_successful_sync_user_count)).toBe(2);
  }, HOOK_TIMEOUT);
});
