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
  clearResolvedEntraOwnershipConflictsWithDb,
  listOpenEntraReconciliationQueue,
  queueEntraOwnershipConflictWithDb,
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
      groups: {
        status: 'known',
        pages: 1,
        groups: [
          {
            id: 'grp-overlap',
            displayName: 'Beta Overlap Group',
            securityEnabled: true,
            groupTypes: [],
            kind: 'security',
          },
        ],
      },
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

    // S15 (F041): Grouped directory preview exposes both clients with readable names,
    // competing client names, group display names, and prior owner without writing anything.
    expect(preflightA.directoryPreview.isSharedDirectory).toBe(true);
    expect(preflightA.directoryPreview.clients.map((c) => c.clientName)).toEqual([
      'Client Alpha',
      'Client Beta',
    ]);
    const betaPreviewGroup = preflightA.directoryPreview.clients.find((c) => c.clientId === clientB);
    expect(betaPreviewGroup?.joins.count).toBe(1);
    expect(betaPreviewGroup?.joins.samples[0]).toMatchObject({
      entraObjectId: 'obj-bob',
      action: 'create',
    });
    expect(preflightA.directoryPreview.ownershipConflicts.count).toBe(1);
    expect(preflightA.directoryPreview.ownershipConflicts.samples[0]).toMatchObject({
      entraObjectId: 'obj-alice',
      priorOwnerClientId: clientA,
      priorOwnerClientName: 'Client Alpha',
      competingOwners: expect.arrayContaining([
        expect.objectContaining({
          clientId: clientA,
          clientName: 'Client Alpha',
          matchedCriteria: expect.objectContaining({ mailDomains: ['shared.test'] }),
        }),
        expect.objectContaining({
          clientId: clientB,
          clientName: 'Client Beta',
          matchedCriteria: expect.objectContaining({
            groups: [{ id: 'grp-overlap', displayName: 'Beta Overlap Group' }],
          }),
        }),
      ]),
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

    // S15 (F042): Read-side queue reader enriches conflict rows with readable directory name,
    // prior owner client name, competing client names, and group display names.
    const enrichedOpenQueue = await listOpenEntraReconciliationQueue(tenantId, 50);
    expect(enrichedOpenQueue).toHaveLength(1);
    expect(enrichedOpenQueue[0]).toMatchObject({
      queueItemId: queueAfterOverlap[0].queue_item_id,
      reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
      directoryDisplayName: 'Shared Corp T009',
      priorOwner: {
        clientId: clientA,
        clientName: 'Client Alpha',
        isActive: true,
      },
      competingOwners: expect.arrayContaining([
        expect.objectContaining({
          clientId: clientA,
          clientName: 'Client Alpha',
          matchedCriteria: expect.objectContaining({ mailDomains: ['shared.test'] }),
        }),
        expect.objectContaining({
          clientId: clientB,
          clientName: 'Client Beta',
          matchedCriteria: expect.objectContaining({
            groups: [{ id: 'grp-overlap', displayName: 'Beta Overlap Group' }],
          }),
        }),
      ]),
    });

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
    expect(await listOpenEntraReconciliationQueue(tenantId, 50)).toEqual([]);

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

  it('T009 concurrent ownership-conflict race: parallel sync runs upsert atomically into one open row, leave multiple_email_matches untouched, and allow re-insert after resolution', async () => {
    // 1. Verify the Citus-safe partial unique index exists with tenant leading and exact predicate.
    const indexResult = await db.raw(
      `
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'entra_contact_reconciliation_queue'
          AND indexname = 'ux_entra_reconciliation_queue_open_ownership_conflict'
      `
    );
    expect(indexResult.rows).toHaveLength(1);
    const indexDef = String(indexResult.rows[0].indexdef);
    expect(indexDef).toContain('CREATE UNIQUE INDEX');
    expect(indexDef).toContain('(tenant, managed_tenant_id, entra_tenant_id, entra_object_id)');
    expect(indexDef).toContain("status = 'open'");
    expect(indexDef).toContain('client_id IS NULL');
    expect(indexDef).toContain('managed_tenant_id IS NOT NULL');
    expect(indexDef).toContain("payload ->> 'reason'");
    expect(indexDef).toContain("'ownership_conflict'");

    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-race-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();
    const clientB = randomUUID();
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const connectionId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S6 Race MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s6-race.test`,
    });
    await db('clients').insert([
      { tenant: tenantId, client_id: clientA, client_name: 'Race Client A' },
      { tenant: tenantId, client_id: clientB, client_name: 'Race Client B' },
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
      display_name: 'Shared Corp Race',
    });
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
          emailDomains: ['race.test'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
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
          groupIds: ['grp-race'],
          emailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
      },
    ]);

    // Pre-existing client-scoped multiple_email_matches open row for the SAME identity.
    const clientEmailQueueItemId = randomUUID();
    await db('entra_contact_reconciliation_queue').insert({
      tenant: tenantId,
      queue_item_id: clientEmailQueueItemId,
      managed_tenant_id: managedTenantId,
      client_id: clientA,
      entra_tenant_id: entraTenantId,
      entra_object_id: 'obj-race',
      user_principal_name: 'race@race.test',
      display_name: 'Race User',
      email: 'race@race.test',
      candidate_contacts: JSON.stringify([{ contactNameId: randomUUID() }]),
      status: 'open',
      payload: JSON.stringify({ reason: 'multiple_email_matches' }),
    });

    const competingOwners = [
      {
        mappingId: mappingA,
        clientId: clientA,
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: [],
          mailDomains: ['race.test'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
      },
      {
        mappingId: mappingB,
        clientId: clientB,
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: ['grp-race'],
          mailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
      },
    ];

    // 2. Fire 6 overlapping concurrent queueEntraOwnershipConflictWithDb calls over the real PG pool,
    //    mixing casing and surrounding whitespace on entraTenantId / entraObjectId to verify canonicalization.
    const concurrency = 6;
    const tenantIdVariants = [
      entraTenantId,
      entraTenantId.toUpperCase(),
      `\t\r\n${entraTenantId.toUpperCase()}\u00A0\t`,
      entraTenantId,
      ` \n${entraTenantId}\r\n `,
      entraTenantId.toUpperCase(),
    ];
    const objectIdVariants = [
      'obj-race',
      'OBJ-RACE',
      '\t\nObj-Race\r\n',
      'obj-race',
      '\u00A0 OBJ-race\t',
      'Obj-RACE',
    ];
    const directRaceResults = await Promise.all(
      Array.from({ length: concurrency }, (_, idx) =>
        queueEntraOwnershipConflictWithDb(db, {
          tenantId,
          managedTenantId,
          entraTenantId: tenantIdVariants[idx],
          entraObjectId: objectIdVariants[idx],
          userPrincipalName: 'race@race.test',
          displayName: `Race User v${idx + 1}`,
          email: 'race@race.test',
          competingOwners,
          priorOwner: null,
          snapshotId: `snap-race-${idx + 1}`,
          snapshotRevision: `snap_v1_race_${idx + 1}`,
        })
      )
    );

    const directInserted = directRaceResults.filter((r) => r.action === 'inserted');
    const directUpdated = directRaceResults.filter((r) => r.action === 'updated');
    expect(directInserted).toHaveLength(1);
    expect(directUpdated).toHaveLength(concurrency - 1);

    const uniqueQueueIds = new Set(directRaceResults.map((r) => r.queueItemId));
    expect(uniqueQueueIds.size).toBe(1);
    const canonicalQueueItemId = directRaceResults[0].queueItemId;

    // Exactly ONE open ownership_conflict row exists for obj-race.
    const openConflictRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        managed_tenant_id: managedTenantId,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-race',
        status: 'open',
      })
      .whereNull('client_id');
    expect(openConflictRows).toHaveLength(1);
    expect(openConflictRows[0].queue_item_id).toBe(canonicalQueueItemId);
    expect(openConflictRows[0].payload).toMatchObject({
      reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
    });

    // Pre-existing client-scoped multiple_email_matches row remains untouched and distinct.
    const clientEmailRow = await db('entra_contact_reconciliation_queue')
      .where({ tenant: tenantId, queue_item_id: clientEmailQueueItemId })
      .first();
    expect(clientEmailRow).toMatchObject({
      queue_item_id: clientEmailQueueItemId,
      client_id: clientA,
      status: 'open',
      payload: { reason: 'multiple_email_matches' },
    });

    // 3. Also verify concurrent reconcilePlannedDirectoryConflictsWithDb invocations racing on a fresh identity.
    const planRaceUser = buildSnapshotUser(entraTenantId, 'obj-race-plan', 'plan-race@race.test', {
      displayName: 'Plan Race User',
    });
    const planRaceSnapshot = buildSnapshot(managedTenantId, entraTenantId, [planRaceUser], {
      requestedGroupIds: ['grp-race'],
      groupMemberships: {
        'grp-race': {
          status: 'known',
          groupId: 'grp-race',
          memberObjectIds: ['obj-race-plan'],
          pages: 1,
        },
      },
    });
    const planned = await planManagedDirectorySyncWithDb(db, {
      tenantId,
      managedTenantId,
      snapshot: planRaceSnapshot,
    });
    if (!planned) {
      throw new Error('Expected planned directory sync result for concurrent reconcile test');
    }

    const reconcileRaceResults = await Promise.all(
      Array.from({ length: concurrency }, () =>
        reconcilePlannedDirectoryConflictsWithDb(db, planned.plan, { dryRun: false })
      )
    );
    expect(reconcileRaceResults.reduce((sum, r) => sum + r.inserted, 0)).toBe(1);
    expect(reconcileRaceResults.reduce((sum, r) => sum + r.updated, 0)).toBe(concurrency - 1);
    expect(new Set(reconcileRaceResults.flatMap((r) => r.queueItemIds)).size).toBe(1);

    const openPlanConflictRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        managed_tenant_id: managedTenantId,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-race-plan',
        status: 'open',
      })
      .whereNull('client_id');
    expect(openPlanConflictRows).toHaveLength(1);

    // 4. After resolving the open ownership-conflict row (even with mixed-case/padded IDs),
    //    a subsequent conflict cleanly inserts a new open row.
    const cleared = await clearResolvedEntraOwnershipConflictsWithDb(db, {
      tenantId,
      managedTenantId,
      entraTenantId: `  ${entraTenantId.toUpperCase()}  `,
      resolvedIdentities: [{ entraObjectId: '  OBJ-RACE  ', outcome: 'owned' }],
      snapshotId: 'snap-resolved',
      snapshotRevision: 'snap_v1_resolved',
    });
    expect(cleared).toEqual({ resolved: 1, queueItemIds: [canonicalQueueItemId] });

    const reopened = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId,
      entraTenantId,
      entraObjectId: 'obj-race',
      userPrincipalName: 'race@race.test',
      displayName: 'Race User Reopened',
      email: 'race@race.test',
      competingOwners,
      priorOwner: null,
      snapshotId: 'snap-reopened',
      snapshotRevision: 'snap_v1_reopened',
    });
    expect(reopened.action).toBe('inserted');
    expect(reopened.queueItemId).not.toBe(canonicalQueueItemId);

    const allObjRaceConflictRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        managed_tenant_id: managedTenantId,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-race',
      })
      .whereNull('client_id')
      .orderBy('created_at', 'asc');
    expect(allObjRaceConflictRows).toHaveLength(2);
    expect(allObjRaceConflictRows.map((r: any) => r.status).sort()).toEqual(['open', 'resolved']);
    expect(
      allObjRaceConflictRows.find((r: any) => r.queue_item_id === canonicalQueueItemId)?.status
    ).toBe('resolved');
    expect(
      allObjRaceConflictRows.find((r: any) => r.queue_item_id === reopened.queueItemId)?.status
    ).toBe('open');
  }, HOOK_TIMEOUT);

  it('migration 20261221210000_entra_ownership_conflict_unique_index cleanly rolls down, deduplicates pre-existing open conflicts on up, and is idempotent on re-up', async () => {
    const migration = require(
      path.join(
        repoRoot,
        'ee',
        'server',
        'migrations',
        '20261221210000_entra_ownership_conflict_unique_index.cjs'
      )
    ) as {
      up: (knex: Knex) => Promise<void>;
      down: (knex: Knex) => Promise<void>;
    };

    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-mig-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S6 Migration MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s6-mig.test`,
    });
    await db('clients').insert({
      tenant: tenantId,
      client_id: clientA,
      client_name: 'Migration Client A',
    });
    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: 'Migration Shared Corp',
    });

    // Drop the index via down() so we can seed legacy duplicate open rows.
    await migration.down(db);
    const afterDown = await db.raw(
      `
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'entra_contact_reconciliation_queue'
          AND indexname = 'ux_entra_reconciliation_queue_open_ownership_conflict'
      `
    );
    expect(afterDown.rows).toHaveLength(0);

    const oldestId = randomUUID();
    const middleId = randomUUID();
    const unicodeWhitespaceDupId = randomUUID();
    const newestId = randomUUID();
    const clientScopedId = randomUUID();
    const resolvedHistoryId = randomUUID();

    await db('entra_contact_reconciliation_queue').insert([
      {
        tenant: tenantId,
        queue_item_id: oldestId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-dup',
        status: 'open',
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 1 }),
        created_at: new Date('2026-12-20T10:00:00.000Z'),
        updated_at: new Date('2026-12-20T10:00:00.000Z'),
      },
      {
        tenant: tenantId,
        queue_item_id: middleId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: `\t\n  ${entraTenantId.toUpperCase()}\r\n`,
        entra_object_id: '\t OBJ-DUP\u00A0\r\n',
        status: 'open',
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 2 }),
        created_at: new Date('2026-12-20T11:00:00.000Z'),
        updated_at: new Date('2026-12-20T11:00:00.000Z'),
      },
      {
        tenant: tenantId,
        queue_item_id: unicodeWhitespaceDupId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: `\u00A0\t${entraTenantId}\r\n`,
        entra_object_id: '\r\n\tObj-Dup\u00A0',
        status: 'open',
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 2.5 }),
        created_at: new Date('2026-12-20T11:30:00.000Z'),
        updated_at: new Date('2026-12-20T11:30:00.000Z'),
      },
      {
        tenant: tenantId,
        queue_item_id: newestId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: `\t\r\n${entraTenantId.toUpperCase()}\u00A0\t`,
        entra_object_id: '\t\nOBJ-DUP\r\n',
        status: 'open',
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 3 }),
        created_at: new Date('2026-12-20T12:00:00.000Z'),
        updated_at: new Date('2026-12-20T12:00:00.000Z'),
      },
      {
        tenant: tenantId,
        queue_item_id: clientScopedId,
        managed_tenant_id: managedTenantId,
        client_id: clientA,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-dup',
        status: 'open',
        payload: JSON.stringify({ reason: 'multiple_email_matches' }),
        created_at: new Date('2026-12-20T10:30:00.000Z'),
        updated_at: new Date('2026-12-20T10:30:00.000Z'),
      },
      {
        tenant: tenantId,
        queue_item_id: resolvedHistoryId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-dup',
        status: 'resolved',
        resolution_action: ENTRA_OWNERSHIP_RESOLVED_ACTION,
        resolved_at: new Date('2026-12-19T10:00:00.000Z'),
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 0 }),
        created_at: new Date('2026-12-19T09:00:00.000Z'),
        updated_at: new Date('2026-12-19T10:00:00.000Z'),
      },
    ]);

    // Run up() once to deduplicate and rebuild the partial unique index, then re-run up() to confirm idempotency.
    await migration.up(db);
    await migration.up(db);

    const afterUp = await db.raw(
      `
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'entra_contact_reconciliation_queue'
          AND indexname = 'ux_entra_reconciliation_queue_open_ownership_conflict'
      `
    );
    expect(afterUp.rows).toHaveLength(1);

    const rowsAfter = await db('entra_contact_reconciliation_queue').where({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
    });
    const byId = new Map(rowsAfter.map((r: any) => [r.queue_item_id, r]));

    expect(byId.get(newestId)).toMatchObject({
      status: 'open',
      client_id: null,
      entra_tenant_id: entraTenantId,
      entra_object_id: 'obj-dup',
    });
    expect(byId.get(oldestId)).toMatchObject({
      status: 'dismissed',
      resolution_action: 'deduplicated_conflict',
    });
    expect(byId.get(middleId)).toMatchObject({
      status: 'dismissed',
      resolution_action: 'deduplicated_conflict',
    });
    expect(byId.get(unicodeWhitespaceDupId)).toMatchObject({
      status: 'dismissed',
      resolution_action: 'deduplicated_conflict',
    });
    expect(byId.get(clientScopedId)).toMatchObject({
      status: 'open',
      client_id: clientA,
      payload: { reason: 'multiple_email_matches' },
    });
    expect(byId.get(resolvedHistoryId)).toMatchObject({
      status: 'resolved',
      resolution_action: ENTRA_OWNERSHIP_RESOLVED_ACTION,
    });

    // Subsequent queue writes with canonical or whitespace-padded IDs must upsert into the
    // single surviving canonical row rather than inserting a duplicate open conflict row.
    const competingOwners = [
      {
        mappingId: randomUUID(),
        clientId: clientA,
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: [],
          mailDomains: ['mig.test'],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
      },
    ];

    const canonicalUpsert = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId,
      entraTenantId,
      entraObjectId: 'obj-dup',
      userPrincipalName: 'dup@mig.test',
      displayName: 'Dup User Canonical',
      email: 'dup@mig.test',
      competingOwners,
      priorOwner: null,
      snapshotId: 'snap-mig-canonical',
      snapshotRevision: 'snap_v1_mig_canonical',
    });
    expect(canonicalUpsert).toEqual({
      queueItemId: newestId,
      action: 'updated',
    });

    const paddedUpsert = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId,
      entraTenantId: `\t\r\n${entraTenantId.toUpperCase()}\u00A0`,
      entraObjectId: '\r\n\tOBJ-DUP\u00A0\t',
      userPrincipalName: 'dup@mig.test',
      displayName: 'Dup User Padded',
      email: 'dup@mig.test',
      competingOwners,
      priorOwner: null,
      snapshotId: 'snap-mig-padded',
      snapshotRevision: 'snap_v1_mig_padded',
    });
    expect(paddedUpsert).toEqual({
      queueItemId: newestId,
      action: 'updated',
    });

    const survivingOpenRows = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        managed_tenant_id: managedTenantId,
        status: 'open',
      })
      .whereNull('client_id');
    expect(survivingOpenRows).toHaveLength(1);
    expect(survivingOpenRows[0]).toMatchObject({
      queue_item_id: newestId,
      entra_tenant_id: entraTenantId,
      entra_object_id: 'obj-dup',
    });
  }, HOOK_TIMEOUT);

  it('migration 20261221210000_entra_ownership_conflict_unique_index drops and rebuilds a pre-existing invalid concurrent index on retry', async () => {
    const migration = require(
      path.join(
        repoRoot,
        'ee',
        'server',
        'migrations',
        '20261221210000_entra_ownership_conflict_unique_index.cjs'
      )
    ) as {
      up: (knex: Knex) => Promise<void>;
      down: (knex: Knex) => Promise<void>;
    };

    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-inv-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S6 Invalid Index MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s6-inv.test`,
    });
    await db('clients').insert({
      tenant: tenantId,
      client_id: clientA,
      client_name: 'Invalid Index Client A',
    });
    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: 'Invalid Index Shared Corp',
    });

    // Drop the valid index via down() so we can construct a genuine invalid concurrent build remnant.
    await migration.down(db);

    const olderDupId = randomUUID();
    const survivingId = randomUUID();
    await db('entra_contact_reconciliation_queue').insert([
      {
        tenant: tenantId,
        queue_item_id: olderDupId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-invalid-idx',
        status: 'open',
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 1 }),
        created_at: new Date('2026-12-20T09:00:00.000Z'),
        updated_at: new Date('2026-12-20T09:00:00.000Z'),
      },
      {
        tenant: tenantId,
        queue_item_id: survivingId,
        managed_tenant_id: managedTenantId,
        client_id: null,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-invalid-idx',
        status: 'open',
        payload: JSON.stringify({ reason: ENTRA_OWNERSHIP_CONFLICT_REASON, version: 2 }),
        created_at: new Date('2026-12-20T10:00:00.000Z'),
        updated_at: new Date('2026-12-20T10:00:00.000Z'),
      },
    ]);

    // Trigger a failed CREATE UNIQUE INDEX CONCURRENTLY to leave an invalid index in pg_index.
    let concurrentBuildError: { code?: string; message?: string } | null = null;
    try {
      await db.raw(`
        CREATE UNIQUE INDEX CONCURRENTLY ux_entra_reconciliation_queue_open_ownership_conflict
        ON entra_contact_reconciliation_queue (tenant, managed_tenant_id, entra_tenant_id, entra_object_id)
        WHERE status = 'open'
          AND client_id IS NULL
          AND managed_tenant_id IS NOT NULL
          AND (payload->>'reason') = 'ownership_conflict'
      `);
    } catch (err) {
      concurrentBuildError = err as { code?: string; message?: string };
    }
    expect(concurrentBuildError).not.toBeNull();
    expect(concurrentBuildError?.code).toBe('23505');

    const invalidIndexState = await db.raw(
      `
        SELECT i.indisvalid, i.indisunique
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.entra_contact_reconciliation_queue'::regclass
          AND c.relname = 'ux_entra_reconciliation_queue_open_ownership_conflict'
      `
    );
    expect(invalidIndexState.rows).toHaveLength(1);
    expect(invalidIndexState.rows[0].indisvalid).toBe(false);

    // Retry migration.up(db): it must deduplicate, drop the invalid index, rebuild it cleanly,
    // and verify pg_index.indisvalid === true.
    await migration.up(db);

    const repairedIndexState = await db.raw(
      `
        SELECT i.indisvalid, i.indisunique, pg_get_indexdef(i.indexrelid) AS indexdef
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.entra_contact_reconciliation_queue'::regclass
          AND c.relname = 'ux_entra_reconciliation_queue_open_ownership_conflict'
      `
    );
    expect(repairedIndexState.rows).toHaveLength(1);
    expect(repairedIndexState.rows[0].indisvalid).toBe(true);
    expect(repairedIndexState.rows[0].indisunique).toBe(true);
    expect(String(repairedIndexState.rows[0].indexdef)).toContain(
      'CREATE UNIQUE INDEX ux_entra_reconciliation_queue_open_ownership_conflict'
    );
    expect(String(repairedIndexState.rows[0].indexdef)).toContain(
      '(tenant, managed_tenant_id, entra_tenant_id, entra_object_id)'
    );
    expect(String(repairedIndexState.rows[0].indexdef)).toContain("status = 'open'");
    expect(String(repairedIndexState.rows[0].indexdef)).toContain('client_id IS NULL');
    expect(String(repairedIndexState.rows[0].indexdef)).toContain('managed_tenant_id IS NOT NULL');
    expect(String(repairedIndexState.rows[0].indexdef)).toContain('ownership_conflict');

    const rowsAfterRepair = await db('entra_contact_reconciliation_queue').where({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
    });
    const byId = new Map(rowsAfterRepair.map((r: any) => [r.queue_item_id, r]));
    expect(byId.get(olderDupId)).toMatchObject({
      status: 'dismissed',
      resolution_action: 'deduplicated_conflict',
    });
    expect(byId.get(survivingId)).toMatchObject({
      status: 'open',
      entra_tenant_id: entraTenantId,
      entra_object_id: 'obj-invalid-idx',
    });

    // Verify ON CONFLICT uses the rebuilt valid unique index without creating a duplicate open row.
    const upsertedAfterRepair = await queueEntraOwnershipConflictWithDb(db, {
      tenantId,
      managedTenantId,
      entraTenantId,
      entraObjectId: 'obj-invalid-idx',
      userPrincipalName: 'invalid-idx@inv.test',
      displayName: 'Repaired Index User',
      email: 'invalid-idx@inv.test',
      competingOwners: [
        {
          mappingId: randomUUID(),
          clientId: clientA,
          matchedCriteria: {
            legacyUnrestricted: false,
            groupIds: [],
            mailDomains: ['inv.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
        },
      ],
      priorOwner: null,
      snapshotId: 'snap-repaired-idx',
      snapshotRevision: 'snap_v1_repaired_idx',
    });
    expect(upsertedAfterRepair).toEqual({
      queueItemId: survivingId,
      action: 'updated',
    });

    const openRowsAfterUpsert = await db('entra_contact_reconciliation_queue')
      .where({
        tenant: tenantId,
        managed_tenant_id: managedTenantId,
        entra_tenant_id: entraTenantId,
        entra_object_id: 'obj-invalid-idx',
        status: 'open',
      })
      .whereNull('client_id');
    expect(openRowsAfterUpsert).toHaveLength(1);
    expect(openRowsAfterUpsert[0].queue_item_id).toBe(survivingId);
  }, HOOK_TIMEOUT);
});
