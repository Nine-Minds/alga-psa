/**
 * PostgreSQL integration tests for Slice S7 ("Moves, exclusions, leavers, and returns
 * reconcile contacts per client"):
 *   Covers plan pl-f9418610 features F025, F026, F027, F028 and test T012 on an isolated
 *   throwaway PostgreSQL database with full CE + EE migrations (including S7).
 *   Also verifies S7 migration up + down + up cleanliness and two-PSA-tenant isolation.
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
import { executeEntraContactTransferWithDb } from '@ee/lib/integrations/entra/sync/contactTransferCommand';
import {
  applyEntraContactDepartureWithDb,
  applyEntraContactReturnWithDb,
  clearResolvedExcludedDiscrepanciesForPlanWithDb,
  reconcilePlannedDirectoryTransfersWithDb,
} from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import {
  planManagedDirectorySyncWithDb,
  reconcilePlannedDirectoryConflictsWithDb,
} from '@ee/lib/integrations/entra/sync/syncPlanner';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import { runEntraPreflight } from '@ee/lib/integrations/entra/sync/preflightService';
import {
  ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION,
  ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
  dismissEntraQueueItem,
  queueEntraOwnershipConflictWithDb,
  queueExcludedContactRetainedDiscrepancyWithDb,
  resolveEntraQueueToExistingContact,
  resolveEntraQueueToNewContact,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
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

let t012SnapshotClockMs = Date.now();
function nextMonotonicSnapshotIso(): string {
  t012SnapshotClockMs = Math.max(Date.now(), t012SnapshotClockMs + 1);
  return new Date(t012SnapshotClockMs).toISOString();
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
    collectedAt: overrides.collectedAt ?? nextMonotonicSnapshotIso(),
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

describe('Entra contact lifecycle transitions: transfers, exclusions, departures, returns (S7 — T012, F025–F028)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    dbName = `alga_entra_s7_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

  async function seedTwoClientSharedDirectory(options?: {
    entraTenantId?: string;
    tenantDeactivateDefault?: boolean;
    clientADeactivateOverride?: boolean | null;
    clientBDeactivateOverride?: boolean | null;
    fieldSyncConfig?: Record<string, unknown>;
  }) {
    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = options?.entraTenantId ?? `entra-s7-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();
    const clientB = randomUUID();
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const connectionId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S7 MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s7.test`,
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
      display_name: 'Shared Corp S7',
    });
    await db('entra_sync_settings').insert({
      tenant: tenantId,
      settings_id: randomUUID(),
      sync_enabled: true,
      sync_interval_minutes: 1440,
      field_sync_config: JSON.stringify(
        options?.fieldSyncConfig ?? { email: true, displayName: false, role: false }
      ),
      user_filter_config: JSON.stringify({
        memberUsersOnly: true,
        deactivateExcludedContacts: options?.tenantDeactivateDefault ?? true,
      }),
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
          groupIds: ['grp-a'],
          emailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
        deactivate_excluded_contacts:
          options?.clientADeactivateOverride === undefined
            ? null
            : options.clientADeactivateOverride,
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
          groupIds: ['grp-b'],
          emailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        }),
        deactivate_excluded_contacts:
          options?.clientBDeactivateOverride === undefined
            ? null
            : options.clientBDeactivateOverride,
      },
    ]);

    return { tenantId, managedTenantId, entraTenantId, clientA, clientB, mappingA, mappingB };
  }

  async function runDirectorySync(params: {
    tenantId: string;
    managedTenantId: string;
    snapshot: EntraDirectorySnapshot;
    dryRun?: boolean;
  }) {
    const dryRun = Boolean(params.dryRun);
    const planned = await planManagedDirectorySyncWithDb(db, {
      tenantId: params.tenantId,
      managedTenantId: params.managedTenantId,
      snapshot: params.snapshot,
    });
    if (!planned) {
      throw new Error('Expected planned managed directory sync');
    }

    const conflicts = await reconcilePlannedDirectoryConflictsWithDb(db, planned.plan, {
      dryRun,
    });
    const transfers = await reconcilePlannedDirectoryTransfersWithDb(db, planned.plan, {
      dryRun,
      fieldSyncConfig: planned.context.fieldSyncConfig,
    });
    await clearResolvedExcludedDiscrepanciesForPlanWithDb(db, planned.plan, { dryRun });

    const resultsByClient: Record<string, Awaited<ReturnType<typeof executeEntraSync>>> = {};
    for (const slice of planned.plan.clientSlices) {
      resultsByClient[slice.mapping.clientId] = await executeEntraSync({
        tenantId: params.tenantId,
        clientId: slice.mapping.clientId,
        managedTenantId: params.managedTenantId,
        mappingId: slice.mapping.mappingId,
        expectedMappingRevision: slice.mapping.revision,
        users: slice.users,
        returnTransitions: slice.returnTransitions,
        exclusionTransitions: slice.exclusionTransitions,
        departureTransitions: slice.departureTransitions,
        transfersIn: dryRun ? slice.transfersIn : [],
        transfersOut: dryRun ? slice.transfersOut : [],
        snapshotId: planned.plan.snapshotId,
        snapshotRevision: planned.plan.snapshotRevision,
        snapshotCollectedAt: planned.plan.snapshotCollectedAt,
        snapshotComplete: planned.plan.snapshotComplete,
        fieldSyncConfig: planned.context.fieldSyncConfig,
        dryRun,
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

    return { planned, conflicts, transfers, resultsByClient };
  }

  it('S7 migration verifies clean down + up round-trip and required schema/indexes', async () => {
    const s7Migration = require(
      path.join(repoRoot, 'ee', 'server', 'migrations', '20261222120000_create_entra_contact_link_transitions.cjs')
    );

    expect(await db.schema.hasTable('entra_contact_link_transitions')).toBe(true);
    await s7Migration.down(db);
    expect(await db.schema.hasTable('entra_contact_link_transitions')).toBe(false);
    await s7Migration.up(db);
    expect(await db.schema.hasTable('entra_contact_link_transitions')).toBe(true);
    // Idempotent second up run succeeds cleanly.
    await s7Migration.up(db);

    const idxResult = await db.raw(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'idx_entra_contact_link_transitions_identity',
          'ux_entra_reconciliation_queue_open_excluded_retained'
        )
      ORDER BY indexname
    `);
    expect(idxResult.rows).toHaveLength(2);
    expect(String(idxResult.rows[0].indexdef)).toContain('(tenant, entra_tenant_id, entra_object_id');
    expect(String(idxResult.rows[1].indexdef)).toContain('(tenant, client_id, entra_tenant_id, entra_object_id)');
    expect(String(idxResult.rows[1].indexdef)).toContain("'excluded_contact_retained'");

    // Simulate a partial prior nontransactional run where createTable succeeded
    // but the migration aborted before adding chk_entra_contact_link_transitions_kind.
    await db.raw(
      `ALTER TABLE entra_contact_link_transitions DROP CONSTRAINT IF EXISTS chk_entra_contact_link_transitions_kind`
    );
    const missingCheck = await db.raw(`
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.entra_contact_link_transitions'::regclass
        AND conname = 'chk_entra_contact_link_transitions_kind'
    `);
    expect(missingCheck.rows).toHaveLength(0);

    // Retrying up(db) with the table already present must restore the CHECK constraint.
    await s7Migration.up(db);
    const restoredCheck = await db.raw(`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.entra_contact_link_transitions'::regclass
        AND conname = 'chk_entra_contact_link_transitions_kind'
    `);
    expect(restoredCheck.rows).toHaveLength(1);

    // Invalid transition_kind must fail with a PostgreSQL check-constraint violation (23514).
    const probeTenantId = randomUUID();
    await db('tenants').insert({
      tenant: probeTenantId,
      client_name: `Probe ${probeTenantId.slice(0, 6)}`,
      email: `${probeTenantId}@probe.test`,
    });
    await expect(
      db('entra_contact_link_transitions').insert({
        tenant: probeTenantId,
        transition_id: randomUUID(),
        entra_tenant_id: 'entra-probe',
        entra_object_id: 'obj-probe',
        transition_kind: 'invalid_kind',
      })
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'chk_entra_contact_link_transitions_kind',
    });

    // Running up(db) again once restored remains cleanly idempotent.
    await s7Migration.up(db);
  }, HOOK_TIMEOUT);

  it('T012 / F025: A->B transfer with inherited true vs explicit false preserves A history/tickets, updates sole canonical link, records transition history, and leaves unrelated links untouched', async () => {
    // Seed Client A inheriting tenant default (true) and Client B with explicit false.
    const env = await seedTwoClientSharedDirectory({
      tenantDeactivateDefault: true,
      clientADeactivateOverride: null, // inherits true
      clientBDeactivateOverride: false, // explicit false
    });

    const aliceUser = buildSnapshotUser(env.entraTenantId, 'obj-alice', 'alice@shared.test', {
      displayName: 'Alice Move',
    });
    const bobUser = buildSnapshotUser(env.entraTenantId, 'obj-bob', 'bob@shared.test', {
      displayName: 'Bob Move',
    });
    const steadyUser = buildSnapshotUser(env.entraTenantId, 'obj-steady', 'steady@shared.test', {
      displayName: 'Steady Unrelated',
    });

    // Initial sync: Alice & Steady in A, Bob in B.
    const initSnapshot = buildSnapshot(env.managedTenantId, env.entraTenantId, [aliceUser, bobUser, steadyUser], {
      requestedGroupIds: ['grp-a', 'grp-b'],
      groupMemberships: {
        'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-alice', 'obj-steady'], pages: 1 },
        'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-bob'], pages: 1 },
      },
    });
    await runDirectorySync({ tenantId: env.tenantId, managedTenantId: env.managedTenantId, snapshot: initSnapshot });

    const aliceContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'alice@shared.test' }).first();
    const bobContactB = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientB, email: 'bob@shared.test' }).first();
    const steadyLinkBefore = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-steady' }).first();
    expect(aliceContactA).toBeDefined();
    expect(bobContactB).toBeDefined();

    // Attach a ticket to Alice's Client A contact to prove ticket history stays with Client A!
    const ticketId = randomUUID();
    await db('tickets').insert({
      tenant: env.tenantId,
      ticket_id: ticketId,
      ticket_number: `TKT-${randomUUID().slice(0, 6)}`,
      title: 'Alice Client A Ticket',
      client_id: env.clientA,
      contact_name_id: aliceContactA.contact_name_id,
    });

    // Dry-run preview of move: Alice A->B (inherited true), Bob B->A (explicit false) -> ZERO writes!
    const moveSnapshot = buildSnapshot(env.managedTenantId, env.entraTenantId, [aliceUser, bobUser, steadyUser], {
      requestedGroupIds: ['grp-a', 'grp-b'],
      groupMemberships: {
        'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-bob', 'obj-steady'], pages: 1 },
        'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-alice'], pages: 1 },
      },
    });
    state.activeSnapshot = moveSnapshot;

    const snapshotTables = async () => ({
      contacts: await db('contacts').where({ tenant: env.tenantId }).orderBy('contact_name_id'),
      links: await db('entra_contact_links').where({ tenant: env.tenantId }).orderBy('link_id'),
      transitions: await db('entra_contact_link_transitions').where({ tenant: env.tenantId }).orderBy('transition_id'),
      queue: await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId }).orderBy('queue_item_id'),
    });
    const beforeDryRun = await snapshotTables();
    const preflightA = await runEntraPreflight({ tenantId: env.tenantId, managedTenantId: env.managedTenantId, clientId: env.clientA });
    const preflightB = await runEntraPreflight({ tenantId: env.tenantId, managedTenantId: env.managedTenantId, clientId: env.clientB });
    expect(preflightA.counters.inactivated).toBe(1); // Alice leaves A (inherited true)
    expect(preflightA.counters.created).toBe(1); // Bob enters A
    expect(preflightB.counters.inactivated).toBe(0); // Bob leaves B (explicit false -> NOT inactivated!)
    expect(preflightB.counters.created).toBe(1); // Alice enters B
    expect(await snapshotTables()).toEqual(beforeDryRun);

    // Execute REAL transfer run.
    const moveRun = await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: moveSnapshot,
    });
    expect(moveRun.transfers.applied).toBe(2);
    expect(moveRun.transfers.failed).toBe(0);

    // Verify Alice: A contact marked inactive (inherited true, reason transferred_out), B contact created active, sole canonical link points to B!
    const aliceAAfter = await db('contacts').where({ tenant: env.tenantId, contact_name_id: aliceContactA.contact_name_id }).first();
    expect(aliceAAfter).toMatchObject({
      client_id: env.clientA,
      is_inactive: true,
      entra_sync_status: 'inactive',
      entra_sync_status_reason: 'transferred_out',
    });
    const aliceBAfter = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientB, email: 'alice@shared.test' }).first();
    expect(aliceBAfter).toMatchObject({ client_id: env.clientB, is_inactive: false });

    const aliceLinks = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-alice' });
    expect(aliceLinks).toHaveLength(1);
    expect(aliceLinks[0]).toMatchObject({
      client_id: env.clientB,
      contact_name_id: aliceBAfter.contact_name_id,
      is_active: true,
      link_status: 'active',
    });

    // Ticket in Client A remains untouched and bound to Alice's Client A contact!
    const ticketAfter = await db('tickets').where({ tenant: env.tenantId, ticket_id: ticketId }).first();
    expect(ticketAfter).toMatchObject({
      client_id: env.clientA,
      contact_name_id: aliceContactA.contact_name_id,
    });

    // Verify Bob: B contact stayed ACTIVE (explicit false on B!), A contact created active, sole canonical link points to A!
    const bobBAfter = await db('contacts').where({ tenant: env.tenantId, contact_name_id: bobContactB.contact_name_id }).first();
    expect(bobBAfter).toMatchObject({ client_id: env.clientB, is_inactive: false });
    const bobAAfter = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'bob@shared.test' }).first();
    expect(bobAAfter).toMatchObject({ client_id: env.clientA, is_inactive: false });

    const bobLinks = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-bob' });
    expect(bobLinks).toHaveLength(1);
    expect(bobLinks[0]).toMatchObject({
      client_id: env.clientA,
      contact_name_id: bobAAfter.contact_name_id,
      is_active: true,
      link_status: 'active',
    });

    // Verify additive transition history recorded both transfers with accurate source_deactivated flags.
    const transitions = await db('entra_contact_link_transitions')
      .where({ tenant: env.tenantId })
      .orderBy('entra_object_id');
    expect(transitions).toHaveLength(2);
    expect(transitions.find((t: any) => t.entra_object_id === 'obj-alice')).toMatchObject({
      transition_kind: 'transfer',
      from_client_id: env.clientA,
      from_contact_name_id: aliceContactA.contact_name_id,
      to_client_id: env.clientB,
      to_contact_name_id: aliceBAfter.contact_name_id,
      source_deactivated: true,
      discrepancy_surfaced: false,
    });
    expect(transitions.find((t: any) => t.entra_object_id === 'obj-bob')).toMatchObject({
      transition_kind: 'transfer',
      from_client_id: env.clientB,
      from_contact_name_id: bobContactB.contact_name_id,
      to_client_id: env.clientA,
      to_contact_name_id: bobAAfter.contact_name_id,
      source_deactivated: false,
      discrepancy_surfaced: false,
    });

    // Unrelated Steady link untouched.
    const steadyLinkAfter = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-steady' }).first();
    expect(steadyLinkAfter).toMatchObject({
      link_id: steadyLinkBefore.link_id,
      client_id: env.clientA,
      contact_name_id: steadyLinkBefore.contact_name_id,
      is_active: true,
    });
  }, HOOK_TIMEOUT);

  it('T012 / F026: confirmed unmatched exclusions honor prior mapping inherited true vs explicit false, deduplicate retained discrepancy on re-run, and leave siblings untouched', async () => {
    const env = await seedTwoClientSharedDirectory({
      tenantDeactivateDefault: true,
      clientADeactivateOverride: null, // inherits true
      clientBDeactivateOverride: false, // explicit false
    });

    const userExclA = buildSnapshotUser(env.entraTenantId, 'obj-excl-a', 'excla@shared.test');
    const userExclB = buildSnapshotUser(env.entraTenantId, 'obj-excl-b', 'exclb@shared.test');
    const userKeepA = buildSnapshotUser(env.entraTenantId, 'obj-keep-a', 'keepa@shared.test');

    // Initial sync establishes active links in A and B.
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(env.managedTenantId, env.entraTenantId, [userExclA, userExclB, userKeepA], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-excl-a', 'obj-keep-a'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-excl-b'], pages: 1 },
        },
      }),
    });

    // Now: userExclA becomes Guest (excluded) and userExclB leaves grp-b (no_matching_rule); userKeepA remains eligible in A.
    const exclusionSnapshot = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, 'obj-excl-a', 'excla@shared.test', { userType: 'Guest' }),
        userExclB,
        userKeepA,
      ],
      {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-excl-a', 'obj-keep-a'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    const run1 = await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: exclusionSnapshot,
    });
    // Run a SECOND unchanged sync to verify deduplication of the open retained-exclusion discrepancy!
    const run2 = await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: exclusionSnapshot,
    });

    expect(run1.resultsByClient[env.clientA].counters.inactivated).toBe(1);
    expect(run1.resultsByClient[env.clientB].counters.inactivated).toBe(0);
    expect(run1.resultsByClient[env.clientB].excludedContactsOutOfScope).toBe(1);
    expect(run1.resultsByClient[env.clientB].warnings?.some((w) => w.includes('retained active'))).toBe(true);
    expect(run2.resultsByClient[env.clientB].excludedContactsOutOfScope).toBe(1);

    // Client A (inherited true): contact deactivated with excluded_by_filter and canonical link inactive.
    const contactExclA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'excla@shared.test' }).first();
    expect(contactExclA).toMatchObject({
      is_inactive: true,
      entra_account_enabled: true,
      entra_sync_status: 'inactive',
      entra_sync_status_reason: 'excluded_by_filter',
    });
    const linkExclA = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-excl-a' }).first();
    expect(linkExclA).toMatchObject({ is_active: false, link_status: 'inactive' });

    // Client B (explicit false): contact remains ACTIVE, link stays active, and EXACTLY ONE deduplicated open discrepancy row exists.
    const contactExclB = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientB, email: 'exclb@shared.test' }).first();
    expect(contactExclB).toMatchObject({ is_inactive: false });
    const linkExclB = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-excl-b' }).first();
    expect(linkExclB).toMatchObject({ is_active: true, link_status: 'active' });

    const queueRows = await db('entra_contact_reconciliation_queue').where({
      tenant: env.tenantId,
      client_id: env.clientB,
      entra_object_id: 'obj-excl-b',
    });
    expect(queueRows).toHaveLength(1);
    expect(queueRows[0]).toMatchObject({
      status: 'open',
      client_id: env.clientB,
    });
    expect(queueRows[0].payload).toMatchObject({
      reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
      contactNameId: contactExclB.contact_name_id,
    });

    // Transition history recorded both exclusions (and did NOT spam duplicate rows on run 2!).
    const exclusionHistory = await db('entra_contact_link_transitions')
      .where({ tenant: env.tenantId, transition_kind: 'exclusion' })
      .orderBy('entra_object_id');
    expect(exclusionHistory).toHaveLength(2);
    expect(exclusionHistory.find((h: any) => h.entra_object_id === 'obj-excl-a')).toMatchObject({
      from_client_id: env.clientA,
      source_deactivated: true,
      discrepancy_surfaced: false,
    });
    expect(exclusionHistory.find((h: any) => h.entra_object_id === 'obj-excl-b')).toMatchObject({
      from_client_id: env.clientB,
      source_deactivated: false,
      discrepancy_surfaced: true,
    });

    // When userExclB matches grp-b again, the open retained-exclusion discrepancy clears automatically!
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(env.managedTenantId, env.entraTenantId, [userExclB, userKeepA], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-keep-a'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-excl-b'], pages: 1 },
        },
      }),
    });
    const clearedQueueRow = await db('entra_contact_reconciliation_queue')
      .where({ tenant: env.tenantId, queue_item_id: queueRows[0].queue_item_id })
      .first();
    expect(clearedQueueRow).toMatchObject({
      status: 'resolved',
      resolution_action: ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION,
    });
  }, HOOK_TIMEOUT);

  it('T012 / F027: confirmed leavers (disabled & deleted) disable ONLY the verified prior owner, protect shared mailboxes, and leave same-email sibling contacts untouched', async () => {
    const env = await seedTwoClientSharedDirectory({
      fieldSyncConfig: { email: true, markInactiveWhenDisabled: true },
    });

    const disabledUser = buildSnapshotUser(env.entraTenantId, 'obj-dis', 'leaver@shared.test');
    const deletedUser = buildSnapshotUser(env.entraTenantId, 'obj-del', 'deleted@shared.test');
    const sharedMailboxUser = buildSnapshotUser(env.entraTenantId, 'obj-shared-mbx', 'support@shared.test', {
      mailboxKind: 'shared',
    });

    // Initial sync links disabledUser & sharedMailboxUser in A, deletedUser in B.
    await db('entra_sync_settings')
      .where({ tenant: env.tenantId })
      .update({
        user_filter_config: JSON.stringify({
          memberUsersOnly: true,
          importSharedMailboxes: true,
          deactivateExcludedContacts: true,
        }),
      });

    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(env.managedTenantId, env.entraTenantId, [disabledUser, deletedUser, sharedMailboxUser], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-dis', 'obj-shared-mbx'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-del'], pages: 1 },
        },
        sharedMailboxes: { status: 'known', mailboxObjectIds: ['obj-shared-mbx'] },
      }),
    });

    // Seed (after the initial sync, which now refuses to create over an address another client's contact holds)
    // an unrelated contact in Client B with the same case-insensitive email as Client A's leaver
    // (using distinct casing to satisfy PostgreSQL contacts_tenant_email_unique, matching S5 T010).
    const siblingSameEmailContactId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: siblingSameEmailContactId,
      full_name: 'Sibling Same Email',
      email: 'LEAVER@shared.test',
      client_id: env.clientB,
      is_inactive: false,
    });

    // Departure snapshot: disabledUser disabled (and removed from grp-a), deletedUser deleted (removed from grp-b),
    // sharedMailboxUser disabled (and sharedMailboxes unknown to exercise DB contact_kind protection).
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-dis', 'leaver@shared.test', { accountEnabled: false }),
          buildSnapshotUser(env.entraTenantId, 'obj-del', 'deleted@shared.test', { directoryStatus: 'deleted' }),
          buildSnapshotUser(env.entraTenantId, 'obj-shared-mbx', 'support@shared.test', { accountEnabled: false }),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
          sharedMailboxes: { status: 'unknown', reason: 'unavailable' },
        }
      ),
    });

    // Client A's leaver contact + link are inactive with disabled_upstream.
    const leaverA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'leaver@shared.test' }).first();
    expect(leaverA).toMatchObject({
      is_inactive: true,
      entra_account_enabled: false,
      entra_sync_status: 'inactive',
      entra_sync_status_reason: 'disabled_upstream',
    });
    const leaverLink = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-dis' }).first();
    expect(leaverLink).toMatchObject({ is_active: false, link_status: 'inactive' });

    // Sibling Client B's contact with the SAME email is 100% UNTOUCHED!
    const siblingAfter = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: siblingSameEmailContactId })
      .first();
    expect(siblingAfter).toMatchObject({
      client_id: env.clientB,
      is_inactive: false,
      entra_sync_status_reason: null,
    });

    // Client B's deleted user is inactive with deleted_upstream.
    const deletedB = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientB, email: 'deleted@shared.test' }).first();
    expect(deletedB).toMatchObject({
      is_inactive: true,
      entra_sync_status: 'inactive',
      entra_sync_status_reason: 'deleted_upstream',
    });
    const deletedLink = await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-del' }).first();
    expect(deletedLink).toMatchObject({ is_active: false, link_status: 'inactive' });

    // Shared mailbox contact in Client A is PROTECTED (still active)!
    const sharedMbxAfter = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'support@shared.test' }).first();
    expect(sharedMbxAfter).toMatchObject({
      contact_kind: 'shared_mailbox',
      is_inactive: false,
    });

    // Departure transition history recorded for disabled & deleted (and NOT for protected shared mailbox).
    const departures = await db('entra_contact_link_transitions')
      .where({ tenant: env.tenantId, transition_kind: 'departure' })
      .orderBy('entra_object_id');
    expect(departures).toHaveLength(2);
    expect(departures.find((d: any) => d.entra_object_id === 'obj-dis')).toMatchObject({
      reason: 'disabled_upstream',
      from_client_id: env.clientA,
      source_deactivated: true,
    });
    expect(departures.find((d: any) => d.entra_object_id === 'obj-del')).toMatchObject({
      reason: 'deleted_upstream',
      from_client_id: env.clientB,
      source_deactivated: true,
    });
  }, HOOK_TIMEOUT);

  it('T012 / F028: returns after exclusion, departure, and A->B->A re-bind the verified local contact, restore only sync-managed state, preserve manual fields & manual inactivity, and record history', async () => {
    const env = await seedTwoClientSharedDirectory({
      tenantDeactivateDefault: true,
      clientADeactivateOverride: null,
      clientBDeactivateOverride: null,
      fieldSyncConfig: { email: true, displayName: false, role: false },
    });

    const exclReturnUser = buildSnapshotUser(env.entraTenantId, 'obj-ret-excl', 'retexcl@shared.test', {
      displayName: 'Original Upstream',
      jobTitle: 'Upstream Title',
    });
    const depReturnUser = buildSnapshotUser(env.entraTenantId, 'obj-ret-dep', 'retdep@shared.test');
    const manualInactiveUser = buildSnapshotUser(env.entraTenantId, 'obj-ret-manual', 'manual@shared.test');
    const boomerangUser = buildSnapshotUser(env.entraTenantId, 'obj-boomerang', 'boom@shared.test');

    // Step 1: Initial sync places all 4 in Client A.
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [exclReturnUser, depReturnUser, manualInactiveUser, boomerangUser],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: ['obj-ret-excl', 'obj-ret-dep', 'obj-ret-manual', 'obj-boomerang'],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
        }
      ),
    });

    const exclContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'retexcl@shared.test' }).first();
    const depContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'retdep@shared.test' }).first();
    const manualContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'manual@shared.test' }).first();
    const boomContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'boom@shared.test' }).first();

    // Operator sets manual full_name & role on exclContactA (must be preserved on return!).
    await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: exclContactA.contact_name_id })
      .update({ full_name: 'Operator Curated Name', role: 'Operator Curated Role' });

    // Operator manually deactivates manualContactA (entra_sync_status_reason IS NULL) and link goes inactive.
    await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: manualContactA.contact_name_id })
      .update({ is_inactive: true, entra_sync_status_reason: null });
    await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: 'obj-ret-manual' })
      .update({ is_active: false, link_status: 'inactive' });

    // Step 2:
    // - exclReturnUser becomes excluded (no_matching_rule) -> deactivated by sync
    // - depReturnUser becomes disabled -> departed by sync
    // - boomerangUser moves A -> B (deactivated in A with transferred_out, created in B)
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          exclReturnUser,
          buildSnapshotUser(env.entraTenantId, 'obj-ret-dep', 'retdep@shared.test', { accountEnabled: false }),
          boomerangUser,
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-boomerang'], pages: 1 },
          },
        }
      ),
    });

    expect((await db('contacts').where({ tenant: env.tenantId, contact_name_id: exclContactA.contact_name_id }).first()).is_inactive).toBe(true);
    expect((await db('contacts').where({ tenant: env.tenantId, contact_name_id: depContactA.contact_name_id }).first()).is_inactive).toBe(true);
    expect((await db('contacts').where({ tenant: env.tenantId, contact_name_id: boomContactA.contact_name_id }).first()).is_inactive).toBe(true);

    // Step 3: All 4 return to Client A (with boomerang renamed email to prove history-based verified re-bind!).
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-ret-excl', 'retexcl.new@shared.test', {
            displayName: 'Changed Upstream Name',
            jobTitle: 'Changed Upstream Role',
          }),
          depReturnUser,
          manualInactiveUser,
          buildSnapshotUser(env.entraTenantId, 'obj-boomerang', 'boom.returned@shared.test'),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: ['obj-ret-excl', 'obj-ret-dep', 'obj-ret-manual', 'obj-boomerang'],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
        }
      ),
    });

    // 1. Return after exclusion: same contact re-bound active, reactivated, configured email synced, manual full_name & role PRESERVED!
    const exclAfter = await db('contacts').where({ tenant: env.tenantId, contact_name_id: exclContactA.contact_name_id }).first();
    expect(exclAfter).toMatchObject({
      is_inactive: false,
      entra_sync_status: 'active',
      entra_sync_status_reason: null,
      email: 'retexcl.new@shared.test',
      full_name: 'Operator Curated Name',
      role: 'Operator Curated Role',
    });
    expect(await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-ret-excl' }).first()).toMatchObject({
      client_id: env.clientA,
      contact_name_id: exclContactA.contact_name_id,
      is_active: true,
      link_status: 'active',
    });

    // 2. Return after departure: same contact re-bound active and reactivated.
    const depAfter = await db('contacts').where({ tenant: env.tenantId, contact_name_id: depContactA.contact_name_id }).first();
    expect(depAfter).toMatchObject({
      is_inactive: false,
      entra_sync_status: 'active',
      entra_sync_status_reason: null,
    });

    // 3. Manually deactivated contact: link re-bound, NEVER reactivated!
    const manualAfter = await db('contacts').where({ tenant: env.tenantId, contact_name_id: manualContactA.contact_name_id }).first();
    expect(manualAfter).toMatchObject({
      is_inactive: true,
      entra_sync_status_reason: null,
    });

    // 4. A -> B -> A return transfer: reused the ORIGINAL verified Client A contact (boomContactA) via transition history even with a new email!
    const boomAAfter = await db('contacts').where({ tenant: env.tenantId, contact_name_id: boomContactA.contact_name_id }).first();
    expect(boomAAfter).toMatchObject({
      client_id: env.clientA,
      is_inactive: false,
      entra_sync_status: 'active',
      entra_sync_status_reason: null,
      email: 'boom.returned@shared.test',
    });
    const boomContactsInA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, entra_object_id: 'obj-boomerang' });
    expect(boomContactsInA).toHaveLength(1);
    expect(await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-boomerang' }).first()).toMatchObject({
      client_id: env.clientA,
      contact_name_id: boomContactA.contact_name_id,
      is_active: true,
    });

    // Verify return rows exist in transition history.
    const returnHistory = await db('entra_contact_link_transitions')
      .where({ tenant: env.tenantId, transition_kind: 'return' })
      .orderBy('entra_object_id');
    expect(returnHistory).toHaveLength(3);
  }, HOOK_TIMEOUT);

  it('T012 atomicity: stale mapping revision and ambiguous local B matches roll back transfer cleanly with zero dual-active state', async () => {
    const env = await seedTwoClientSharedDirectory({ tenantDeactivateDefault: true });
    const userStale = buildSnapshotUser(env.entraTenantId, 'obj-stale', 'stale@shared.test');
    const userAmbig = buildSnapshotUser(env.entraTenantId, 'obj-ambig', 'ambig@shared.test');

    // Seed both active in Client A.
    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(env.managedTenantId, env.entraTenantId, [userStale, userAmbig], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-stale', 'obj-ambig'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }),
    });

    const staleContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'stale@shared.test' }).first();
    const ambigContactA = await db('contacts').where({ tenant: env.tenantId, client_id: env.clientA, email: 'ambig@shared.test' }).first();

    // 1. Stale destination mapping revision -> rejects with STALE_MAPPING_REVISION and rolls back!
    await expect(
      executeEntraContactTransferWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientA,
        fromContactNameId: staleContactA.contact_name_id,
        fromMappingId: env.mappingA,
        expectedFromMappingRevision: 1,
        toClientId: env.clientB,
        toMappingId: env.mappingB,
        expectedToMappingRevision: 99, // stale!
        user: userStale,
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    expect(await db('contacts').where({ tenant: env.tenantId, contact_name_id: staleContactA.contact_name_id }).first()).toMatchObject({
      is_inactive: false,
    });
    expect(await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-stale' }).first()).toMatchObject({
      client_id: env.clientA,
      contact_name_id: staleContactA.contact_name_id,
      is_active: true,
    });
    expect(await db('entra_contact_link_transitions').where({ tenant: env.tenantId, entra_object_id: 'obj-stale' })).toHaveLength(0);

    // 2. Ambiguous local matches in B (two contacts matching lower(email) = 'ambig@shared.test' in B,
    //    seeded with distinct casing to satisfy contacts_tenant_email_unique, matching S5 T010) ->
    //    rolls back A's release/deactivation cleanly AND queues B-local ambiguity!
    await db('contacts').insert([
      {
        tenant: env.tenantId,
        contact_name_id: randomUUID(),
        full_name: 'Ambig B 1',
        email: 'Ambig@shared.test',
        client_id: env.clientB,
        is_inactive: false,
      },
      {
        tenant: env.tenantId,
        contact_name_id: randomUUID(),
        full_name: 'Ambig B 2',
        email: 'AMBIG@shared.test',
        client_id: env.clientB,
        is_inactive: false,
      },
    ]);

    const ambigRes = await executeEntraContactTransferWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      fromClientId: env.clientA,
      fromContactNameId: ambigContactA.contact_name_id,
      fromMappingId: env.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: env.clientB,
      toMappingId: env.mappingB,
      expectedToMappingRevision: 1,
      user: userAmbig,
    });

    expect(ambigRes.action).toBe('ambiguous');
    expect(ambigRes.sourceDeactivated).toBe(false);

    // Client A's contact and canonical link are STILL active (no partial/orphaned state!).
    expect(await db('contacts').where({ tenant: env.tenantId, contact_name_id: ambigContactA.contact_name_id }).first()).toMatchObject({
      is_inactive: false,
    });
    expect(await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: 'obj-ambig' }).first()).toMatchObject({
      client_id: env.clientA,
      contact_name_id: ambigContactA.contact_name_id,
      is_active: true,
    });
    expect(await db('entra_contact_link_transitions').where({ tenant: env.tenantId, entra_object_id: 'obj-ambig' })).toHaveLength(0);

    // Client B has an open multiple_email_matches queue row.
    const bQueue = await db('entra_contact_reconciliation_queue').where({
      tenant: env.tenantId,
      client_id: env.clientB,
      entra_object_id: 'obj-ambig',
      status: 'open',
    });
    expect(bQueue).toHaveLength(1);
    expect(bQueue[0].payload).toMatchObject({ reason: 'multiple_email_matches', candidateCount: 2 });
  }, HOOK_TIMEOUT);

  it('two-PSA-tenant isolation: identical external Entra tenant/object IDs transfer & depart independently across PSA tenants', async () => {
    const sharedExternalTenantId = `shared-ext-${randomUUID().slice(0, 8)}`;
    const sharedExternalObjectId = `shared-obj-${randomUUID().slice(0, 8)}`;

    const msp1 = await seedTwoClientSharedDirectory({ entraTenantId: sharedExternalTenantId });
    const msp2 = await seedTwoClientSharedDirectory({ entraTenantId: sharedExternalTenantId });

    const u = buildSnapshotUser(sharedExternalTenantId, sharedExternalObjectId, 'shared@corp.test');

    // Seed identical external identity in Client A of BOTH PSA tenants.
    for (const msp of [msp1, msp2]) {
      await runDirectorySync({
        tenantId: msp.tenantId,
        managedTenantId: msp.managedTenantId,
        snapshot: buildSnapshot(msp.managedTenantId, sharedExternalTenantId, [u], {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [sharedExternalObjectId], pages: 1 },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
        }),
      });
    }

    // Transfer in MSP 1 (A -> B), leave MSP 2 untouched.
    await runDirectorySync({
      tenantId: msp1.tenantId,
      managedTenantId: msp1.managedTenantId,
      snapshot: buildSnapshot(msp1.managedTenantId, sharedExternalTenantId, [u], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [sharedExternalObjectId], pages: 1 },
        },
      }),
    });

    // MSP 1 moved to clientB; MSP 2 is STILL active in clientA with zero transitions!
    expect(await db('entra_contact_links').where({ tenant: msp1.tenantId, entra_object_id: sharedExternalObjectId }).first()).toMatchObject({
      client_id: msp1.clientB,
      is_active: true,
    });
    expect(await db('entra_contact_links').where({ tenant: msp2.tenantId, entra_object_id: sharedExternalObjectId }).first()).toMatchObject({
      client_id: msp2.clientA,
      is_active: true,
    });
    expect(await db('entra_contact_link_transitions').where({ tenant: msp1.tenantId })).toHaveLength(1);
    expect(await db('entra_contact_link_transitions').where({ tenant: msp2.tenantId })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('F026 & F028 shared-mailbox protection: linked shared mailbox with importSharedMailboxes=false is never deactivated or queued as retained discrepancy, and disabled shared mailbox never reactivates person/null contacts', async () => {
    const env = await seedTwoClientSharedDirectory({
      tenantDeactivateDefault: true,
      clientADeactivateOverride: null, // inherits true
      clientBDeactivateOverride: false, // explicit false
    });

    // Enable importSharedMailboxes initially so both shared mailboxes are linked.
    await db('entra_sync_settings')
      .where({ tenant: env.tenantId })
      .update({
        user_filter_config: JSON.stringify({
          memberUsersOnly: true,
          importSharedMailboxes: true,
          deactivateExcludedContacts: true,
        }),
      });

    const sharedA = buildSnapshotUser(env.entraTenantId, 'obj-mbx-a', 'mbxa@shared.test', {
      accountEnabled: false,
      mailboxKind: 'shared',
    });
    const sharedB = buildSnapshotUser(env.entraTenantId, 'obj-mbx-b', 'mbxb@shared.test', {
      accountEnabled: false,
      mailboxKind: 'shared',
    });
    const activeUserA = buildSnapshotUser(env.entraTenantId, 'obj-active-a', 'activea@shared.test');

    await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(env.managedTenantId, env.entraTenantId, [sharedA, sharedB, activeUserA], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-mbx-a', 'obj-active-a'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-mbx-b'], pages: 1 },
        },
        sharedMailboxes: { status: 'known', mailboxObjectIds: ['obj-mbx-a', 'obj-mbx-b'] },
      }),
    });

    // Turn importSharedMailboxes OFF: shared_mailbox is non-deactivatable -> must NOT deactivate
    // AND must NOT queue excluded_contact_retained or write exclusion history under either true or false!
    await db('entra_sync_settings')
      .where({ tenant: env.tenantId })
      .update({
        user_filter_config: JSON.stringify({
          memberUsersOnly: true,
          importSharedMailboxes: false,
          deactivateExcludedContacts: true,
        }),
      });

    const runOff = await runDirectorySync({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      snapshot: buildSnapshot(env.managedTenantId, env.entraTenantId, [sharedA, sharedB, activeUserA], {
        requestedGroupIds: ['grp-a', 'grp-b'],
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: ['obj-mbx-a', 'obj-active-a'], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: ['obj-mbx-b'], pages: 1 },
        },
        sharedMailboxes: { status: 'known', mailboxObjectIds: ['obj-mbx-a', 'obj-mbx-b'] },
      }),
    });

    expect(runOff.resultsByClient[env.clientA].counters.inactivated).toBe(0);
    expect(runOff.resultsByClient[env.clientA].excludedContactsOutOfScope).toBe(0);
    expect(runOff.resultsByClient[env.clientB].counters.inactivated).toBe(0);
    expect(runOff.resultsByClient[env.clientB].excludedContactsOutOfScope).toBe(0);
    expect(runOff.resultsByClient[env.clientA].warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringContaining('retained active')])
    );
    expect(runOff.resultsByClient[env.clientB].warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringContaining('retained active')])
    );
    expect(
      await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId })
    ).toHaveLength(0);
    expect(
      await db('entra_contact_link_transitions').where({ tenant: env.tenantId, transition_kind: 'exclusion' })
    ).toHaveLength(0);

    // Now test disabled shared-mailbox return guard (F028):
    // Seed three inactive links returning as upstream-disabled shared mailboxes:
    //   1) person contact with disabled_upstream -> must STAY inactive!
    //   2) legacy null contact_kind with disabled_upstream -> must STAY inactive!
    //   3) shared_mailbox contact with disabled_upstream -> MUST reactivate!
    await db('entra_sync_settings')
      .where({ tenant: env.tenantId })
      .update({
        user_filter_config: JSON.stringify({
          memberUsersOnly: true,
          importSharedMailboxes: true,
          deactivateExcludedContacts: true,
        }),
      });

    const personContactId = randomUUID();
    const legacyNullContactId = randomUUID();
    const sharedContactId = randomUUID();
    await db.raw('ALTER TABLE contacts ALTER COLUMN contact_kind DROP NOT NULL');
    try {
      await db('contacts').insert([
        {
          tenant: env.tenantId,
          contact_name_id: personContactId,
          client_id: env.clientA,
          full_name: 'Pre-Recon Person',
          email: 'person-mbx@shared.test',
          contact_kind: 'person',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'disabled_upstream',
        },
        {
          tenant: env.tenantId,
          contact_name_id: legacyNullContactId,
          client_id: env.clientA,
          full_name: 'Legacy Null Kind',
          email: 'null-mbx@shared.test',
          contact_kind: null,
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'disabled_upstream',
        },
        {
          tenant: env.tenantId,
          contact_name_id: sharedContactId,
          client_id: env.clientA,
          full_name: 'Classified Shared Mailbox',
          email: 'shared-ok@shared.test',
          contact_kind: 'shared_mailbox',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'disabled_upstream',
        },
      ]);
      await db('entra_contact_links').insert([
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: personContactId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-ret-person-mbx',
          is_active: false,
          link_status: 'inactive',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: legacyNullContactId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-ret-null-mbx',
          is_active: false,
          link_status: 'inactive',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: sharedContactId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-ret-shared-ok',
          is_active: false,
          link_status: 'inactive',
        },
      ]);

      const returnSnapshot = buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-ret-person-mbx', 'person-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-ret-null-mbx', 'null-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-ret-shared-ok', 'shared-ok@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: ['obj-ret-person-mbx', 'obj-ret-null-mbx', 'obj-ret-shared-ok'],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
          sharedMailboxes: {
            status: 'known',
            mailboxObjectIds: ['obj-ret-person-mbx', 'obj-ret-null-mbx', 'obj-ret-shared-ok'],
          },
        }
      );

      // Run 1 (return transition), Run 2 & Run 3 (unchanged same_owner syncs through contactReconciler):
      // Protected inactive person & legacy-null contacts MUST stay inactive and NOT have contact_kind
      // promoted to 'shared_mailbox' on any run, while true shared_mailbox reactivates and stays active.
      for (const _runIndex of [1, 2, 3]) {
        await runDirectorySync({
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          snapshot: returnSnapshot,
        });

        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: personContactId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: 'person',
          entra_sync_status_reason: 'disabled_upstream',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: legacyNullContactId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: null,
          entra_sync_status_reason: 'disabled_upstream',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: sharedContactId }).first()
        ).toMatchObject({
          is_inactive: false,
          contact_kind: 'shared_mailbox',
          entra_sync_status: 'active',
          entra_sync_status_reason: null,
        });
      }

      // Now verify the same protection across the TRANSFER path (reused inactive destination
      // contacts in Client A for upstream-disabled shared mailboxes moving from Client B -> Client A),
      // followed by a second unchanged same_owner sync.
      const xferSrcPersonId = randomUUID();
      const xferSrcNullId = randomUUID();
      const xferSrcSharedId = randomUUID();
      const xferDstPersonId = randomUUID();
      const xferDstNullId = randomUUID();
      const xferDstSharedId = randomUUID();

      await db('contacts').insert([
        {
          tenant: env.tenantId,
          contact_name_id: xferSrcPersonId,
          client_id: env.clientB,
          full_name: 'Src Person MBX',
          email: 'xfer-src-person@shared.test',
          contact_kind: 'person',
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferSrcNullId,
          client_id: env.clientB,
          full_name: 'Src Null MBX',
          email: 'xfer-src-null@shared.test',
          contact_kind: 'person',
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferSrcSharedId,
          client_id: env.clientB,
          full_name: 'Src Shared MBX',
          email: 'xfer-src-shared@shared.test',
          contact_kind: 'shared_mailbox',
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferDstPersonId,
          client_id: env.clientA,
          full_name: 'Dst Person MBX',
          email: 'xfer-person-mbx@shared.test',
          contact_kind: 'person',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'disabled_upstream',
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferDstNullId,
          client_id: env.clientA,
          full_name: 'Dst Null MBX',
          email: 'xfer-null-mbx@shared.test',
          contact_kind: null,
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'disabled_upstream',
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferDstSharedId,
          client_id: env.clientA,
          full_name: 'Dst Shared MBX',
          email: 'xfer-shared-mbx@shared.test',
          contact_kind: 'shared_mailbox',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'disabled_upstream',
        },
      ]);
      await db('entra_contact_links').insert([
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: xferSrcPersonId,
          client_id: env.clientB,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-xfer-person-mbx',
          is_active: true,
          link_status: 'active',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: xferSrcNullId,
          client_id: env.clientB,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-xfer-null-mbx',
          is_active: true,
          link_status: 'active',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: xferSrcSharedId,
          client_id: env.clientB,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-xfer-shared-mbx',
          is_active: true,
          link_status: 'active',
        },
      ]);

      const transferSnapshot = buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-ret-person-mbx', 'person-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-ret-null-mbx', 'null-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-ret-shared-ok', 'shared-ok@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-xfer-person-mbx', 'xfer-person-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-xfer-null-mbx', 'xfer-null-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-xfer-shared-mbx', 'xfer-shared-mbx@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: [
                'obj-ret-person-mbx',
                'obj-ret-null-mbx',
                'obj-ret-shared-ok',
                'obj-xfer-person-mbx',
                'obj-xfer-null-mbx',
                'obj-xfer-shared-mbx',
              ],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
          sharedMailboxes: {
            status: 'known',
            mailboxObjectIds: [
              'obj-ret-person-mbx',
              'obj-ret-null-mbx',
              'obj-ret-shared-ok',
              'obj-xfer-person-mbx',
              'obj-xfer-null-mbx',
              'obj-xfer-shared-mbx',
            ],
          },
        }
      );

      // Run 1 applies the transfer (reusing inactive Client A contacts); Run 2 is an unchanged same_owner sync.
      for (const _runIndex of [1, 2]) {
        await runDirectorySync({
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          snapshot: transferSnapshot,
        });

        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: xferDstPersonId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: 'person',
          entra_sync_status_reason: 'disabled_upstream',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: xferDstNullId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: null,
          entra_sync_status_reason: 'disabled_upstream',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: xferDstSharedId }).first()
        ).toMatchObject({
          is_inactive: false,
          contact_kind: 'shared_mailbox',
          entra_sync_status: 'active',
          entra_sync_status_reason: null,
        });
      }
    } finally {
      await db('contacts').whereNull('contact_kind').update({ contact_kind: 'person' });
      await db.raw('ALTER TABLE contacts ALTER COLUMN contact_kind SET NOT NULL');
    }
  }, HOOK_TIMEOUT);

  it('S7 repair: excluded_by_filter contacts stay inactive across return, transfer, and subsequent unchanged syncs for disabled shared mailboxes while enabled users reactivate', async () => {
    const env = await seedTwoClientSharedDirectory();
    await db('entra_sync_settings')
      .where({ tenant: env.tenantId })
      .update({
        user_filter_config: JSON.stringify({
          memberUsersOnly: true,
          importSharedMailboxes: true,
          deactivateExcludedContacts: true,
        }),
      });

    const retPersonId = randomUUID();
    const retNullId = randomUUID();
    const retSharedId = randomUUID();
    const xferSrcPersonId = randomUUID();
    const xferSrcNullId = randomUUID();
    const xferDstPersonId = randomUUID();
    const xferDstNullId = randomUUID();
    const enabledSameOwnerId = randomUUID();

    await db.raw('ALTER TABLE contacts ALTER COLUMN contact_kind DROP NOT NULL');
    try {
      await db('contacts').insert([
        {
          tenant: env.tenantId,
          contact_name_id: retPersonId,
          client_id: env.clientA,
          full_name: 'Excluded Return Person',
          email: 'excl-ret-person@shared.test',
          contact_kind: 'person',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'excluded_by_filter',
        },
        {
          tenant: env.tenantId,
          contact_name_id: retNullId,
          client_id: env.clientA,
          full_name: 'Excluded Return Null Kind',
          email: 'excl-ret-null@shared.test',
          contact_kind: null,
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'excluded_by_filter',
        },
        {
          tenant: env.tenantId,
          contact_name_id: retSharedId,
          client_id: env.clientA,
          full_name: 'Excluded Return Shared Mailbox',
          email: 'excl-ret-shared@shared.test',
          contact_kind: 'shared_mailbox',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'excluded_by_filter',
        },
      ]);
      await db('entra_contact_links').insert([
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: retPersonId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-excl-ret-person',
          is_active: false,
          link_status: 'inactive',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: retNullId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-excl-ret-null',
          is_active: false,
          link_status: 'inactive',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: retSharedId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-excl-ret-shared',
          is_active: false,
          link_status: 'inactive',
        },
      ]);

      const returnSnapshot = buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-person', 'excl-ret-person@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-null', 'excl-ret-null@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-shared', 'excl-ret-shared@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: ['obj-excl-ret-person', 'obj-excl-ret-null', 'obj-excl-ret-shared'],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
          sharedMailboxes: {
            status: 'known',
            mailboxObjectIds: ['obj-excl-ret-person', 'obj-excl-ret-null', 'obj-excl-ret-shared'],
          },
        }
      );

      // Run 1 = return transition; Run 2 & Run 3 = unchanged same-owner syncs via syncEngine/reactivateExcludedEntraContact.
      for (const runIndex of [1, 2, 3]) {
        if (runIndex === 2) {
          const dryRunSameOwner = await runDirectorySync({
            tenantId: env.tenantId,
            managedTenantId: env.managedTenantId,
            snapshot: returnSnapshot,
            dryRun: true,
          });
          expect(dryRunSameOwner.resultsByClient[env.clientA].counters.updated).toBe(0);
          expect(dryRunSameOwner.resultsByClient[env.clientA].preview?.map((p) => p.bucket)).toEqual([
            'no_change',
            'no_change',
            'no_change',
          ]);
        }

        const runResult = await runDirectorySync({
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          snapshot: returnSnapshot,
        });
        expect(runResult.resultsByClient[env.clientA].counters.updated).toBe(0);

        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: retPersonId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: 'person',
          entra_sync_status_reason: 'excluded_by_filter',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: retNullId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: null,
          entra_sync_status_reason: 'excluded_by_filter',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: retSharedId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: 'shared_mailbox',
          entra_sync_status_reason: 'excluded_by_filter',
        });
      }

      // Transfer path (Client B -> Client A reusing inactive excluded_by_filter Client A contacts)
      // followed by unchanged same-owner sync.
      await db('contacts').insert([
        {
          tenant: env.tenantId,
          contact_name_id: xferSrcPersonId,
          client_id: env.clientB,
          full_name: 'Excluded Xfer Src Person',
          email: 'excl-xfer-src-person@shared.test',
          contact_kind: 'person',
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferSrcNullId,
          client_id: env.clientB,
          full_name: 'Excluded Xfer Src Null',
          email: 'excl-xfer-src-null@shared.test',
          contact_kind: 'person',
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferDstPersonId,
          client_id: env.clientA,
          full_name: 'Excluded Xfer Dst Person',
          email: 'excl-xfer-person@shared.test',
          contact_kind: 'person',
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'excluded_by_filter',
        },
        {
          tenant: env.tenantId,
          contact_name_id: xferDstNullId,
          client_id: env.clientA,
          full_name: 'Excluded Xfer Dst Null',
          email: 'excl-xfer-null@shared.test',
          contact_kind: null,
          is_inactive: true,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: 'excluded_by_filter',
        },
      ]);
      await db('entra_contact_links').insert([
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: xferSrcPersonId,
          client_id: env.clientB,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-excl-xfer-person',
          is_active: true,
          link_status: 'active',
        },
        {
          tenant: env.tenantId,
          link_id: randomUUID(),
          contact_name_id: xferSrcNullId,
          client_id: env.clientB,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: 'obj-excl-xfer-null',
          is_active: true,
          link_status: 'active',
        },
      ]);

      const transferSnapshot = buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-person', 'excl-ret-person@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-null', 'excl-ret-null@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-shared', 'excl-ret-shared@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-xfer-person', 'excl-xfer-person@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-xfer-null', 'excl-xfer-null@shared.test', {
            accountEnabled: false,
            mailboxKind: 'shared',
          }),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: [
                'obj-excl-ret-person',
                'obj-excl-ret-null',
                'obj-excl-ret-shared',
                'obj-excl-xfer-person',
                'obj-excl-xfer-null',
              ],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
          sharedMailboxes: {
            status: 'known',
            mailboxObjectIds: [
              'obj-excl-ret-person',
              'obj-excl-ret-null',
              'obj-excl-ret-shared',
              'obj-excl-xfer-person',
              'obj-excl-xfer-null',
            ],
          },
        }
      );

      // Run 1 applies the transfer; Run 2 is an unchanged same-owner sync through syncEngine.
      for (const runIndex of [1, 2]) {
        if (runIndex === 2) {
          const dryRunAfterTransfer = await runDirectorySync({
            tenantId: env.tenantId,
            managedTenantId: env.managedTenantId,
            snapshot: transferSnapshot,
            dryRun: true,
          });
          expect(dryRunAfterTransfer.resultsByClient[env.clientA].counters.updated).toBe(0);
        }

        const transferRun = await runDirectorySync({
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          snapshot: transferSnapshot,
        });
        if (runIndex === 2) {
          expect(transferRun.resultsByClient[env.clientA].counters.updated).toBe(0);
        }

        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: xferDstPersonId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: 'person',
          entra_sync_status_reason: 'excluded_by_filter',
        });
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: xferDstNullId }).first()
        ).toMatchObject({
          is_inactive: true,
          contact_kind: null,
          entra_sync_status_reason: 'excluded_by_filter',
        });
      }

      // Legitimate reactivation still works when the Entra user is enabled upstream (accountEnabled: true)
      // on the same-owner sync path (exercising reactivateExcludedEntraContact in both dry-run and live runs).
      await db('contacts').insert({
        tenant: env.tenantId,
        contact_name_id: enabledSameOwnerId,
        client_id: env.clientA,
        full_name: 'Excluded Enabled User',
        email: 'excl-enabled-user@shared.test',
        contact_kind: 'person',
        is_inactive: true,
        entra_sync_status: 'inactive',
        entra_sync_status_reason: 'excluded_by_filter',
      });
      await db('entra_contact_links').insert({
        tenant: env.tenantId,
        link_id: randomUUID(),
        contact_name_id: enabledSameOwnerId,
        client_id: env.clientA,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: 'obj-excl-enabled-user',
        is_active: true,
        link_status: 'active',
      });

      const enabledSnapshot = buildSnapshot(
        env.managedTenantId,
        env.entraTenantId,
        [
          buildSnapshotUser(env.entraTenantId, 'obj-excl-enabled-user', 'excl-enabled-user@shared.test', {
            accountEnabled: true,
          }),
          buildSnapshotUser(env.entraTenantId, 'obj-excl-ret-person', 'excl-ret-person@shared.test', {
            accountEnabled: true,
          }),
        ],
        {
          requestedGroupIds: ['grp-a', 'grp-b'],
          groupMemberships: {
            'grp-a': {
              status: 'known',
              groupId: 'grp-a',
              memberObjectIds: ['obj-excl-enabled-user', 'obj-excl-ret-person'],
              pages: 1,
            },
            'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          },
          sharedMailboxes: {
            status: 'known',
            mailboxObjectIds: [],
          },
        }
      );

      const enabledDryRun = await runDirectorySync({
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        snapshot: enabledSnapshot,
        dryRun: true,
      });
      expect(enabledDryRun.resultsByClient[env.clientA].counters.updated).toBe(2);

      const enabledLiveRun = await runDirectorySync({
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        snapshot: enabledSnapshot,
      });
      expect(enabledLiveRun.resultsByClient[env.clientA].counters.updated).toBe(2);

      for (const reactivatedId of [enabledSameOwnerId, retPersonId]) {
        expect(
          await db('contacts').where({ tenant: env.tenantId, contact_name_id: reactivatedId }).first()
        ).toMatchObject({
          is_inactive: false,
          entra_account_enabled: true,
          entra_sync_status: 'active',
          entra_sync_status_reason: null,
        });
      }
    } finally {
      await db('contacts').whereNull('contact_kind').update({ contact_kind: 'person' });
      await db.raw('ALTER TABLE contacts ALTER COLUMN contact_kind SET NOT NULL');
    }
  }, HOOK_TIMEOUT);

  it('S7 repair: directory-scoped ownership_conflict dismissal succeeds while manual link/create and mismatched clientId reject', async () => {
    const env = await seedTwoClientSharedDirectory();
    const contactAId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: contactAId,
      client_id: env.clientA,
      full_name: 'Conflict Probe',
      email: 'conflict@shared.test',
      is_inactive: false,
    });

    const queued = await queueEntraOwnershipConflictWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraTenantId: env.entraTenantId,
      entraObjectId: 'obj-conflict-dismiss',
      userPrincipalName: 'conflict@shared.test',
      displayName: 'Conflict User',
      email: 'conflict@shared.test',
      competingOwners: [
        { mappingId: env.mappingA, clientId: env.clientA, matchedCriteria: { groupIds: ['grp-a'], mailDomains: [], upnSuffixes: [], departments: [], companyNames: [], legacyUnrestricted: false } },
        { mappingId: env.mappingB, clientId: env.clientB, matchedCriteria: { groupIds: ['grp-b'], mailDomains: [], upnSuffixes: [], departments: [], companyNames: [], legacyUnrestricted: false } },
      ],
    });
    expect(queued.action).toBe('inserted');

    // Manual link/create resolution MUST still reject with 409 UNSUPPORTED_QUEUE_ITEM_REASON.
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: env.tenantId,
        queueItemId: queued.queueItemId,
        contactNameId: contactAId,
      })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
      httpStatus: 409,
    });
    await expect(
      resolveEntraQueueToNewContact({
        tenantId: env.tenantId,
        queueItemId: queued.queueItemId,
        actor: { user_id: randomUUID(), user_type: 'internal', tenant: env.tenantId } as any,
      })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
      httpStatus: 409,
    });

    // Passing a clientId against a directory-scoped row (client_id IS NULL) MUST reject with 409 CLIENT_MISMATCH.
    await expect(
      dismissEntraQueueItem({
        tenantId: env.tenantId,
        queueItemId: queued.queueItemId,
        clientId: env.clientA,
        userId: randomUUID(),
      })
    ).rejects.toMatchObject({
      code: 'CLIENT_MISMATCH',
      httpStatus: 409,
    });
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queued.queueItemId }).first()).status
    ).toBe('open');

    // Operator dismissal without clientId succeeds on live PostgreSQL.
    const dismissed = await dismissEntraQueueItem({
      tenantId: env.tenantId,
      queueItemId: queued.queueItemId,
      userId: randomUUID(),
      reason: 'verified duplicate rule overlap',
    });
    expect(dismissed).toEqual({ queueItemId: queued.queueItemId, status: 'dismissed' });
    expect(
      await db('entra_contact_reconciliation_queue')
        .where({ tenant: env.tenantId, queue_item_id: queued.queueItemId })
        .first()
    ).toMatchObject({
      status: 'dismissed',
      resolution_action: 'dismissed',
      client_id: null,
    });
  }, HOOK_TIMEOUT);

  it('S7 repair: departure (deactivation & already_inactive) and return for Client A never clear sibling Client B excluded_contact_retained queue rows', async () => {
    const env = await seedTwoClientSharedDirectory();
    const contactAId = randomUUID();
    const contactBId = randomUUID();
    const linkAId = randomUUID();
    const sharedObjId = 'obj-sibling-iso';

    await db('contacts').insert([
      {
        tenant: env.tenantId,
        contact_name_id: contactAId,
        client_id: env.clientA,
        full_name: 'Owner A Contact',
        email: 'iso-a@shared.test',
        is_inactive: false,
      },
      {
        tenant: env.tenantId,
        contact_name_id: contactBId,
        client_id: env.clientB,
        full_name: 'Sibling B Contact',
        email: 'iso-b@shared.test',
        is_inactive: false,
      },
    ]);
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: linkAId,
      contact_name_id: contactAId,
      client_id: env.clientA,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: sharedObjId,
      is_active: true,
      link_status: 'active',
    });

    // Queue open retained-exclusion discrepancies for BOTH Client A and sibling Client B on the same identity.
    const queueA1 = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      entraTenantId: env.entraTenantId,
      entraObjectId: sharedObjId,
      contactNameId: contactAId,
      linkId: linkAId,
      mappingId: env.mappingA,
      mappingRevision: 1,
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });
    const queueB = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId: env.tenantId,
      clientId: env.clientB,
      managedTenantId: env.managedTenantId,
      entraTenantId: env.entraTenantId,
      entraObjectId: sharedObjId,
      contactNameId: contactBId,
      mappingId: env.mappingB,
      mappingRevision: 1,
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });

    const sharedUser = {
      entraTenantId: env.entraTenantId,
      entraObjectId: sharedObjId,
      userPrincipalName: 'iso-a@shared.test',
      email: 'iso-a@shared.test',
      displayName: 'Owner A Contact',
      givenName: 'Owner',
      surname: 'A',
      accountEnabled: false,
      userType: 'Member' as const,
      assignedLicenseCount: 1,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
    };

    // 1. Departure deactivation for Client A clears Client A's row, leaves Client B's open row untouched.
    const depDeactivated = await applyEntraContactDepartureWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientA,
      transition: {
        kind: 'departure',
        identity: { entraTenantId: env.entraTenantId, entraObjectId: sharedObjId },
        departureReason: 'disabled',
        targetClientId: env.clientA,
        targetMappingId: env.mappingA,
        targetMappingRevision: 1,
        user: sharedUser,
        priorOwner: {
          linkId: linkAId,
          contactNameId: contactAId,
          clientId: env.clientA,
          entraTenantId: env.entraTenantId,
          entraObjectId: sharedObjId,
          isActive: true,
          linkStatus: 'active',
        },
      },
      markInactiveWhenDisabled: true,
    });
    expect(depDeactivated.action).toBe('deactivated');
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queueA1.queueItemId }).first()).status
    ).toBe('resolved');
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queueB.queueItemId }).first()).status
    ).toBe('open');

    // 2. Departure already_inactive path for Client A clears Client A's re-queued row, still leaves Client B open.
    const queueA2 = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      entraTenantId: env.entraTenantId,
      entraObjectId: sharedObjId,
      contactNameId: contactAId,
      linkId: linkAId,
      mappingId: env.mappingA,
      mappingRevision: 1,
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });
    const depAlreadyInactive = await applyEntraContactDepartureWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientA,
      transition: {
        kind: 'departure',
        identity: { entraTenantId: env.entraTenantId, entraObjectId: sharedObjId },
        departureReason: 'disabled',
        targetClientId: env.clientA,
        targetMappingId: env.mappingA,
        targetMappingRevision: 1,
        user: sharedUser,
        priorOwner: {
          linkId: linkAId,
          contactNameId: contactAId,
          clientId: env.clientA,
          entraTenantId: env.entraTenantId,
          entraObjectId: sharedObjId,
          isActive: false,
          linkStatus: 'inactive',
        },
      },
      markInactiveWhenDisabled: true,
    });
    expect(depAlreadyInactive.action).toBe('already_inactive');
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queueA2.queueItemId }).first()).status
    ).toBe('resolved');
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queueB.queueItemId }).first()).status
    ).toBe('open');

    // 3. Return reconciliation for Client A clears Client A's re-queued row, still leaves Client B open.
    const queueA3 = await queueExcludedContactRetainedDiscrepancyWithDb(db, {
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      entraTenantId: env.entraTenantId,
      entraObjectId: sharedObjId,
      contactNameId: contactAId,
      linkId: linkAId,
      mappingId: env.mappingA,
      mappingRevision: 1,
      unassignedReason: 'no_matching_rule',
      exclusionReason: 'no_matching_rule',
    });
    const returned = await applyEntraContactReturnWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientA,
      mappingId: env.mappingA,
      expectedMappingRevision: 1,
      priorLink: {
        linkId: linkAId,
        contactNameId: contactAId,
        clientId: env.clientA,
        entraTenantId: env.entraTenantId,
        entraObjectId: sharedObjId,
        isActive: false,
        linkStatus: 'inactive',
      },
      user: {
        entraTenantId: env.entraTenantId,
        entraObjectId: sharedObjId,
        userPrincipalName: 'iso-a@shared.test',
        email: 'iso-a@shared.test',
        displayName: 'Owner A Contact',
        givenName: 'Owner',
        surname: 'A',
        accountEnabled: true,
        userType: 'Member',
        assignedLicenseCount: 1,
        jobTitle: null,
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
    });
    expect(returned.action).toBe('returned');
    expect(returned.reactivated).toBe(true);
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queueA3.queueItemId }).first()).status
    ).toBe('resolved');
    expect(
      (await db('entra_contact_reconciliation_queue').where({ tenant: env.tenantId, queue_item_id: queueB.queueItemId }).first()).status
    ).toBe('open');
  }, HOOK_TIMEOUT);
});
