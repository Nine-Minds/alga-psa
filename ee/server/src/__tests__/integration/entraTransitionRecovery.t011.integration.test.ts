/**
 * PostgreSQL integration tests for Slice S8 ("Stale workers re-evaluate and
 * failed transitions recover"):
 *   Covers plan pl-f9418610 feature F031 and test T011 on an isolated throwaway
 *   PostgreSQL database with full CE + EE migrations (including S8).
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
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

import { upsertEntraContactLinkActive } from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import { executeEntraContactTransferWithDb } from '@ee/lib/integrations/entra/sync/contactTransferCommand';
import {
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  EntraContactLinkGuardError,
  buildExpectedSiblingMappings,
  extractSnapshotWatermarkFromLinkMetadata,
  isEntraStaleTransitionError,
} from '@ee/lib/integrations/entra/sync/transitionCommitGuards';
import { ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE } from '@ee/lib/integrations/entra/sync/clientPortalTransitionEffect';
import { ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE } from '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect';
import {
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  drainPendingEntraTransitionEffectsWithDb,
  listIncompleteEntraTransitionReconciliationsWithDb,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import {
  EntraStaleDirectorySyncExhaustedError,
  executeManagedDirectorySyncWithReevaluation,
  runManagedDirectorySyncWithDb,
} from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { loadManagedDirectorySyncContextWithDb } from '@ee/lib/integrations/entra/sync/syncPlanner';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import {
  markDeletedEntraUsersInactive,
  markDisabledEntraUsersInactive,
  markExcludedEntraUsersInactive,
  type EntraLegacyInactivationPendingIssue,
} from '@ee/lib/integrations/entra/sync/disableHandler';
import { confirmEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import {
  dismissEntraQueueItem,
  queueAmbiguousEntraMatch,
  resolveEntraQueueToExistingContact,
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

function connectTo(database: string, maxPool = 10): Knex {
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

// The hand-written snapshot times below must stay ahead of the real clock, which
// stamps the other snapshots, so they are all placed on tomorrow.
const FIXTURE_DAY = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

let t011SnapshotClockMs = Date.now();
function nextMonotonicSnapshotIso(): string {
  t011SnapshotClockMs = Math.max(Date.now(), t011SnapshotClockMs + 1);
  return new Date(t011SnapshotClockMs).toISOString();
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

describe('Entra stale-worker re-evaluation and failed-transition recovery (S8 — T011, F031)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    dbName = `alga_entra_s8_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    admin = connectTo('postgres', 2);
    await admin.raw(`CREATE DATABASE "${dbName}"`);

    db = connectTo(dbName, 12);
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

  async function seedSharedDirectory(options?: {
    entraTenantId?: string;
    includeClientC?: boolean;
  }) {
    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = options?.entraTenantId ?? `entra-s8-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();
    const clientB = randomUUID();
    const clientC = options?.includeClientC ? randomUUID() : null;
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const mappingC = clientC ? randomUUID() : null;
    const connectionId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S8 MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s8.test`,
    });

    const clientRows = [
      { tenant: tenantId, client_id: clientA, client_name: 'Client Alpha' },
      { tenant: tenantId, client_id: clientB, client_name: 'Client Beta' },
      ...(clientC
        ? [{ tenant: tenantId, client_id: clientC, client_name: 'Client Gamma' }]
        : []),
    ];
    await db('clients').insert(clientRows);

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
      display_name: 'Shared Corp S8',
    });
    await db('entra_sync_settings').insert({
      tenant: tenantId,
      settings_id: randomUUID(),
      sync_enabled: true,
      sync_interval_minutes: 1440,
      field_sync_config: JSON.stringify({ email: true, displayName: true, role: false }),
      user_filter_config: JSON.stringify({
        memberUsersOnly: true,
        deactivateExcludedContacts: true,
      }),
    });

    const mappingRows = [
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
        deactivate_excluded_contacts: null,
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
        deactivate_excluded_contacts: null,
      },
      ...(clientC && mappingC
        ? [
            {
              tenant: tenantId,
              mapping_id: mappingC,
              managed_tenant_id: managedTenantId,
              client_id: clientC,
              mapping_state: 'mapped',
              is_active: true,
              revision: 1,
              partition_criteria: JSON.stringify({
                version: 1,
                groupIds: ['grp-c'],
                emailDomains: [],
                upnSuffixes: [],
                departments: [],
                companyNames: [],
              }),
              deactivate_excluded_contacts: null,
            },
          ]
        : []),
    ];
    await db('entra_client_tenant_mappings').insert(mappingRows);

    return {
      tenantId,
      managedTenantId,
      entraTenantId,
      clientA,
      clientB,
      clientC,
      mappingA,
      mappingB,
      mappingC,
    };
  }

  it('S8 migration up -> down -> up cleanly creates, drops, and recreates entra_transition_pending_effects and valid indexes', async () => {
    const migrationPath = path.join(
      repoRoot,
      'ee',
      'server',
      'migrations',
      '20261222140000_create_entra_transition_pending_effects.cjs'
    );
    const s8Migration = require(migrationPath) as {
      up: (k: Knex) => Promise<void>;
      down: (k: Knex) => Promise<void>;
    };

    const verifyTableAndIndexes = async () => {
      expect(await db.schema.hasTable('entra_transition_pending_effects')).toBe(true);
      const indexes = await db.raw(`
        SELECT c.relname, i.indisunique, i.indisvalid
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.entra_transition_pending_effects'::regclass
      `);
      const byName = new Map<string, { indisunique: boolean; indisvalid: boolean }>();
      for (const row of indexes.rows) {
        byName.set(String(row.relname), {
          indisunique: Boolean(row.indisunique),
          indisvalid: Boolean(row.indisvalid),
        });
      }
      expect(byName.get('ux_entra_transition_pending_effects_dedupe')).toEqual({
        indisunique: true,
        indisvalid: true,
      });
      expect(byName.get('idx_entra_transition_pending_effects_identity')?.indisvalid).toBe(true);
      expect(byName.get('idx_entra_transition_pending_effects_managed_status')?.indisvalid).toBe(
        true
      );
      expect(byName.get('idx_entra_transition_pending_effects_transition')?.indisvalid).toBe(true);
    };

    await verifyTableAndIndexes();

    // Down cleanly drops table & indexes
    await s8Migration.down(db);
    expect(await db.schema.hasTable('entra_transition_pending_effects')).toBe(false);

    // Up cleanly recreates everything
    await s8Migration.up(db);
    await verifyTableAndIndexes();

    // Re-running up is idempotent
    await s8Migration.up(db);
    await verifyTableAndIndexes();

    // Verify default registry includes the built-in S10 client-portal and S11 co-managed seat handlers
    expect(defaultEntraTransitionEffectRegistry.size).toBe(2);
    expect(defaultEntraTransitionEffectRegistry.listEffectTypes()).toEqual([
      ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    ]);
  }, HOOK_TIMEOUT);

  it('T011: concurrent A vs B workers with outdated sibling mapping revision and stale snapshot serialize, reject stale writes, re-evaluate, and prevent last-writer-win', async () => {
    const env = await seedSharedDirectory();
    const userObjId = 'obj-race-alice';
    const userEmail = 'alice.race@shared.test';

    // 1. Seed initial active link on Client A at snapshot T0.
    const t0 = `${FIXTURE_DAY}T10:00:00.000Z`;
    const snap0 = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [buildSnapshotUser(env.entraTenantId, userObjId, userEmail, { displayName: 'Alice T0' })],
      {
        snapshotId: 'snap-t0',
        revision: 'rev-t0',
        collectedAt: t0,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [userObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      nowMs: Date.parse(t0),
      collectSnapshot: async () => snap0,
    });

    const initialLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: userObjId })
      .first();
    expect(initialLink).toMatchObject({
      client_id: env.clientA,
      is_active: true,
      link_status: 'active',
    });
    expect(extractSnapshotWatermarkFromLinkMetadata(initialLink.metadata)).toEqual({
      lastSnapshotId: 'snap-t0',
      lastSnapshotRevision: 'rev-t0',
      lastSnapshotCollectedAt: t0,
    });

    // Attach a ticket to Alice's Client A contact to prove ticket history survives the race.
    const ticketId = randomUUID();
    await db('tickets').insert({
      tenant: env.tenantId,
      ticket_id: ticketId,
      ticket_number: `TKT-RACE-${randomUUID().slice(0, 6)}`,
      title: 'Alice Race Ticket',
      client_id: env.clientA,
      contact_name_id: initialLink.contact_name_id,
    });

    // 2. Bump sibling mapping B's revision (1 -> 2) and move Alice to grp-b in the latest snapshot T2.
    await db('entra_client_tenant_mappings')
      .where({ tenant: env.tenantId, mapping_id: env.mappingB })
      .update({ revision: 2 });

    const staleSiblings = buildExpectedSiblingMappings([
      { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
      { mappingId: env.mappingB, clientId: env.clientB, revision: 1 }, // outdated!
    ]);

    const t1Stale = `${FIXTURE_DAY}T10:01:00.000Z`;
    const t2Fresh = `${FIXTURE_DAY}T10:05:00.000Z`;

    const staleSnapshotForA = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [buildSnapshotUser(env.entraTenantId, userObjId, userEmail, { displayName: 'Alice Stale A' })],
      {
        snapshotId: 'snap-t1-stale',
        revision: 'rev-t1',
        collectedAt: t1Stale,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [userObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    const freshSnapshotForB = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [buildSnapshotUser(env.entraTenantId, userObjId, userEmail, { displayName: 'Alice Fresh B' })],
      {
        snapshotId: 'snap-t2-fresh',
        revision: 'rev-t2',
        collectedAt: t2Fresh,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [userObjId], pages: 1 },
        },
      }
    );

    // 3. Race Worker A (stale sibling revision + stale snapshot T1 on attempt 0; gets fresh snapshot T2 on re-evaluation)
    //    concurrently against Worker B (live revision 2 + fresh snapshot T2)!
    const workerAReevalEvents: Array<{ attempt: number; code: string; refreshSnapshot: boolean }> =
      [];

    const [workerAResult, workerBResult] = await Promise.all([
      runManagedDirectorySyncWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        nowMs: Date.parse(t2Fresh),
        initialExpectedSiblingMappings: staleSiblings,
        collectSnapshot: async (_ctx, attempt) =>
          attempt === 0 ? staleSnapshotForA : freshSnapshotForB,
        onStaleReevaluation: ({ attempt, error, refreshSnapshot }) => {
          workerAReevalEvents.push({ attempt, code: error.code, refreshSnapshot });
        },
      }),
      runManagedDirectorySyncWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        nowMs: Date.parse(t2Fresh),
        collectSnapshot: async () => freshSnapshotForB,
      }),
    ]);

    // Worker A MUST have been rejected on its stale attempt and re-evaluated cleanly.
    expect(workerAResult.reevaluations).toBeGreaterThanOrEqual(1);
    expect(workerAReevalEvents.length).toBeGreaterThanOrEqual(1);
    expect(
      workerAResult.staleErrorCodesEncountered.some((code) =>
        ['STALE_SIBLING_MAPPINGS', 'STALE_SNAPSHOT', 'PRIOR_OWNER_MISMATCH', 'FOREIGN_OWNER'].includes(
          code
        )
      )
    ).toBe(true);
    expect(workerBResult.result).toBeDefined();

    // Single canonical link invariant: exactly 1 link pointing to Client B with fresh watermark T2!
    const linksAfter = await db('entra_contact_links').where({
      tenant: env.tenantId,
      entra_object_id: userObjId,
    });
    expect(linksAfter).toHaveLength(1);
    expect(linksAfter[0]).toMatchObject({
      client_id: env.clientB,
      is_active: true,
      link_status: 'active',
    });
    expect(extractSnapshotWatermarkFromLinkMetadata(linksAfter[0].metadata)).toEqual({
      lastSnapshotId: 'snap-t2-fresh',
      lastSnapshotRevision: 'rev-t2',
      lastSnapshotCollectedAt: t2Fresh,
    });

    // Ticket on Client A contact remains completely untouched.
    const ticketAfter = await db('tickets')
      .where({ tenant: env.tenantId, ticket_id: ticketId })
      .first();
    expect(ticketAfter).toMatchObject({
      client_id: env.clientA,
      contact_name_id: initialLink.contact_name_id,
    });

    // 4. Direct stale snapshot check: older snapshot T1 with current revisions is rejected with STALE_SNAPSHOT,
    //    while idempotent replay of the exact committed snapshot (snap-t2-fresh, rev-t2) succeeds!
    const liveContext = await loadManagedDirectorySyncContextWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    const liveSiblings = buildExpectedSiblingMappings(liveContext!.mappings);

    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          clientId: env.clientB,
          contactNameId: String(linksAfter[0].contact_name_id),
          mappingId: env.mappingB,
          expectedMappingRevision: 2,
          expectedSiblingMappings: liveSiblings,
          snapshotFreshness: {
            snapshotId: 'snap-older-than-t2',
            snapshotRevision: 'rev-older',
            snapshotCollectedAt: t1Stale,
            snapshotComplete: true,
          },
          user: buildSnapshotUser(env.entraTenantId, userObjId, userEmail),
        })
      )
    ).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });

    // Same snapshot replay succeeds idempotently.
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          clientId: env.clientB,
          contactNameId: String(linksAfter[0].contact_name_id),
          mappingId: env.mappingB,
          expectedMappingRevision: 2,
          expectedSiblingMappings: liveSiblings,
          snapshotFreshness: {
            snapshotId: 'snap-t2-fresh',
            snapshotRevision: 'rev-t2',
            snapshotCollectedAt: t2Fresh,
            snapshotComplete: true,
          },
          user: buildSnapshotUser(env.entraTenantId, userObjId, userEmail),
        })
      )
    ).resolves.toBeUndefined();

    // 5. Concurrent brand-new identity join race (no entra_contact_links row exists yet):
    //    pg_advisory_xact_lock serializes both workers so zero duplicate contacts are created.
    const newbieObjId = 'obj-brand-new-race';
    const newbieEmail = 'newbie.race@shared.test';
    const newbieSnap = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, userObjId, userEmail),
        buildSnapshotUser(env.entraTenantId, newbieObjId, newbieEmail),
      ],
      {
        snapshotId: 'snap-t3-newbie',
        revision: 'rev-t3',
        collectedAt: `${FIXTURE_DAY}T10:10:00.000Z`,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [newbieObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [userObjId], pages: 1 },
        },
      }
    );

    const t3NewbieMs = Date.parse(`${FIXTURE_DAY}T10:10:00.000Z`);
    await Promise.all([
      runManagedDirectorySyncWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        nowMs: t3NewbieMs,
        collectSnapshot: async () => newbieSnap,
      }),
      runManagedDirectorySyncWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        nowMs: t3NewbieMs,
        collectSnapshot: async () => newbieSnap,
      }),
    ]);

    const newbieLinks = await db('entra_contact_links').where({
      tenant: env.tenantId,
      entra_object_id: newbieObjId,
    });
    const newbieContacts = await db('contacts').where({
      tenant: env.tenantId,
      client_id: env.clientA,
      email: newbieEmail,
    });
    expect(newbieLinks).toHaveLength(1);
    expect(newbieContacts).toHaveLength(1);

    // 6. Bounded re-evaluation exhaustion surfaces EntraStaleDirectorySyncExhaustedError
    await expect(
      executeManagedDirectorySyncWithReevaluation({
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        maxReevaluations: 2,
        loadContext: async () => liveContext,
        collectSnapshot: async () => newbieSnap,
        applyPlan: async () => {
          throw new EntraContactLinkGuardError('STALE_SIBLING_MAPPINGS', 'persistently stale');
        },
      })
    ).rejects.toBeInstanceOf(EntraStaleDirectorySyncExhaustedError);
  }, HOOK_TIMEOUT);

  it('T011 / F031: mid-transaction failure rolls back cleanly; post-commit block failure holds link pending_reconciliation, blocks enable, surfaces readable list, and replays idempotently', async () => {
    const env = await seedSharedDirectory({ includeClientC: true });
    const moveObjId = 'obj-move-recover';
    const moveEmail = 'recover.user@shared.test';
    const siblingObjId = 'obj-sibling-gamma';
    const siblingEmail = 'gamma.steady@shared.test';

    // Seed move user on Client A and unrelated steady user on Client C.
    const t0 = `${FIXTURE_DAY}T11:00:00.000Z`;
    const snapInitial = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, moveObjId, moveEmail, { displayName: 'Recover User' }),
        buildSnapshotUser(env.entraTenantId, siblingObjId, siblingEmail, {
          displayName: 'Gamma User',
        }),
      ],
      {
        snapshotId: 'snap-rec-0',
        revision: 'rev-rec-0',
        collectedAt: t0,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [moveObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
          'grp-c': { status: 'known', groupId: 'grp-c', memberObjectIds: [siblingObjId], pages: 1 },
        },
      }
    );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      nowMs: Date.parse(t0),
      collectSnapshot: async () => snapInitial,
    });

    const sourceLinkBefore = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: moveObjId })
      .first();
    const siblingLinkBefore = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: siblingObjId })
      .first();
    expect(sourceLinkBefore.client_id).toBe(env.clientA);
    expect(siblingLinkBefore.client_id).toBe(env.clientC);

    // Seed a ticket on source contact A to verify ticket history is preserved across failures & replay.
    const ticketId = randomUUID();
    await db('tickets').insert({
      tenant: env.tenantId,
      ticket_id: ticketId,
      ticket_number: `TKT-REC-${randomUUID().slice(0, 6)}`,
      title: 'Recovery Source Ticket',
      client_id: env.clientA,
      contact_name_id: sourceLinkBefore.contact_name_id,
    });

    const liveContext = await loadManagedDirectorySyncContextWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    const liveSiblings = buildExpectedSiblingMappings(liveContext!.mappings);

    // ------------------------------------------------------------------------
    // Part 1: Simulated mid-transaction DB failure rolls back cleanly
    // ------------------------------------------------------------------------
    await db.raw(`
      CREATE OR REPLACE FUNCTION pg_temp.fail_entra_transition_insert()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.entra_object_id = '${moveObjId}' THEN
          RAISE EXCEPTION 'Simulated mid-transfer DB failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.raw(`
      CREATE TRIGGER trg_fail_entra_transition_insert
      BEFORE INSERT ON entra_contact_link_transitions
      FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_entra_transition_insert();
    `);

    const registry = new EntraTransitionEffectRegistry();
    const executedEvents: string[] = [];
    let shouldFailSecondBlock = true;

    registry.register({
      effectType: 'mock_portal_block',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'mock_portal_block',
                phase: 'block',
                dedupeKey: `${ctx.transitionId}:mock_portal_block`,
                payload: { sourceClientId: ctx.sourceClientId },
              },
            ]
          : [],
      execute: async (effect) => {
        executedEvents.push(`block:portal:${effect.effectId}`);
      },
    });

    registry.register({
      effectType: 'mock_seat_block',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'mock_seat_block',
                phase: 'block',
                dedupeKey: `${ctx.transitionId}:mock_seat_block`,
                payload: { sourceContactNameId: ctx.sourceContactNameId },
              },
            ]
          : [],
      execute: async (effect) => {
        executedEvents.push(`block:seat:${effect.effectId}`);
        if (shouldFailSecondBlock) {
          throw Object.assign(new Error('Co-managed seat service unavailable'), {
            code: 'SEAT_SVC_UNAVAILABLE',
          });
        }
      },
    });

    registry.register({
      effectType: 'mock_portal_enable',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'mock_portal_enable',
                phase: 'enable',
                dedupeKey: `${ctx.transitionId}:mock_portal_enable`,
                payload: { destinationClientId: ctx.destinationClientId },
              },
            ]
          : [],
      execute: async (effect) => {
        executedEvents.push(`enable:portal:${effect.effectId}`);
      },
    });

    try {
      await expect(
        executeEntraContactTransferWithDb(db, {
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          fromClientId: env.clientA,
          fromContactNameId: String(sourceLinkBefore.contact_name_id),
          fromLinkId: String(sourceLinkBefore.link_id),
          fromMappingId: env.mappingA,
          expectedFromMappingRevision: 1,
          toClientId: env.clientB,
          toMappingId: env.mappingB,
          expectedToMappingRevision: 1,
          expectedSiblingMappings: liveSiblings,
          user: buildSnapshotUser(env.entraTenantId, moveObjId, moveEmail),
          snapshotId: 'snap-mid-fail',
          snapshotRevision: 'rev-mid-fail',
          snapshotCollectedAt: `${FIXTURE_DAY}T11:05:00.000Z`,
          snapshotComplete: true,
          effectRegistry: registry,
        })
      ).rejects.toThrow(/Simulated mid-transfer DB failure/);
    } finally {
      await db.raw(`DROP TRIGGER IF EXISTS trg_fail_entra_transition_insert ON entra_contact_link_transitions`);
    }

    // Verify complete rollback: A intact, B untouched, 0 transitions, 0 pending effects!
    const linkAfterRollback = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: moveObjId })
      .first();
    expect(linkAfterRollback).toMatchObject({
      client_id: env.clientA,
      contact_name_id: sourceLinkBefore.contact_name_id,
      is_active: true,
      link_status: 'active',
    });
    const sourceContactAfterRollback = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: sourceLinkBefore.contact_name_id })
      .first();
    expect(sourceContactAfterRollback.is_inactive).toBe(false);
    expect(sourceContactAfterRollback.email).toBe(moveEmail);
    const destContactsAfterRollback = await db('contacts').where({
      tenant: env.tenantId,
      client_id: env.clientB,
    });
    expect(destContactsAfterRollback).toHaveLength(0);
    const effectsAfterRollback = await db('entra_transition_pending_effects').where({
      tenant: env.tenantId,
      entra_object_id: moveObjId,
    });
    expect(effectsAfterRollback).toHaveLength(0);

    // ------------------------------------------------------------------------
    // Part 2: Post-commit `block` effect failure -> pending_reconciliation -> replay recovery
    // ------------------------------------------------------------------------
    const tTransfer = `${FIXTURE_DAY}T11:10:00.000Z`;
    const transferRes = await executeEntraContactTransferWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      fromClientId: env.clientA,
      fromContactNameId: String(sourceLinkBefore.contact_name_id),
      fromLinkId: String(sourceLinkBefore.link_id),
      fromMappingId: env.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: env.clientB,
      toMappingId: env.mappingB,
      expectedToMappingRevision: 1,
      expectedSiblingMappings: liveSiblings,
      user: buildSnapshotUser(env.entraTenantId, moveObjId, moveEmail),
      snapshotId: 'snap-rec-transfer',
      snapshotRevision: 'rev-rec-transfer',
      snapshotCollectedAt: tTransfer,
      snapshotComplete: true,
      effectRegistry: registry,
    });

    expect(transferRes.action).toBe('transferred');
    if (transferRes.action !== 'transferred') throw new Error('expected transferred');
    expect(transferRes.linkStatus).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
    expect(transferRes.pendingEffectIds).toHaveLength(3);

    // Invariant: NEVER active in both A and B! Source A is inactive, canonical link on B is pending_reconciliation!
    const linkWhilePending = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: moveObjId })
      .first();
    expect(linkWhilePending).toMatchObject({
      client_id: env.clientB,
      contact_name_id: transferRes.toContactNameId,
      is_active: false,
      link_status: 'pending_reconciliation',
    });
    const sourceContactAfterTransfer = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: sourceLinkBefore.contact_name_id })
      .first();
    expect(sourceContactAfterTransfer.is_inactive).toBe(true);
    expect(sourceContactAfterTransfer.entra_sync_status_reason).toBe('transferred_out');

    // A racing normal write while pending_reconciliation MUST be refused with PENDING_RECONCILIATION!
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          clientId: env.clientB,
          contactNameId: transferRes.toContactNameId,
          mappingId: env.mappingB,
          expectedMappingRevision: 1,
          expectedSiblingMappings: liveSiblings,
          user: buildSnapshotUser(env.entraTenantId, moveObjId, moveEmail),
        })
      )
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });

    // Drain Pass 1: mock_portal_block completes, mock_seat_block fails -> enable MUST NOT run, link stays pending!
    const drain1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      nowMs: Date.parse(`${FIXTURE_DAY}T11:11:00.000Z`),
    });
    expect(drain1.completed).toBe(1);
    expect(drain1.failed).toBe(1);
    expect(drain1.linksPromoted).toBe(0);
    expect(drain1.blockedByIncompleteBlockPhase).toBe(1);
    expect(executedEvents.filter((e) => e.startsWith('block:portal:'))).toHaveLength(1);
    expect(executedEvents.filter((e) => e.startsWith('block:seat:'))).toHaveLength(1);
    expect(executedEvents.filter((e) => e.startsWith('enable:portal:'))).toHaveLength(0);

    const linkStillPending = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: moveObjId })
      .first();
    expect(linkStillPending).toMatchObject({
      is_active: false,
      link_status: 'pending_reconciliation',
    });

    // Incomplete reconciliations reader surfaces the failed block & blocked enable with client names (no raw UUIDs required by UI).
    const incompleteBeforeReplay = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(incompleteBeforeReplay).toHaveLength(2);
    const failedBlockItem = incompleteBeforeReplay.find((item) => item.effectType === 'mock_seat_block');
    const pendingEnableItem = incompleteBeforeReplay.find(
      (item) => item.effectType === 'mock_portal_enable'
    );
    expect(failedBlockItem).toMatchObject({
      transitionId: transferRes.transitionId,
      transitionKind: 'transfer',
      phase: 'block',
      status: 'failed',
      attemptCount: 1,
      lastError: 'Co-managed seat service unavailable',
      lastErrorCode: 'SEAT_SVC_UNAVAILABLE',
      sourceClientName: 'Client Alpha',
      destinationClientName: 'Client Beta',
      linkStatus: 'pending_reconciliation',
      linkIsActive: false,
      blockedByIncompleteBlockPhase: false,
    });
    expect(pendingEnableItem).toMatchObject({
      transitionId: transferRes.transitionId,
      phase: 'enable',
      status: 'pending',
      sourceClientName: 'Client Alpha',
      destinationClientName: 'Client Beta',
      blockedByIncompleteBlockPhase: true,
    });

    // Replay recovery: mock_seat_block now succeeds. Run via runManagedDirectorySyncWithDb (with ignoreDrainBackoff=true)
    // to verify end-to-end recovery + sync convergence!
    shouldFailSecondBlock = false;
    const snapAfterMove = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, moveObjId, moveEmail, { displayName: 'Recover User' }),
        buildSnapshotUser(env.entraTenantId, siblingObjId, siblingEmail, {
          displayName: 'Gamma User',
        }),
      ],
      {
        snapshotId: 'snap-rec-converge',
        revision: 'rev-rec-converge',
        collectedAt: `${FIXTURE_DAY}T11:15:00.000Z`,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [moveObjId], pages: 1 },
          'grp-c': { status: 'known', groupId: 'grp-c', memberObjectIds: [siblingObjId], pages: 1 },
        },
      }
    );

    const recoveryRun = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      effectRegistry: registry,
      ignoreDrainBackoff: true,
      nowMs: Date.parse(`${FIXTURE_DAY}T11:15:00.000Z`),
      collectSnapshot: async () => snapAfterMove,
    });

    expect(recoveryRun.preDrainResult).toMatchObject({
      completed: 2, // mock_seat_block + mock_portal_enable
      failed: 0,
      linksPromoted: 1,
      blockedByIncompleteBlockPhase: 0,
    });

    // Completed mock_portal_block was NEVER re-executed! Strict order: blocks before enable!
    expect(executedEvents.filter((e) => e.startsWith('block:portal:'))).toHaveLength(1);
    expect(executedEvents.filter((e) => e.startsWith('block:seat:'))).toHaveLength(2);
    expect(executedEvents.filter((e) => e.startsWith('enable:portal:'))).toHaveLength(1);
    const lastBlockIndex = Math.max(
      ...executedEvents
        .map((e, i) => (e.startsWith('block:') ? i : -1))
        .filter((i) => i >= 0)
    );
    const firstEnableIndex = executedEvents.findIndex((e) => e.startsWith('enable:'));
    expect(firstEnableIndex).toBeGreaterThan(lastBlockIndex);

    // Canonical link is now active on Client B!
    const linkRecovered = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: moveObjId })
      .first();
    expect(linkRecovered).toMatchObject({
      client_id: env.clientB,
      contact_name_id: transferRes.toContactNameId,
      is_active: true,
      link_status: 'active',
    });

    // Incomplete reconciliations list is now empty!
    const incompleteAfterReplay = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(incompleteAfterReplay).toEqual([]);

    // Replaying drain again is a pure idempotent no-op (zero handler calls).
    const countBeforeSecondReplay = executedEvents.length;
    const drainNoop = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      ignoreBackoff: true,
    });
    expect(drainNoop.processed).toBe(0);
    expect(executedEvents.length).toBe(countBeforeSecondReplay);

    // Source Client A ticket, contact history, and unrelated sibling Client C remain completely untouched!
    const ticketAfter = await db('tickets')
      .where({ tenant: env.tenantId, ticket_id: ticketId })
      .first();
    expect(ticketAfter).toMatchObject({
      client_id: env.clientA,
      contact_name_id: sourceLinkBefore.contact_name_id,
    });
    const siblingLinkAfter = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: siblingObjId })
      .first();
    expect(siblingLinkAfter).toMatchObject({
      link_id: siblingLinkBefore.link_id,
      client_id: env.clientC,
      contact_name_id: siblingLinkBefore.contact_name_id,
      is_active: true,
      link_status: 'active',
    });
  }, HOOK_TIMEOUT);

  it('T011: two PSA tenants sharing the same external entra_tenant_id and entra_object_id remain completely isolated across pending effects, incomplete reconciliations, and snapshot watermarks', async () => {
    const sharedEntraTenantId = `entra-shared-iso-${randomUUID().slice(0, 8)}`;
    const sharedObjectId = 'obj-shared-person-1';
    const sharedEmail = 'shared.person@external.test';

    const tenant1 = await seedSharedDirectory({ entraTenantId: sharedEntraTenantId });
    const tenant2 = await seedSharedDirectory({ entraTenantId: sharedEntraTenantId });

    const snapT1Initial = buildSnapshot(
      tenant1.managedTenantId,
      sharedEntraTenantId,
      [buildSnapshotUser(sharedEntraTenantId, sharedObjectId, sharedEmail)],
      {
        snapshotId: 'snap-iso-t1-init',
        revision: 'rev-1',
        collectedAt: `${FIXTURE_DAY}T12:00:00.000Z`,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [sharedObjectId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenant1.tenantId,
      managedTenantId: tenant1.managedTenantId,
      nowMs: Date.parse(`${FIXTURE_DAY}T12:00:00.000Z`),
      collectSnapshot: async () => snapT1Initial,
    });

    const t1Link = await db('entra_contact_links')
      .where({ tenant: tenant1.tenantId, entra_object_id: sharedObjectId })
      .first();

    // Put Tenant 1's identity into pending_reconciliation with a FUTURE snapshot watermark (12:30Z) and a failing block effect!
    const failingRegistry = new EntraTransitionEffectRegistry();
    failingRegistry.register({
      effectType: 'iso_block',
      plan: (ctx) => [
        {
          effectType: 'iso_block',
          phase: 'block',
          dedupeKey: `${ctx.transitionId}:iso_block`,
        },
      ],
      execute: async () => {
        throw new Error('tenant1 failure');
      },
    });

    await executeEntraContactTransferWithDb(db, {
      tenantId: tenant1.tenantId,
      managedTenantId: tenant1.managedTenantId,
      fromClientId: tenant1.clientA,
      fromContactNameId: String(t1Link.contact_name_id),
      fromLinkId: String(t1Link.link_id),
      fromMappingId: tenant1.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: tenant1.clientB,
      toMappingId: tenant1.mappingB,
      expectedToMappingRevision: 1,
      user: buildSnapshotUser(sharedEntraTenantId, sharedObjectId, sharedEmail),
      snapshotId: 'snap-iso-t1-future',
      snapshotRevision: 'rev-future',
      snapshotCollectedAt: `${FIXTURE_DAY}T12:30:00.000Z`,
      snapshotComplete: true,
      effectRegistry: failingRegistry,
    });

    await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: tenant1.tenantId,
      managedTenantId: tenant1.managedTenantId,
      registry: failingRegistry,
    });

    // Tenant 2 MUST NOT see Tenant 1's incomplete reconciliations.
    const t1Incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: tenant1.tenantId,
    });
    const t2Incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: tenant2.tenantId,
    });
    expect(t1Incomplete).toHaveLength(1);
    expect(t2Incomplete).toEqual([]);

    // Tenant 2 MUST NOT be blocked by Tenant 1's pending_reconciliation or newer watermark (12:30Z)
    // and can commit an earlier snapshot (12:05Z) cleanly!
    const snapT2Earlier = buildSnapshot(
      tenant2.managedTenantId,
      sharedEntraTenantId,
      [buildSnapshotUser(sharedEntraTenantId, sharedObjectId, sharedEmail)],
      {
        snapshotId: 'snap-iso-t2-earlier',
        revision: 'rev-t2',
        collectedAt: `${FIXTURE_DAY}T12:05:00.000Z`,
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [sharedObjectId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenant2.tenantId,
      managedTenantId: tenant2.managedTenantId,
      nowMs: Date.parse(`${FIXTURE_DAY}T12:05:00.000Z`),
      collectSnapshot: async () => snapT2Earlier,
    });

    const t2Link = await db('entra_contact_links')
      .where({ tenant: tenant2.tenantId, entra_object_id: sharedObjectId })
      .first();
    expect(t2Link).toMatchObject({
      client_id: tenant2.clientA,
      is_active: true,
      link_status: 'active',
    });
    expect(extractSnapshotWatermarkFromLinkMetadata(t2Link.metadata)).toEqual({
      lastSnapshotId: 'snap-iso-t2-earlier',
      lastSnapshotRevision: 'rev-t2',
      lastSnapshotCollectedAt: `${FIXTURE_DAY}T12:05:00.000Z`,
    });

    // Tenant 1's link remains pending_reconciliation and untouched by Tenant 2's drain or sync.
    const t2Drain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: tenant2.tenantId,
      registry: failingRegistry,
      ignoreBackoff: true,
    });
    expect(t2Drain.processed).toBe(0);

    const t1LinkAfter = await db('entra_contact_links')
      .where({ tenant: tenant1.tenantId, entra_object_id: sharedObjectId })
      .first();
    expect(t1LinkAfter).toMatchObject({
      client_id: tenant1.clientB,
      is_active: false,
      link_status: 'pending_reconciliation',
    });

    // Verify isEntraStaleTransitionError sanity
    expect(isEntraStaleTransitionError(new EntraContactLinkGuardError('STALE_SNAPSHOT', 'x'))).toBe(
      true
    );
  }, HOOK_TIMEOUT);

  it('T011 / F031: reclaims crashed in_progress block effect after lease expiry, scopes drainage by managedTenantId/transitionId across directories, and isolates PENDING_RECONCILIATION in departure/exclusion slices', async () => {
    // 1. Seed two directories (M1 and M2) under the SAME PSA tenant to verify directory/transition drain scoping.
    const env1 = await seedSharedDirectory();
    const managedTenant2 = randomUUID();
    const entraTenant2 = `entra-s8-m2-${randomUUID().slice(0, 8)}`;
    const clientM2 = randomUUID();
    const mappingM2 = randomUUID();

    await db('clients').insert({
      tenant: env1.tenantId,
      client_id: clientM2,
      client_name: 'Client M2',
    });
    await db('entra_managed_tenants').insert({
      tenant: env1.tenantId,
      managed_tenant_id: managedTenant2,
      entra_tenant_id: entraTenant2,
      display_name: 'Second Directory M2',
    });
    await db('entra_client_tenant_mappings').insert({
      tenant: env1.tenantId,
      mapping_id: mappingM2,
      managed_tenant_id: managedTenant2,
      client_id: clientM2,
      mapping_state: 'mapped',
      is_active: true,
      revision: 1,
      partition_criteria: null,
      deactivate_excluded_contacts: null,
    });

    // Insert a pending_reconciliation canonical link in M2 whose block effects are already completed (crash right before promotion).
    const m2ContactId = randomUUID();
    const m2LinkId = randomUUID();
    const m2TransitionId = randomUUID();
    await db('contacts').insert({
      tenant: env1.tenantId,
      contact_name_id: m2ContactId,
      client_id: clientM2,
      full_name: 'M2 Pending Contact',
      email: 'm2.pending@shared.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env1.tenantId,
      link_id: m2LinkId,
      contact_name_id: m2ContactId,
      client_id: clientM2,
      entra_tenant_id: entraTenant2,
      entra_object_id: 'obj-m2-pending',
      link_status: 'pending_reconciliation',
      is_active: false,
      metadata: db.raw('?::jsonb', [
        JSON.stringify({ pendingReconciliationTransitionId: m2TransitionId }),
      ]),
    });

    // 2. Seed M1 user on Client A and transfer to Client B with block + enable effects, then simulate worker crash
    //    leaving the block effect stranded in `status = 'in_progress'`.
    const crashObjId = 'obj-crash-lease';
    const crashEmail = 'crash.lease@shared.test';
    const initialCrashSeedIso = '2026-12-22T13:55:00.000Z';
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      nowMs: Date.parse(initialCrashSeedIso),
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          env1.entraTenantId,
          [buildSnapshotUser(env1.entraTenantId, crashObjId, crashEmail)],
          {
            collectedAt: initialCrashSeedIso,
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [crashObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const sourceLink = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, entra_object_id: crashObjId })
      .first();

    const executed: string[] = [];
    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'crash_block',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'crash_block',
                phase: 'block',
                dedupeKey: `${ctx.transitionId}:crash_block`,
              },
            ]
          : [],
      execute: async (effect) => {
        executed.push(`block:${effect.effectId}`);
      },
    });
    registry.register({
      effectType: 'crash_enable',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'crash_enable',
                phase: 'enable',
                dedupeKey: `${ctx.transitionId}:crash_enable`,
              },
            ]
          : [],
      execute: async (effect) => {
        executed.push(`enable:${effect.effectId}`);
      },
    });

    const transfer = await executeEntraContactTransferWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      fromClientId: env1.clientA,
      fromContactNameId: String(sourceLink.contact_name_id),
      fromLinkId: String(sourceLink.link_id),
      fromMappingId: env1.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: env1.clientB,
      toMappingId: env1.mappingB,
      expectedToMappingRevision: 1,
      user: buildSnapshotUser(env1.entraTenantId, crashObjId, crashEmail),
      snapshotId: 'snap-crash',
      snapshotRevision: 'rev-crash',
      snapshotCollectedAt: nextMonotonicSnapshotIso(),
      snapshotComplete: true,
      nowMs: Date.parse('2026-12-22T14:00:00.000Z'),
      effectRegistry: registry,
    });
    expect(transfer.action).toBe('transferred');
    if (transfer.action !== 'transferred') throw new Error('expected transferred');

    // Simulate worker crash mid-handler: block row is stuck in_progress at 14:00:00Z.
    const crashTimeIso = `${FIXTURE_DAY}T14:00:00.000Z`;
    await db('entra_transition_pending_effects')
      .where({
        tenant: env1.tenantId,
        transition_id: transfer.transitionId,
        phase: 'block',
      })
      .update({
        status: 'in_progress',
        attempt_count: 1,
        last_attempted_at: crashTimeIso,
        updated_at: crashTimeIso,
      });

    // 2a. Drain within lease (14:02Z, lease 5 min) scoped to M1:
    //     - Does NOT double-claim M1's active in_progress block effect.
    //     - Does NOT promote M2's pending_reconciliation link!
    const drainWithinLease = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      registry,
      inProgressLeaseMs: 5 * 60_000,
      nowMs: Date.parse(`${FIXTURE_DAY}T14:02:00.000Z`),
    });
    expect(drainWithinLease.processed).toBe(0);
    expect(drainWithinLease.linksPromoted).toBe(0);
    expect(drainWithinLease.blockedByIncompleteBlockPhase).toBe(1);
    expect(executed).toEqual([]);

    const m2LinkStillPending = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: m2LinkId })
      .first();
    expect(m2LinkStillPending.link_status).toBe('pending_reconciliation');
    expect(m2LinkStillPending.is_active).toBe(false);

    // 3. Before reclaiming M1's crashed block effect, prove per-item isolation in executeEntraSync:
    //    Seed a healthy sibling user in Client B, then run a departure slice containing BOTH
    //    the pending_reconciliation user AND the healthy sibling -> healthy sibling deactivates cleanly
    //    while pending_reconciliation is recorded in failed + userIssues without aborting the slice!
    const healthySiblingObjId = 'obj-healthy-dep';
    const healthySiblingEmail = 'healthy.dep@shared.test';
    const healthyContactId = randomUUID();
    const healthyLinkId = randomUUID();
    await db('contacts').insert({
      tenant: env1.tenantId,
      contact_name_id: healthyContactId,
      client_id: env1.clientB,
      full_name: 'Healthy Sibling',
      email: healthySiblingEmail,
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env1.tenantId,
      link_id: healthyLinkId,
      contact_name_id: healthyContactId,
      client_id: env1.clientB,
      entra_tenant_id: env1.entraTenantId,
      entra_object_id: healthySiblingObjId,
      link_status: 'active',
      is_active: true,
    });

    const departureSliceResult = await executeEntraSync({
      tenantId: env1.tenantId,
      clientId: env1.clientB,
      managedTenantId: env1.managedTenantId,
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: true,
      departureTransitions: [
        {
          kind: 'departure',
          identity: { entraTenantId: env1.entraTenantId, entraObjectId: crashObjId },
          departureReason: 'disabled',
          targetClientId: env1.clientB,
          targetMappingId: env1.mappingB,
          targetMappingRevision: 1,
          priorOwner: {
            linkId: transfer.linkId,
            contactNameId: transfer.toContactNameId,
            clientId: env1.clientB,
            entraTenantId: env1.entraTenantId,
            entraObjectId: crashObjId,
            isActive: false,
            linkStatus: 'pending_reconciliation',
          },
          user: buildSnapshotUser(env1.entraTenantId, crashObjId, crashEmail, {
            accountEnabled: false,
          }),
        },
        {
          kind: 'departure',
          identity: { entraTenantId: env1.entraTenantId, entraObjectId: healthySiblingObjId },
          departureReason: 'disabled',
          targetClientId: env1.clientB,
          targetMappingId: env1.mappingB,
          targetMappingRevision: 1,
          priorOwner: {
            linkId: healthyLinkId,
            contactNameId: healthyContactId,
            clientId: env1.clientB,
            entraTenantId: env1.entraTenantId,
            entraObjectId: healthySiblingObjId,
            isActive: true,
            linkStatus: 'active',
          },
          user: buildSnapshotUser(env1.entraTenantId, healthySiblingObjId, healthySiblingEmail, {
            accountEnabled: false,
          }),
        },
      ],
    });

    expect(departureSliceResult.counters.failed).toBe(1);
    expect(departureSliceResult.counters.inactivated).toBe(1);
    expect(departureSliceResult.userIssues.map((i) => i.entraObjectId)).toEqual([crashObjId]);
    const healthyContactAfter = await db('contacts')
      .where({ tenant: env1.tenantId, contact_name_id: healthyContactId })
      .first();
    expect(healthyContactAfter.is_inactive).toBe(true);

    // 2b. Now drain M1 AFTER lease expiry (14:06Z > 14:00Z + 5m):
    //     - Reclaims M1's stranded in_progress block effect, promotes M1's link, runs M1's enable.
    //     - STILL leaves M2's pending_reconciliation link completely untouched!
    const drainAfterLease = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      registry,
      inProgressLeaseMs: 5 * 60_000,
      nowMs: Date.parse(`${FIXTURE_DAY}T14:06:00.000Z`),
    });
    expect(drainAfterLease.completed).toBe(2);
    expect(drainAfterLease.linksPromoted).toBe(1);
    expect(executed).toHaveLength(2);
    expect(executed[0]).toMatch(/^block:/);
    expect(executed[1]).toMatch(/^enable:/);

    const m1LinkAfter = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: transfer.linkId })
      .first();
    expect(m1LinkAfter.is_active).toBe(true);
    expect(m1LinkAfter.link_status).toBe('active');

    const m2LinkAfterM1Drain = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: m2LinkId })
      .first();
    expect(m2LinkAfterM1Drain.is_active).toBe(false);
    expect(m2LinkAfterM1Drain.link_status).toBe('pending_reconciliation');

    // Draining M2 explicitly with transitionId promotes M2's link cleanly.
    const drainM2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: managedTenant2,
      transitionId: m2TransitionId,
      registry,
    });
    expect(drainM2.linksPromoted).toBe(1);
    const m2LinkPromoted = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: m2LinkId })
      .first();
    expect(m2LinkPromoted.is_active).toBe(true);
    expect(m2LinkPromoted.link_status).toBe('active');
  }, HOOK_TIMEOUT);

  it('S8 audit fix 1 (PG concurrency): racing queue resolution/dismissal against concurrent sync/transfer/upsert on the same directory and identity produces zero 40P01 deadlocks and preserves single-owner invariants', async () => {
    const env = await seedSharedDirectory();
    const deadlocks: unknown[] = [];
    const checkNotDeadlock = (err: unknown) => {
      const code = (err as { code?: unknown } | null)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === '40P01' || /deadlock detected/i.test(msg)) {
        deadlocks.push(err);
      }
    };

    // Wave 1: race resolveEntraQueueToExistingContact concurrently against upsertEntraContactLinkActive
    // across 8 distinct identities simultaneously on separate DB connections.
    for (let i = 0; i < 8; i += 1) {
      const objId = `obj-race-upsert-${i}`;
      const email = `race.upsert.${i}@shared.test`;
      const contactA = randomUUID();
      const contactB = randomUUID();
      await db('contacts').insert([
        {
          tenant: env.tenantId,
          contact_name_id: contactA,
          client_id: env.clientA,
          full_name: `Race A ${i}`,
          email,
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: contactB,
          client_id: env.clientB,
          full_name: `Race B ${i}`,
          email: `alt.${email}`,
          is_inactive: false,
        },
      ]);

      const queued = await queueAmbiguousEntraMatch({
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        clientId: env.clientA,
        mappingId: env.mappingA,
        mappingRevision: 1,
        user: buildSnapshotUser(env.entraTenantId, objId, email),
        candidates: [
          {
            contactNameId: contactA,
            clientId: env.clientA,
            email,
            fullName: `Race A ${i}`,
            isInactive: false,
          },
        ],
      });

      const [queueRes, syncRes] = await Promise.allSettled([
        resolveEntraQueueToExistingContact({
          tenantId: env.tenantId,
          queueItemId: queued.queueItemId,
          contactNameId: contactA,
          resolvedBy: 'operator-race',
        }),
        db.transaction((trx) =>
          upsertEntraContactLinkActive(trx, {
            tenantId: env.tenantId,
            clientId: env.clientB,
            contactNameId: contactB,
            managedTenantId: env.managedTenantId,
            mappingId: env.mappingB,
            expectedMappingRevision: 1,
            user: buildSnapshotUser(env.entraTenantId, objId, email),
          })
        ),
      ]);

      if (queueRes.status === 'rejected') checkNotDeadlock(queueRes.reason);
      if (syncRes.status === 'rejected') checkNotDeadlock(syncRes.reason);

      // Exactly one client owns the canonical link; never dual-active.
      const links = await db('entra_contact_links').where({
        tenant: env.tenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objId,
      });
      expect(links).toHaveLength(1);
      expect(links[0].is_active).toBe(true);
      expect([env.clientA, env.clientB]).toContain(String(links[0].client_id));
      // Exactly one of the two competing cross-client writers won; the other got FOREIGN_OWNER.
      const fulfilledCount = [queueRes, syncRes].filter((r) => r.status === 'fulfilled').length;
      expect(fulfilledCount).toBe(1);
    }

    // Wave 2: race dismissEntraQueueItem concurrently against executeEntraContactTransferWithDb
    // and runManagedDirectorySyncWithDb on the same directory & identity (both mutate queue + links + directory).
    for (let i = 0; i < 6; i += 1) {
      const objId = `obj-race-transfer-${i}`;
      const email = `race.transfer.${i}@shared.test`;
      const contactA = randomUUID();
      await db('contacts').insert({
        tenant: env.tenantId,
        contact_name_id: contactA,
        client_id: env.clientA,
        full_name: `Transfer Race ${i}`,
        email,
        is_inactive: false,
      });
      const linkId = randomUUID();
      await db('entra_contact_links').insert({
        tenant: env.tenantId,
        link_id: linkId,
        contact_name_id: contactA,
        client_id: env.clientA,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objId,
        link_status: 'active',
        is_active: true,
      });
      const queueItemId = randomUUID();
      await db('entra_contact_reconciliation_queue').insert({
        tenant: env.tenantId,
        queue_item_id: queueItemId,
        managed_tenant_id: env.managedTenantId,
        client_id: env.clientA,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objId,
        user_principal_name: email,
        display_name: `Transfer Race ${i}`,
        email,
        candidate_contacts: JSON.stringify([]),
        status: 'open',
        payload: JSON.stringify({
          reason: 'excluded_contact_retained',
          mappingId: env.mappingA,
          mappingRevision: 1,
        }),
      });

      const [dismissRes, transferOrSyncRes] = await Promise.allSettled([
        dismissEntraQueueItem({
          tenantId: env.tenantId,
          queueItemId,
          userId: 'operator-race',
          reason: 'concurrent dismiss',
        }),
        i % 2 === 0
          ? executeEntraContactTransferWithDb(db, {
              tenantId: env.tenantId,
              managedTenantId: env.managedTenantId,
              fromClientId: env.clientA,
              fromContactNameId: contactA,
              fromLinkId: linkId,
              fromMappingId: env.mappingA,
              expectedFromMappingRevision: 1,
              toClientId: env.clientB,
              toMappingId: env.mappingB,
              expectedToMappingRevision: 1,
              user: buildSnapshotUser(env.entraTenantId, objId, email),
              snapshotId: `snap-race-tr-${i}`,
              snapshotRevision: `rev-race-tr-${i}`,
              snapshotCollectedAt: nextMonotonicSnapshotIso(),
              snapshotComplete: true,
            })
          : runManagedDirectorySyncWithDb(db, {
              tenantId: env.tenantId,
              managedTenantId: env.managedTenantId,
              collectSnapshot: async () =>
                buildSnapshot(
                  env.managedTenantId,
                  env.entraTenantId,
                  [buildSnapshotUser(env.entraTenantId, objId, email)],
                  {
                    requestedGroupIds: ['grp-a', 'grp-b'],
                    groupMemberships: {
                      'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
                      'grp-b': {
                        status: 'known',
                        groupId: 'grp-b',
                        memberObjectIds: [objId],
                        pages: 1,
                      },
                    },
                  }
                ),
            }),
      ]);

      if (dismissRes.status === 'rejected') checkNotDeadlock(dismissRes.reason);
      if (transferOrSyncRes.status === 'rejected') checkNotDeadlock(transferOrSyncRes.reason);

      const linksAfter = await db('entra_contact_links').where({
        tenant: env.tenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objId,
      });
      expect(linksAfter).toHaveLength(1);
      expect(String(linksAfter[0].client_id)).toBe(env.clientB);
      expect(linksAfter[0].is_active).toBe(true);
    }

    expect(deadlocks).toEqual([]);
  }, HOOK_TIMEOUT);

  it('S8 audit fix 2 (PG lease fencing): stalled attempt 1 cannot overwrite reclaimed in_progress or completed effect, and claim timestamps advance when nowMs is omitted', async () => {
    const env = await seedSharedDirectory();
    const objId = 'obj-pg-lease-fence';
    const email = 'lease.fence@shared.test';

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, objId, email)],
          {
            requestedGroupIds: ['grp-a', 'grp-b'],
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [objId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const sourceLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: objId })
      .first();

    let attempt1Entered!: () => void;
    const attempt1Started = new Promise<void>((resolve) => {
      attempt1Entered = resolve;
    });
    let releaseAttempt1!: () => void;
    const attempt1Gate = new Promise<void>((resolve) => {
      releaseAttempt1 = resolve;
    });
    let attempt2Entered!: () => void;
    const attempt2Started = new Promise<void>((resolve) => {
      attempt2Entered = resolve;
    });
    let releaseAttempt2!: () => void;
    const attempt2Gate = new Promise<void>((resolve) => {
      releaseAttempt2 = resolve;
    });

    const appliedSideEffects = new Set<string>();
    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'idempotent_block',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'idempotent_block',
                phase: 'block',
                dedupeKey: `${ctx.transitionId}:idempotent_block`,
              },
            ]
          : [],
      execute: async (eff) => {
        if (eff.attemptCount === 1) {
          attempt1Entered();
          await attempt1Gate;
          // Stalled attempt 1 fails late after attempt 2 already reclaimed!
          throw new Error('stalled attempt 1 late error');
        }
        // Idempotent side effect (safe under concurrent redelivery / crash-after-side-effect)
        appliedSideEffects.add(eff.dedupeKey);
        attempt2Entered();
        await attempt2Gate;
      },
    });
    registry.register({
      effectType: 'idempotent_enable',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [
              {
                effectType: 'idempotent_enable',
                phase: 'enable',
                dedupeKey: `${ctx.transitionId}:idempotent_enable`,
              },
            ]
          : [],
      execute: async (eff) => {
        appliedSideEffects.add(eff.dedupeKey);
      },
    });

    const transfer = await executeEntraContactTransferWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      fromClientId: env.clientA,
      fromContactNameId: String(sourceLink.contact_name_id),
      fromLinkId: String(sourceLink.link_id),
      fromMappingId: env.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: env.clientB,
      toMappingId: env.mappingB,
      expectedToMappingRevision: 1,
      user: buildSnapshotUser(env.entraTenantId, objId, email),
      snapshotId: 'snap-lease-pg',
      snapshotRevision: 'rev-lease-pg',
      snapshotCollectedAt: nextMonotonicSnapshotIso(),
      snapshotComplete: true,
      effectRegistry: registry,
    });
    expect(transfer.action).toBe('transferred');
    if (transfer.action !== 'transferred') throw new Error('expected transferred');

    // Start Worker 1 (attempt 1) at T0; it stalls inside execute().
    const t0 = Date.parse(`${FIXTURE_DAY}T16:00:00.000Z`);
    const worker1Promise = drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      inProgressLeaseMs: 60_000,
      nowMs: t0,
    });
    await attempt1Started;

    // Start Worker 2 (attempt 2) after lease expiry (T0 + 2m); it reclaims and pauses in_progress.
    const worker2Promise = drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      inProgressLeaseMs: 60_000,
      nowMs: t0 + 120_000,
    });
    await attempt2Started;

    // While attempt 2 is actively in_progress (attempt_count = 2), release stalled attempt 1 to throw!
    releaseAttempt1();
    const worker1Result = await worker1Promise;
    expect(worker1Result.failed).toBe(0);
    expect(worker1Result.outcomes[0]).toMatchObject({
      status: 'skipped',
      errorCode: 'STALE_EFFECT_LEASE',
      attemptCount: 1,
    });

    // Verify DB row was NOT clobbered by attempt 1: still in_progress with attempt_count = 2!
    const midRow = await db('entra_transition_pending_effects')
      .where({ tenant: env.tenantId, transition_id: transfer.transitionId, phase: 'block' })
      .first();
    expect(midRow.status).toBe('in_progress');
    expect(Number(midRow.attempt_count)).toBe(2);
    expect(midRow.last_error).toBeNull();

    // Release attempt 2 -> block completes, enable completes, link promotes cleanly!
    releaseAttempt2();
    const worker2Result = await worker2Promise;
    expect(worker2Result.completed).toBe(2);
    expect(worker2Result.linksPromoted).toBe(1);

    const finalBlockRow = await db('entra_transition_pending_effects')
      .where({ tenant: env.tenantId, transition_id: transfer.transitionId, phase: 'block' })
      .first();
    expect(finalBlockRow.status).toBe('completed');
    expect(Number(finalBlockRow.attempt_count)).toBe(2);

    const promotedLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, link_id: transfer.linkId })
      .first();
    expect(promotedLink.is_active).toBe(true);
    expect(promotedLink.link_status).toBe('active');
    expect(appliedSideEffects.size).toBe(2);
  }, HOOK_TIMEOUT);

  it('S8 audit fix 3 & 5 (PG): enforces directory intersection, rejects missing transition marker, defers activation until enable succeeds, filters eligibility before limit, and surfaces stuck pre-crash pending links', async () => {
    const env1 = await seedSharedDirectory({ entraTenantId: 'dir-s8-fix3-a' });
    // Seed a second directory M2 in the SAME PSA tenant
    const managedTenant2 = randomUUID();
    const entraTenant2 = 'dir-s8-fix3-b';
    const client2 = randomUUID();
    const contact2 = randomUUID();
    const link2 = randomUUID();
    await db('clients').insert({
      tenant: env1.tenantId,
      client_id: client2,
      client_name: 'Dir2 Client',
    });
    await db('entra_managed_tenants').insert({
      tenant: env1.tenantId,
      managed_tenant_id: managedTenant2,
      entra_tenant_id: entraTenant2,
      display_name: 'Dir2 Corp',
    });
    await db('contacts').insert({
      tenant: env1.tenantId,
      contact_name_id: contact2,
      client_id: client2,
      full_name: 'Dir2 Stuck User',
      email: 'dir2.stuck@shared.test',
      is_inactive: false,
    });
    const m2TransitionId = randomUUID();
    await db('entra_contact_links').insert({
      tenant: env1.tenantId,
      link_id: link2,
      contact_name_id: contact2,
      client_id: client2,
      entra_tenant_id: entraTenant2,
      entra_object_id: 'obj-dir2-stuck',
      link_status: 'pending_reconciliation',
      is_active: false,
      metadata: JSON.stringify({ pendingReconciliationTransitionId: m2TransitionId }),
    });

    // (a) Conflicting (managedTenantId: M1, entraTenantId: dir-M2) processes 0 effects and promotes 0 links
    const conflictDrain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      entraTenantId: entraTenant2,
    });
    expect(conflictDrain.processed).toBe(0);
    expect(conflictDrain.linksPromoted).toBe(0);
    expect(
      await listIncompleteEntraTransitionReconciliationsWithDb(db, {
        tenantId: env1.tenantId,
        managedTenantId: env1.managedTenantId,
        entraTenantId: entraTenant2,
      })
    ).toEqual([]);

    // Non-blocking #2: pre-crash stuck pending_reconciliation link in M2 (zero unfinished effects)
    // IS surfaced by listIncompleteEntraTransitionReconciliationsWithDb with joined client name!
    const stuckReader = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: managedTenant2,
    });
    expect(stuckReader).toHaveLength(1);
    expect(stuckReader[0]).toMatchObject({
      effectId: `pending_link_promotion:${link2}`,
      transitionId: m2TransitionId,
      linkId: link2,
      linkStatus: 'pending_reconciliation',
      linkIsActive: false,
      destinationClientId: client2,
      destinationClientName: 'Dir2 Client',
      effectType: 'pending_link_promotion',
      status: 'pending',
    });

    // (b) Missing transition marker on link: transition-scoped drain refuses promotion even when
    //     a ledger row with that transitionId seeds the group.
    const noMarkerContact = randomUUID();
    const noMarkerLink = randomUUID();
    const noMarkerObj = 'obj-no-marker-pg';
    const noMarkerTrId = randomUUID();
    await db('contacts').insert({
      tenant: env1.tenantId,
      contact_name_id: noMarkerContact,
      client_id: env1.clientB,
      full_name: 'No Marker',
      email: 'nomarker@shared.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env1.tenantId,
      link_id: noMarkerLink,
      contact_name_id: noMarkerContact,
      client_id: env1.clientB,
      entra_tenant_id: env1.entraTenantId,
      entra_object_id: noMarkerObj,
      link_status: 'pending_reconciliation',
      is_active: false,
      metadata: JSON.stringify({}), // absent pendingReconciliationTransitionId
    });
    await db('entra_transition_pending_effects').insert({
      tenant: env1.tenantId,
      effect_id: randomUUID(),
      transition_id: noMarkerTrId,
      link_id: noMarkerLink,
      managed_tenant_id: env1.managedTenantId,
      entra_tenant_id: env1.entraTenantId,
      entra_object_id: noMarkerObj,
      transition_kind: 'transfer',
      effect_type: 'noop_eff',
      phase: 'block',
      dedupe_key: `${noMarkerTrId}:noop`,
      payload: JSON.stringify({}),
      status: 'pending',
      attempt_count: 0,
      max_attempts: 5,
    });
    const noopRegistry = new EntraTransitionEffectRegistry();
    noopRegistry.register({
      effectType: 'noop_eff',
      plan: () => [],
      execute: async () => {},
    });
    const noMarkerDrain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      transitionId: noMarkerTrId,
      registry: noopRegistry,
    });
    expect(noMarkerDrain.completed).toBe(1);
    expect(noMarkerDrain.linksPromoted).toBe(0);
    const noMarkerLinkAfter = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: noMarkerLink })
      .first();
    expect(noMarkerLinkAfter.link_status).toBe('pending_reconciliation');
    expect(noMarkerLinkAfter.is_active).toBe(false);

    // (c) Deferred activation until enable succeeds: block succeeds + enable fails -> link stays
    //     pending_reconciliation; retrying enable promotes link to active!
    const deferObj = 'obj-defer-enable';
    const deferEmail = 'defer.enable@shared.test';
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          env1.entraTenantId,
          [buildSnapshotUser(env1.entraTenantId, deferObj, deferEmail)],
          {
            requestedGroupIds: ['grp-a', 'grp-b'],
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [deferObj], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });
    const deferSource = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, entra_object_id: deferObj })
      .first();

    let failEnable = true;
    const deferRegistry = new EntraTransitionEffectRegistry();
    deferRegistry.register({
      effectType: 'defer_block',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [{ effectType: 'defer_block', phase: 'block', dedupeKey: `${ctx.transitionId}:b` }]
          : [],
      execute: async () => {},
    });
    deferRegistry.register({
      effectType: 'defer_enable',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [{ effectType: 'defer_enable', phase: 'enable', dedupeKey: `${ctx.transitionId}:e` }]
          : [],
      execute: async () => {
        if (failEnable) throw Object.assign(new Error('enable boom'), { code: 'ENABLE_FAIL' });
      },
    });

    const deferTransfer = await executeEntraContactTransferWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      fromClientId: env1.clientA,
      fromContactNameId: String(deferSource.contact_name_id),
      fromLinkId: String(deferSource.link_id),
      fromMappingId: env1.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: env1.clientB,
      toMappingId: env1.mappingB,
      expectedToMappingRevision: 1,
      user: buildSnapshotUser(env1.entraTenantId, deferObj, deferEmail),
      snapshotId: 'snap-defer',
      snapshotRevision: 'rev-defer',
      snapshotCollectedAt: nextMonotonicSnapshotIso(),
      snapshotComplete: true,
      effectRegistry: deferRegistry,
    });
    expect(deferTransfer.action).toBe('transferred');
    if (deferTransfer.action !== 'transferred') throw new Error('expected transferred');

    const pass1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      transitionId: deferTransfer.transitionId,
      registry: deferRegistry,
    });
    expect(pass1.completed).toBe(1);
    expect(pass1.failed).toBe(1);
    expect(pass1.linksPromoted).toBe(0);
    const linkMid = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: deferTransfer.linkId })
      .first();
    expect(linkMid.is_active).toBe(false);
    expect(linkMid.link_status).toBe('pending_reconciliation');

    failEnable = false;
    const pass2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      transitionId: deferTransfer.transitionId,
      registry: deferRegistry,
      ignoreBackoff: true,
    });
    expect(pass2.completed).toBe(1);
    expect(pass2.failed).toBe(0);
    expect(pass2.linksPromoted).toBe(1);
    const linkDone = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, link_id: deferTransfer.linkId })
      .first();
    expect(linkDone.is_active).toBe(true);
    expect(linkDone.link_status).toBe('active');

    // Non-blocking #1: eligibility filter runs BEFORE batch limit so older exhausted/backoff rows
    // never starve newer eligible work even with limit=1!
    const starveBaseMs = Date.parse(`${FIXTURE_DAY}T18:00:00.000Z`);
    const exhaustedId = randomUUID();
    const backedOffId = randomUUID();
    const eligibleId = randomUUID();
    await db('entra_transition_pending_effects').insert([
      {
        tenant: env1.tenantId,
        effect_id: exhaustedId,
        managed_tenant_id: env1.managedTenantId,
        entra_tenant_id: env1.entraTenantId,
        entra_object_id: 'obj-starve-1',
        transition_kind: 'transfer',
        effect_type: 'noop_eff',
        phase: 'block',
        dedupe_key: `starve-exhausted-${exhaustedId}`,
        payload: JSON.stringify({}),
        status: 'failed',
        attempt_count: 5,
        max_attempts: 5,
        next_attempt_at: null,
        created_at: new Date(starveBaseMs - 20_000).toISOString(),
        updated_at: new Date(starveBaseMs - 20_000).toISOString(),
      },
      {
        tenant: env1.tenantId,
        effect_id: backedOffId,
        managed_tenant_id: env1.managedTenantId,
        entra_tenant_id: env1.entraTenantId,
        entra_object_id: 'obj-starve-2',
        transition_kind: 'transfer',
        effect_type: 'noop_eff',
        phase: 'block',
        dedupe_key: `starve-backoff-${backedOffId}`,
        payload: JSON.stringify({}),
        status: 'failed',
        attempt_count: 1,
        max_attempts: 5,
        next_attempt_at: new Date(starveBaseMs + 60_000).toISOString(),
        created_at: new Date(starveBaseMs - 10_000).toISOString(),
        updated_at: new Date(starveBaseMs - 10_000).toISOString(),
      },
      {
        tenant: env1.tenantId,
        effect_id: eligibleId,
        managed_tenant_id: env1.managedTenantId,
        entra_tenant_id: env1.entraTenantId,
        entra_object_id: 'obj-starve-3',
        transition_kind: 'transfer',
        effect_type: 'noop_eff',
        phase: 'block',
        dedupe_key: `starve-eligible-${eligibleId}`,
        payload: JSON.stringify({}),
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        created_at: new Date(starveBaseMs).toISOString(),
        updated_at: new Date(starveBaseMs).toISOString(),
      },
    ]);

    const smallLimitDrain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      registry: noopRegistry,
      limit: 1,
      nowMs: starveBaseMs,
    });
    expect(smallLimitDrain.completed).toBe(1);
    expect(smallLimitDrain.outcomes.map((o) => o.effectId)).toEqual([eligibleId]);
  }, HOOK_TIMEOUT);

  it('S8 audit fix 4 (PG): rejects missing collectedAt, equal-time distinct snapshots, and timestamp-regressing exact replays, while preserving watermark verbatim on valid replay', async () => {
    const env = await seedSharedDirectory();
    const objId = 'obj-freshness-pg';
    const email = 'freshness.pg@shared.test';
    const contactA = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: contactA,
      client_id: env.clientA,
      full_name: 'Freshness User',
      email,
      is_inactive: false,
    });

    const tCommitted = `${FIXTURE_DAY}T19:00:00.000Z`;
    const user = buildSnapshotUser(env.entraTenantId, objId, email);

    // 1. Missing snapshotCollectedAt rejected with STALE_SNAPSHOT
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: env.tenantId,
          clientId: env.clientA,
          contactNameId: contactA,
          managedTenantId: env.managedTenantId,
          mappingId: env.mappingA,
          expectedMappingRevision: 1,
          user,
          snapshotFreshness: {
            snapshotId: 'snap-missing-ts',
            snapshotRevision: 'rev-missing-ts',
          },
        })
      )
    ).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });

    // 2. Valid initial snapshot commits watermark
    await db.transaction((trx) =>
      upsertEntraContactLinkActive(trx, {
        tenantId: env.tenantId,
        clientId: env.clientA,
        contactNameId: contactA,
        managedTenantId: env.managedTenantId,
        mappingId: env.mappingA,
        expectedMappingRevision: 1,
        user,
        snapshotFreshness: {
          snapshotId: 'snap-base',
          snapshotRevision: 'rev-base',
          snapshotCollectedAt: tCommitted,
          snapshotComplete: true,
        },
      })
    );

    // 3. Distinct snapshot with EQUAL collectedAt rejected with STALE_SNAPSHOT
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: env.tenantId,
          clientId: env.clientA,
          contactNameId: contactA,
          managedTenantId: env.managedTenantId,
          mappingId: env.mappingA,
          expectedMappingRevision: 1,
          user,
          snapshotFreshness: {
            snapshotId: 'snap-distinct-equal-time',
            snapshotRevision: 'rev-distinct-equal-time',
            snapshotCollectedAt: tCommitted,
            snapshotComplete: true,
          },
        })
      )
    ).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });

    // 4. Exact (snapshotId, snapshotRevision) replay with OLDER collectedAt rejected
    await expect(
      db.transaction((trx) =>
        upsertEntraContactLinkActive(trx, {
          tenantId: env.tenantId,
          clientId: env.clientA,
          contactNameId: contactA,
          managedTenantId: env.managedTenantId,
          mappingId: env.mappingA,
          expectedMappingRevision: 1,
          user,
          snapshotFreshness: {
            snapshotId: 'snap-base',
            snapshotRevision: 'rev-base',
            snapshotCollectedAt: `${FIXTURE_DAY}T18:59:59.000Z`,
            snapshotComplete: true,
          },
        })
      )
    ).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });

    // 5. Valid exact replay succeeds and preserves committed lastSnapshotCollectedAt verbatim
    await db.transaction((trx) =>
      upsertEntraContactLinkActive(trx, {
        tenantId: env.tenantId,
        clientId: env.clientA,
        contactNameId: contactA,
        managedTenantId: env.managedTenantId,
        mappingId: env.mappingA,
        expectedMappingRevision: 1,
        user,
        snapshotFreshness: {
          snapshotId: 'snap-base',
          snapshotRevision: 'rev-base',
          snapshotCollectedAt: `${FIXTURE_DAY}T19:01:00.000Z`,
          snapshotComplete: true,
        },
      })
    );
    const linkAfterReplay = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: objId })
      .first();
    expect(extractSnapshotWatermarkFromLinkMetadata(linkAfterReplay.metadata)).toEqual({
      lastSnapshotId: 'snap-base',
      lastSnapshotRevision: 'rev-base',
      lastSnapshotCollectedAt: tCommitted,
    });
  }, HOOK_TIMEOUT);

  it('S8 turn-2 repair #1 (PG): excludes blocked enable rows before LIMIT so limit=1 never starves block phase or other identities', async () => {
    const env = await seedSharedDirectory();
    const baseMs = Date.parse(`${FIXTURE_DAY}T20:00:00.000Z`);
    const sharedCreatedAt = new Date(baseMs).toISOString();

    const executedIds: string[] = [];
    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'repair_block',
      plan: () => [],
      execute: async (eff) => {
        executedIds.push(`block:${eff.effectId}`);
      },
    });
    registry.register({
      effectType: 'repair_enable',
      plan: () => [],
      execute: async (eff) => {
        executedIds.push(`enable:${eff.effectId}`);
      },
    });

    // Part A: Same identity, identical created_at, enable UUID sorts lexicographically BEFORE block UUID.
    const objSameId = 'obj-repair1-same-id';
    const trSameId = randomUUID();
    const contactSameId = randomUUID();
    const linkSameId = randomUUID();
    const enableFirstId = '00000000-0000-4000-8000-000000000001';
    const blockLaterId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: contactSameId,
      client_id: env.clientB,
      full_name: 'Starve Same Identity',
      email: 'starve.same@shared.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: linkSameId,
      contact_name_id: contactSameId,
      client_id: env.clientB,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: objSameId,
      link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
      is_active: false,
      metadata: JSON.stringify({ pendingReconciliationTransitionId: trSameId }),
    });
    await db('entra_transition_pending_effects').insert([
      {
        tenant: env.tenantId,
        effect_id: enableFirstId,
        transition_id: trSameId,
        link_id: linkSameId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objSameId,
        transition_kind: 'transfer',
        effect_type: 'repair_enable',
        phase: 'enable',
        dedupe_key: `${trSameId}:enable`,
        payload: JSON.stringify({}),
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        created_at: sharedCreatedAt,
        updated_at: sharedCreatedAt,
      },
      {
        tenant: env.tenantId,
        effect_id: blockLaterId,
        transition_id: trSameId,
        link_id: linkSameId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objSameId,
        transition_kind: 'transfer',
        effect_type: 'repair_block',
        phase: 'block',
        dedupe_key: `${trSameId}:block`,
        payload: JSON.stringify({}),
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        created_at: sharedCreatedAt,
        updated_at: sharedCreatedAt,
      },
    ]);

    // First limit=1 drain MUST skip the blocked enable in SQL, pick & complete the block row,
    // and leave the link pending until enable completes.
    const pass1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      limit: 1,
      nowMs: baseMs,
    });
    expect(pass1.processed).toBe(1);
    expect(pass1.completed).toBe(1);
    expect(pass1.linksPromoted).toBe(0);
    expect(pass1.outcomes.map((o) => o.effectId)).toEqual([blockLaterId]);
    expect(executedIds).toEqual([`block:${blockLaterId}`]);

    const linkAfterPass1 = await db('entra_contact_links')
      .where({ tenant: env.tenantId, link_id: linkSameId })
      .first();
    expect(linkAfterPass1.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
    expect(linkAfterPass1.is_active).toBe(false);

    // Second limit=1 drain picks & completes the now-unblocked enable row and promotes the link!
    const pass2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      limit: 1,
      nowMs: baseMs + 1_000,
    });
    expect(pass2.processed).toBe(1);
    expect(pass2.completed).toBe(1);
    expect(pass2.linksPromoted).toBe(1);
    expect(pass2.outcomes.map((o) => o.effectId)).toEqual([enableFirstId]);
    expect(executedIds).toEqual([`block:${blockLaterId}`, `enable:${enableFirstId}`]);

    const linkAfterPass2 = await db('entra_contact_links')
      .where({ tenant: env.tenantId, link_id: linkSameId })
      .first();
    expect(linkAfterPass2.link_status).toBe('active');
    expect(linkAfterPass2.is_active).toBe(true);

    // Part B: Cross-identity starvation under limit=1 — blocked enable rows whose block row
    // is backed off or exhausted MUST NOT crowd out another identity's runnable effect.
    const backedOffBlockId = randomUUID();
    const backedOffEnableId = randomUUID();
    const exhaustedBlockId = randomUUID();
    const exhaustedEnableId = randomUUID();
    const otherRunnableId = randomUUID();

    await db('entra_transition_pending_effects').insert([
      {
        tenant: env.tenantId,
        effect_id: backedOffBlockId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: 'obj-repair1-backedoff',
        transition_kind: 'transfer',
        effect_type: 'repair_block',
        phase: 'block',
        dedupe_key: `repair1-backedoff-b-${backedOffBlockId}`,
        payload: JSON.stringify({}),
        status: 'failed',
        attempt_count: 1,
        max_attempts: 5,
        next_attempt_at: new Date(baseMs + 60_000).toISOString(),
        created_at: new Date(baseMs - 40_000).toISOString(),
        updated_at: new Date(baseMs - 40_000).toISOString(),
      },
      {
        tenant: env.tenantId,
        effect_id: backedOffEnableId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: 'obj-repair1-backedoff',
        transition_kind: 'transfer',
        effect_type: 'repair_enable',
        phase: 'enable',
        dedupe_key: `repair1-backedoff-e-${backedOffEnableId}`,
        payload: JSON.stringify({}),
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        created_at: new Date(baseMs - 39_000).toISOString(),
        updated_at: new Date(baseMs - 39_000).toISOString(),
      },
      {
        tenant: env.tenantId,
        effect_id: exhaustedBlockId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: 'obj-repair1-exhausted',
        transition_kind: 'transfer',
        effect_type: 'repair_block',
        phase: 'block',
        dedupe_key: `repair1-exhausted-b-${exhaustedBlockId}`,
        payload: JSON.stringify({}),
        status: 'failed',
        attempt_count: 5,
        max_attempts: 5,
        next_attempt_at: null,
        created_at: new Date(baseMs - 30_000).toISOString(),
        updated_at: new Date(baseMs - 30_000).toISOString(),
      },
      {
        tenant: env.tenantId,
        effect_id: exhaustedEnableId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: 'obj-repair1-exhausted',
        transition_kind: 'transfer',
        effect_type: 'repair_enable',
        phase: 'enable',
        dedupe_key: `repair1-exhausted-e-${exhaustedEnableId}`,
        payload: JSON.stringify({}),
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        created_at: new Date(baseMs - 29_000).toISOString(),
        updated_at: new Date(baseMs - 29_000).toISOString(),
      },
      {
        tenant: env.tenantId,
        effect_id: otherRunnableId,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: 'obj-repair1-other-runnable',
        transition_kind: 'transfer',
        effect_type: 'repair_enable',
        phase: 'enable',
        dedupe_key: `repair1-other-e-${otherRunnableId}`,
        payload: JSON.stringify({}),
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        created_at: new Date(baseMs).toISOString(),
        updated_at: new Date(baseMs).toISOString(),
      },
    ]);

    const crossIdentityDrain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      registry,
      limit: 1,
      nowMs: baseMs,
    });
    expect(crossIdentityDrain.processed).toBe(1);
    expect(crossIdentityDrain.completed).toBe(1);
    expect(crossIdentityDrain.outcomes.map((o) => o.effectId)).toEqual([otherRunnableId]);
  }, HOOK_TIMEOUT);

  it('S8 turn-2 repair #2 (PG): legacy disableHandler writers serialize cleanly against concurrent planned transfers with zero deadlocks and preserve pending_reconciliation', async () => {
    const env = await seedSharedDirectory();
    const blockRegistry = new EntraTransitionEffectRegistry();
    blockRegistry.register({
      effectType: 'race_portal_block',
      plan: (ctx) =>
        ctx.transitionKind === 'transfer'
          ? [{ effectType: 'race_portal_block', phase: 'block', dedupeKey: `${ctx.transitionId}:b` }]
          : [],
      execute: async () => {},
    });

    const cases: Array<{
      name: string;
      withBlockEffect: boolean;
      runFallback: (ref: { entraTenantId: string; entraObjectId: string }) => Promise<number>;
      expectedReason: string;
    }> = [
      {
        name: 'disabled-no-effects',
        withBlockEffect: false,
        runFallback: (ref) => markDisabledEntraUsersInactive(env.tenantId, env.clientA, [ref]),
        expectedReason: 'disabled_upstream',
      },
      {
        name: 'disabled-with-pending-reconciliation',
        withBlockEffect: true,
        runFallback: (ref) => markDisabledEntraUsersInactive(env.tenantId, env.clientA, [ref]),
        expectedReason: 'disabled_upstream',
      },
      {
        name: 'excluded-no-effects',
        withBlockEffect: false,
        runFallback: (ref) => markExcludedEntraUsersInactive(env.tenantId, env.clientA, [ref]),
        expectedReason: 'excluded_by_filter',
      },
      {
        name: 'excluded-with-pending-reconciliation',
        withBlockEffect: true,
        runFallback: (ref) => markExcludedEntraUsersInactive(env.tenantId, env.clientA, [ref]),
        expectedReason: 'excluded_by_filter',
      },
      {
        name: 'deleted-no-effects',
        withBlockEffect: false,
        runFallback: (ref) => markDeletedEntraUsersInactive(env.tenantId, env.clientA, [ref]),
        expectedReason: 'deleted_upstream',
      },
      {
        name: 'deleted-with-pending-reconciliation',
        withBlockEffect: true,
        runFallback: (ref) => markDeletedEntraUsersInactive(env.tenantId, env.clientA, [ref]),
        expectedReason: 'deleted_upstream',
      },
    ];

    let pendingReconciliationRef: { entraTenantId: string; entraObjectId: string; clientBContactId: string; linkId: string } | null = null;

    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i];
      const objId = `obj-legacy-race-${i}-${testCase.name}`;
      const email = `legacy.race.${i}@shared.test`;
      const contactAId = randomUUID();
      const linkId = randomUUID();

      await db('contacts').insert({
        tenant: env.tenantId,
        contact_name_id: contactAId,
        client_id: env.clientA,
        full_name: `Race User ${i}`,
        email,
        is_inactive: false,
      });
      await db('entra_contact_links').insert({
        tenant: env.tenantId,
        link_id: linkId,
        contact_name_id: contactAId,
        client_id: env.clientA,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objId,
        link_status: 'active',
        is_active: true,
      });

      const ref = { entraTenantId: env.entraTenantId, entraObjectId: objId };
      const transferPromise = executeEntraContactTransferWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientA,
        fromContactNameId: contactAId,
        fromLinkId: linkId,
        fromMappingId: env.mappingA,
        expectedFromMappingRevision: 1,
        toClientId: env.clientB,
        toMappingId: env.mappingB,
        expectedToMappingRevision: 1,
        user: buildSnapshotUser(env.entraTenantId, objId, email),
        snapshotId: `snap-legacy-race-${i}`,
        snapshotRevision: `rev-legacy-race-${i}`,
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
        ...(testCase.withBlockEffect ? { effectRegistry: blockRegistry } : {}),
      });
      const fallbackPromise = testCase.runFallback(ref);

      const [transferOutcome, fallbackOutcome] = await Promise.allSettled([
        transferPromise,
        fallbackPromise,
      ]);

      // Zero PostgreSQL deadlocks (40P01) allowed across either competitor.
      for (const outcome of [transferOutcome, fallbackOutcome]) {
        if (outcome.status === 'rejected') {
          expect((outcome.reason as { code?: string })?.code).not.toBe('40P01');
        }
      }

      const linksAfter = await db('entra_contact_links').where({
        tenant: env.tenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: objId,
      });
      expect(linksAfter).toHaveLength(1);
      const canonicalLink = linksAfter[0];

      if (transferOutcome.status === 'fulfilled') {
        expect(transferOutcome.value.action).toBe('transferred');
        if (transferOutcome.value.action !== 'transferred') {
          throw new Error('expected transferred');
        }
        expect(canonicalLink.client_id).toBe(env.clientB);
        if (testCase.withBlockEffect) {
          expect(canonicalLink.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
          expect(canonicalLink.is_active).toBe(false);
          if (fallbackOutcome.status === 'rejected') {
            expect(fallbackOutcome.reason).toMatchObject({ code: 'PENDING_RECONCILIATION' });
          } else {
            expect(fallbackOutcome.value).toBe(0);
          }
          if (!pendingReconciliationRef) {
            pendingReconciliationRef = {
              entraTenantId: env.entraTenantId,
              entraObjectId: objId,
              clientBContactId: transferOutcome.value.toContactNameId,
              linkId: transferOutcome.value.linkId,
            };
          }
        } else {
          expect(canonicalLink.link_status).toBe('active');
          expect(canonicalLink.is_active).toBe(true);
          expect(fallbackOutcome.status).toBe('fulfilled');
          if (fallbackOutcome.status === 'fulfilled') {
            expect(fallbackOutcome.value).toBe(0);
          }
        }
        // Client B's contact MUST remain completely intact and active!
        const contactB = await db('contacts')
          .where({
            tenant: env.tenantId,
            contact_name_id: transferOutcome.value.toContactNameId,
            client_id: env.clientB,
          })
          .first();
        expect(contactB.is_inactive).toBe(false);
        expect(contactB.entra_sync_status_reason).toBeNull();
      } else {
        // Fallback won first -> transfer MUST reject with PRIOR_OWNER_MISMATCH (never overwrite).
        expect(transferOutcome.reason).toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });
        expect(fallbackOutcome.status).toBe('fulfilled');
        if (fallbackOutcome.status === 'fulfilled') {
          expect(fallbackOutcome.value).toBe(1);
        }
        expect(canonicalLink.client_id).toBe(env.clientA);
        expect(canonicalLink.is_active).toBe(false);
        expect(canonicalLink.link_status).toBe('inactive');
        const contactA = await db('contacts')
          .where({ tenant: env.tenantId, contact_name_id: contactAId, client_id: env.clientA })
          .first();
        expect(contactA.is_inactive).toBe(true);
        expect(contactA.entra_sync_status_reason).toBe(testCase.expectedReason);
      }
    }

    // Explicitly verify all 3 legacy writers refuse to mutate a pending_reconciliation identity
    // owned by the scoped client.
    const guardObjId = 'obj-legacy-pending-guard';
    const guardContactId = randomUUID();
    const guardLinkId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: guardContactId,
      client_id: env.clientB,
      full_name: 'Pending Guard User',
      email: 'pending.guard@shared.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: guardLinkId,
      contact_name_id: guardContactId,
      client_id: env.clientB,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: guardObjId,
      link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
      is_active: false,
    });
    const guardRef = { entraTenantId: env.entraTenantId, entraObjectId: guardObjId };
    for (const runGuard of [
      (issues: EntraLegacyInactivationPendingIssue[]) =>
        markDisabledEntraUsersInactive(env.tenantId, env.clientB, [guardRef], { issues }),
      (issues: EntraLegacyInactivationPendingIssue[]) =>
        markExcludedEntraUsersInactive(env.tenantId, env.clientB, [guardRef], { issues }),
      (issues: EntraLegacyInactivationPendingIssue[]) =>
        markDeletedEntraUsersInactive(env.tenantId, env.clientB, [guardRef], { issues }),
    ]) {
      const issues: EntraLegacyInactivationPendingIssue[] = [];
      expect(await runGuard(issues)).toBe(0);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        identity: guardRef,
        code: 'PENDING_RECONCILIATION',
      });
    }

    const guardLinkAfter = await db('entra_contact_links')
      .where({ tenant: env.tenantId, link_id: guardLinkId })
      .first();
    expect(guardLinkAfter.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
    const guardContactAfter = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: guardContactId })
      .first();
    expect(guardContactAfter.is_inactive).toBe(false);
  }, HOOK_TIMEOUT);

  it('S8 turn-3 repair #1 (PG): legacy disableHandler fallbacks acquire Steps 1–2 locks, serialize cleanly against concurrent confirmEntraMappingsWithDb changes with zero deadlocks, and enforce live client mapping / revision / sibling guards', async () => {
    const seedActorUser = async (tenantId: string): Promise<string> => {
      const [user] = await db('users')
        .insert({
          tenant: tenantId,
          username: `s8-actor-${randomUUID().slice(0, 8)}`,
          email: `s8-actor-${randomUUID().slice(0, 8)}@s8.test`,
          hashed_password: 'hashed_password_here',
          is_inactive: false,
          user_type: 'internal',
        })
        .returning('user_id');
      return String(user.user_id);
    };

    const seedActiveLinkedContact = async (
      tenantId: string,
      clientId: string,
      entraTenantId: string,
      entraObjectId: string,
      email: string
    ) => {
      const contactId = randomUUID();
      const linkId = randomUUID();
      await db('contacts').insert({
        tenant: tenantId,
        contact_name_id: contactId,
        client_id: clientId,
        full_name: `User ${entraObjectId}`,
        email,
        is_inactive: false,
      });
      await db('entra_contact_links').insert({
        tenant: tenantId,
        link_id: linkId,
        contact_name_id: contactId,
        client_id: clientId,
        entra_tenant_id: entraTenantId,
        entra_object_id: entraObjectId,
        link_status: 'active',
        is_active: true,
      });
      return { contactId, linkId };
    };

    const handlers = [
      { name: 'disabled', fn: markDisabledEntraUsersInactive, expectedReason: 'disabled_upstream' },
      { name: 'deleted', fn: markDeletedEntraUsersInactive, expectedReason: 'deleted_upstream' },
      { name: 'excluded', fn: markExcludedEntraUsersInactive, expectedReason: 'excluded_by_filter' },
    ] as const;

    // Part 1: Race each legacy fallback against:
    //   (a) concurrent retargeting of a single-client directory from clientA -> clientB
    //       via confirmEntraMappingsWithDb (deactivating clientA's mapping), and
    //   (b) concurrent revision bump of mappingA on a shared directory via confirmEntraMappingsWithDb.
    for (const mode of ['retarget_clientA', 'bump_revision'] as const) {
      for (const handler of handlers) {
        const env = await seedSharedDirectory();
        const actorUserId = await seedActorUser(env.tenantId);

        if (mode === 'retarget_clientA') {
          // Make this directory single-client (only clientA mapped) so confirmEntraMappingsWithDb
          // legally retargets it from clientA to clientB.
          await db('entra_client_tenant_mappings')
            .where({ tenant: env.tenantId, mapping_id: env.mappingB })
            .delete();
        }

        const objId = `obj-map-race-${mode}-${handler.name}`;
        const { contactId, linkId } = await seedActiveLinkedContact(
          env.tenantId,
          env.clientA,
          env.entraTenantId,
          objId,
          `${objId}@shared.test`
        );
        const expectedSiblingMappings = buildExpectedSiblingMappings(
          mode === 'retarget_clientA'
            ? [{ mappingId: env.mappingA, clientId: env.clientA, revision: 1 }]
            : [
                { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
                { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
              ]
        );

        const confirmPromise =
          mode === 'retarget_clientA'
            ? confirmEntraMappingsWithDb(db, {
                tenant: env.tenantId,
                userId: actorUserId,
                allowSharedDirectoryWrites: true,
                validateDirectoryGroups: async () => {},
                mappings: [
                  {
                    managedTenantId: env.managedTenantId,
                    clientId: env.clientB,
                    mappingState: 'mapped',
                    expectedRevision: 1,
                  },
                ],
              })
            : confirmEntraMappingsWithDb(db, {
                tenant: env.tenantId,
                userId: actorUserId,
                allowSharedDirectoryWrites: true,
                validateDirectoryGroups: async () => {},
                mappings: [
                  {
                    mappingId: env.mappingA,
                    managedTenantId: env.managedTenantId,
                    clientId: env.clientA,
                    mappingState: 'mapped',
                    expectedRevision: 1,
                    partitionCriteria: {
                      version: 1,
                      emailDomains: ['alpha-updated.shared.test'],
                    },
                  },
                  {
                    mappingId: env.mappingB,
                    managedTenantId: env.managedTenantId,
                    clientId: env.clientB,
                    mappingState: 'mapped',
                    expectedRevision: 1,
                    partitionCriteria: {
                      version: 1,
                      emailDomains: ['beta-stable.shared.test'],
                    },
                  },
                ],
              });

        const fallbackPromise = handler.fn(
          env.tenantId,
          env.clientA,
          [{ entraTenantId: env.entraTenantId, entraObjectId: objId }],
          {
            managedTenantId: env.managedTenantId,
            mappingId: env.mappingA,
            expectedMappingRevision: 1,
            expectedSiblingMappings,
          }
        );

        const [confirmOutcome, fallbackOutcome] = await Promise.allSettled([
          confirmPromise,
          fallbackPromise,
        ]);

        // Zero PostgreSQL deadlocks (40P01) allowed across either competitor.
        for (const outcome of [confirmOutcome, fallbackOutcome]) {
          if (outcome.status === 'rejected') {
            expect((outcome.reason as { code?: string })?.code).not.toBe('40P01');
          }
        }
        if (confirmOutcome.status === 'rejected') {
          throw confirmOutcome.reason;
        }
        expect(confirmOutcome.status).toBe('fulfilled');

        const linkAfter = await db('entra_contact_links')
          .where({ tenant: env.tenantId, link_id: linkId })
          .first();
        const contactAfter = await db('contacts')
          .where({ tenant: env.tenantId, contact_name_id: contactId })
          .first();

        if (fallbackOutcome.status === 'rejected') {
          expect(['INACTIVE_MAPPING', 'STALE_MAPPING_REVISION', 'STALE_SIBLING_MAPPINGS']).toContain(
            (fallbackOutcome.reason as { code?: string })?.code
          );
          expect(linkAfter.is_active).toBe(true);
          expect(linkAfter.link_status).toBe('active');
          expect(contactAfter.is_inactive).toBe(false);
          expect(contactAfter.entra_sync_status_reason).toBeNull();
        } else {
          expect(fallbackOutcome.value).toBe(1);
          expect(linkAfter.is_active).toBe(false);
          expect(linkAfter.link_status).toBe('inactive');
          expect(contactAfter.is_inactive).toBe(true);
          expect(contactAfter.entra_sync_status_reason).toBe(handler.expectedReason);
        }
      }
    }

    // Part 2: Deterministic post-commit guard enforcement after confirmEntraMappingsWithDb wins.
    const envDet = await seedSharedDirectory();
    const actorDet = await seedActorUser(envDet.tenantId);
    const { contactId: detContactId, linkId: detLinkId } = await seedActiveLinkedContact(
      envDet.tenantId,
      envDet.clientA,
      envDet.entraTenantId,
      'obj-det-guard',
      'det.guard@shared.test'
    );
    const detRef = { entraTenantId: envDet.entraTenantId, entraObjectId: 'obj-det-guard' };
    const staleSiblings = buildExpectedSiblingMappings([
      { mappingId: envDet.mappingA, clientId: envDet.clientA, revision: 1 },
      { mappingId: envDet.mappingB, clientId: envDet.clientB, revision: 1 },
    ]);

    // Bump mappingA revision from 1 -> 2.
    await confirmEntraMappingsWithDb(db, {
      tenant: envDet.tenantId,
      userId: actorDet,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups: async () => {},
      mappings: [
        {
          mappingId: envDet.mappingA,
          managedTenantId: envDet.managedTenantId,
          clientId: envDet.clientA,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['alpha-rev2.shared.test'] },
        },
        {
          mappingId: envDet.mappingB,
          managedTenantId: envDet.managedTenantId,
          clientId: envDet.clientB,
          mappingState: 'mapped',
          expectedRevision: 1,
          partitionCriteria: { version: 1, emailDomains: ['beta-rev1.shared.test'] },
        },
      ],
    });

    for (const handler of handlers) {
      await expect(
        handler.fn(envDet.tenantId, envDet.clientA, [detRef], {
          managedTenantId: envDet.managedTenantId,
          mappingId: envDet.mappingA,
          expectedMappingRevision: 1,
        })
      ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

      await expect(
        handler.fn(envDet.tenantId, envDet.clientA, [detRef], {
          managedTenantId: envDet.managedTenantId,
          mappingId: envDet.mappingA,
          expectedMappingRevision: 2,
          expectedSiblingMappings: staleSiblings,
        })
      ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });
    }

    // Now unmap a single-client directory for clientA via confirmEntraMappingsWithDb (skip_for_now).
    const envUnmap = await seedSharedDirectory();
    const actorUnmap = await seedActorUser(envUnmap.tenantId);
    await db('entra_client_tenant_mappings')
      .where({ tenant: envUnmap.tenantId, mapping_id: envUnmap.mappingB })
      .delete();
    const { contactId: unmapContactId, linkId: unmapLinkId } = await seedActiveLinkedContact(
      envUnmap.tenantId,
      envUnmap.clientA,
      envUnmap.entraTenantId,
      'obj-unmap-guard',
      'unmap.guard@shared.test'
    );
    const unmapRef = { entraTenantId: envUnmap.entraTenantId, entraObjectId: 'obj-unmap-guard' };

    await confirmEntraMappingsWithDb(db, {
      tenant: envUnmap.tenantId,
      userId: actorUnmap,
      allowSharedDirectoryWrites: true,
      validateDirectoryGroups: async () => {},
      mappings: [
        {
          managedTenantId: envUnmap.managedTenantId,
          clientId: null,
          mappingState: 'skip_for_now',
          expectedRevision: 1,
        },
      ],
    });

    for (const handler of handlers) {
      await expect(
        handler.fn(envUnmap.tenantId, envUnmap.clientA, [unmapRef], {
          managedTenantId: envUnmap.managedTenantId,
        })
      ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });
    }

    const detLinkAfter = await db('entra_contact_links')
      .where({ tenant: envDet.tenantId, link_id: detLinkId })
      .first();
    const detContactAfter = await db('contacts')
      .where({ tenant: envDet.tenantId, contact_name_id: detContactId })
      .first();
    expect(detLinkAfter.is_active).toBe(true);
    expect(detLinkAfter.link_status).toBe('active');
    expect(detContactAfter.is_inactive).toBe(false);
    expect(detContactAfter.entra_sync_status_reason).toBeNull();

    const unmapLinkAfter = await db('entra_contact_links')
      .where({ tenant: envUnmap.tenantId, link_id: unmapLinkId })
      .first();
    const unmapContactAfter = await db('contacts')
      .where({ tenant: envUnmap.tenantId, contact_name_id: unmapContactId })
      .first();
    expect(unmapLinkAfter.is_active).toBe(true);
    expect(unmapLinkAfter.link_status).toBe('active');
    expect(unmapContactAfter.is_inactive).toBe(false);
    expect(unmapContactAfter.entra_sync_status_reason).toBeNull();
  }, HOOK_TIMEOUT);

  it('S8 turn-3 repair #2 (PG): PENDING_RECONCILIATION is isolated per identity in legacy fallbacks and executeEntraSync without aborting healthy siblings', async () => {
    const env = await seedSharedDirectory();
    const expectedSiblingMappings = buildExpectedSiblingMappings([
      { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
      { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
    ]);

    const seedPair = async (prefix: string) => {
      const pendingObjId = `${prefix}-pending`;
      const healthyObjId = `${prefix}-healthy`;
      const pendingContactId = randomUUID();
      const healthyContactId = randomUUID();
      const pendingLinkId = randomUUID();
      const healthyLinkId = randomUUID();

      await db('contacts').insert([
        {
          tenant: env.tenantId,
          contact_name_id: pendingContactId,
          client_id: env.clientA,
          full_name: `Pending ${prefix}`,
          email: `${pendingObjId}@shared.test`,
          is_inactive: false,
        },
        {
          tenant: env.tenantId,
          contact_name_id: healthyContactId,
          client_id: env.clientA,
          full_name: `Healthy ${prefix}`,
          email: `${healthyObjId}@shared.test`,
          is_inactive: false,
        },
      ]);

      await db('entra_contact_links').insert([
        {
          tenant: env.tenantId,
          link_id: pendingLinkId,
          contact_name_id: pendingContactId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: pendingObjId,
          link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
          is_active: false,
        },
        {
          tenant: env.tenantId,
          link_id: healthyLinkId,
          contact_name_id: healthyContactId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: healthyObjId,
          link_status: 'active',
          is_active: true,
        },
      ]);

      return {
        pendingObjId,
        healthyObjId,
        pendingContactId,
        healthyContactId,
        pendingLinkId,
        healthyLinkId,
        pendingRef: { entraTenantId: env.entraTenantId, entraObjectId: pendingObjId },
        healthyRef: { entraTenantId: env.entraTenantId, entraObjectId: healthyObjId },
      };
    };

    // Part 1: Direct legacy fallback entry points with [pendingIdentity, healthySibling]
    const directCases = [
      {
        prefix: 'direct-dis',
        fn: markDisabledEntraUsersInactive,
        expectedReason: 'disabled_upstream',
      },
      {
        prefix: 'direct-del',
        fn: markDeletedEntraUsersInactive,
        expectedReason: 'deleted_upstream',
      },
      {
        prefix: 'direct-excl',
        fn: markExcludedEntraUsersInactive,
        expectedReason: 'excluded_by_filter',
      },
    ] as const;

    for (const testCase of directCases) {
      const pair = await seedPair(testCase.prefix);
      const issues: EntraLegacyInactivationPendingIssue[] = [];
      const callbackIssues: EntraLegacyInactivationPendingIssue[] = [];

      const count = await testCase.fn(
        env.tenantId,
        env.clientA,
        [pair.pendingRef, pair.healthyRef],
        {
          managedTenantId: env.managedTenantId,
          mappingId: env.mappingA,
          expectedMappingRevision: 1,
          expectedSiblingMappings,
          issues,
          onPendingReconciliation: (issue) => callbackIssues.push(issue),
        }
      );

      expect(count).toBe(1);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        identity: pair.pendingRef,
        code: 'PENDING_RECONCILIATION',
      });
      expect(callbackIssues).toHaveLength(1);

      const pendingLink = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: pair.pendingLinkId })
        .first();
      const pendingContact = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: pair.pendingContactId })
        .first();
      expect(pendingLink.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
      expect(pendingLink.is_active).toBe(false);
      expect(pendingContact.is_inactive).toBe(false);
      expect(pendingContact.entra_sync_status_reason).toBeNull();

      const healthyLink = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: pair.healthyLinkId })
        .first();
      const healthyContact = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: pair.healthyContactId })
        .first();
      expect(healthyLink.link_status).toBe('inactive');
      expect(healthyLink.is_active).toBe(false);
      expect(healthyContact.is_inactive).toBe(true);
      expect(healthyContact.entra_sync_status_reason).toBe(testCase.expectedReason);
    }

    // Part 2: executeEntraSync exercising all 3 legacy fallback phases in one run with
    // [pendingIdentity, healthySibling] per phase and throwOnStaleTransitionError: true.
    const disPair = await seedPair('sync-dis');
    const delPair = await seedPair('sync-del');
    const exclPair = await seedPair('sync-excl');

    const syncResult = await executeEntraSync({
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      mappingId: env.mappingA,
      expectedMappingRevision: 1,
      expectedSiblingMappings,
      users: [],
      dryRun: false,
      throwOnStaleTransitionError: true,
      deactivateExcludedContacts: true,
      disabledIdentities: [
        {
          ...disPair.pendingRef,
          userPrincipalName: `${disPair.pendingObjId}@shared.test`,
          displayName: 'Pending sync-dis',
        },
        {
          ...disPair.healthyRef,
          userPrincipalName: `${disPair.healthyObjId}@shared.test`,
          displayName: 'Healthy sync-dis',
        },
      ],
      deletedIdentities: [
        {
          ...delPair.pendingRef,
          userPrincipalName: `${delPair.pendingObjId}@shared.test`,
          displayName: 'Pending sync-del',
        },
        {
          ...delPair.healthyRef,
          userPrincipalName: `${delPair.healthyObjId}@shared.test`,
          displayName: 'Healthy sync-del',
        },
      ],
      excludedIdentities: [
        {
          ...exclPair.pendingRef,
          userPrincipalName: `${exclPair.pendingObjId}@shared.test`,
          displayName: 'Pending sync-excl',
          reason: 'no_matching_rule',
        },
        {
          ...exclPair.healthyRef,
          userPrincipalName: `${exclPair.healthyObjId}@shared.test`,
          displayName: 'Healthy sync-excl',
          reason: 'no_matching_rule',
        },
      ],
    });

    expect(syncResult.counters.failed).toBe(3);
    expect(syncResult.counters.inactivated).toBe(3);
    expect(syncResult.excludedContactsOutOfScope).toBe(1);
    expect(syncResult.userIssues.map((i) => i.entraObjectId)).toEqual([
      disPair.pendingObjId,
      delPair.pendingObjId,
      exclPair.pendingObjId,
    ]);
    expect(
      syncResult.userIssues.every(
        (i) => i.severity === 'failure' && i.stage === 'link' && i.contactNameId === null
      )
    ).toBe(true);

    for (const [pair, expectedReason] of [
      [disPair, 'disabled_upstream'],
      [delPair, 'deleted_upstream'],
      [exclPair, 'excluded_by_filter'],
    ] as const) {
      const pendingLink = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: pair.pendingLinkId })
        .first();
      const pendingContact = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: pair.pendingContactId })
        .first();
      expect(pendingLink.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
      expect(pendingLink.is_active).toBe(false);
      expect(pendingContact.is_inactive).toBe(false);

      const healthyLink = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: pair.healthyLinkId })
        .first();
      const healthyContact = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: pair.healthyContactId })
        .first();
      expect(healthyLink.link_status).toBe('inactive');
      expect(healthyLink.is_active).toBe(false);
      expect(healthyContact.is_inactive).toBe(true);
      expect(healthyContact.entra_sync_status_reason).toBe(expectedReason);
    }
  }, HOOK_TIMEOUT);

  it('S8 turn-4 repair (PG): mid-batch non-pending DB failure on identity #2 preserves committed #1 and #3 counts and attributes failure to identity #2 across legacy disabled, deleted, and excluded phases', async () => {
    const env = await seedSharedDirectory();
    const expectedSiblingMappings = buildExpectedSiblingMappings([
      { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
      { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
    ]);

    const seedTriple = async (prefix: string) => {
      const ids = [`${prefix}-1-ok`, `${prefix}-2-boom`, `${prefix}-3-ok`] as const;
      const seeded = [];
      for (const objId of ids) {
        const contactId = randomUUID();
        const linkId = randomUUID();
        await db('contacts').insert({
          tenant: env.tenantId,
          contact_name_id: contactId,
          client_id: env.clientA,
          full_name: `User ${objId}`,
          email: `${objId}@shared.test`,
          is_inactive: false,
        });
        await db('entra_contact_links').insert({
          tenant: env.tenantId,
          link_id: linkId,
          contact_name_id: contactId,
          client_id: env.clientA,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: objId,
          link_status: 'active',
          is_active: true,
        });
        seeded.push({
          objId,
          contactId,
          linkId,
          upn: `${objId}@shared.test`,
          displayName: `User ${objId}`,
        });
      }
      return seeded as [
        (typeof seeded)[number],
        (typeof seeded)[number],
        (typeof seeded)[number],
      ];
    };

    const disTriple = await seedTriple('mid-dis');
    const delTriple = await seedTriple('mid-del');
    const exclTriple = await seedTriple('mid-excl');

    const failTriggerFn = 's8_fail_legacy_midbatch_update';
    const failTriggerName = 'trg_s8_fail_legacy_midbatch_update';

    await db.raw(`
      CREATE OR REPLACE FUNCTION public.${failTriggerFn}()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.entra_object_id IN (
          '${disTriple[1].objId}',
          '${delTriple[1].objId}',
          '${exclTriple[1].objId}'
        ) THEN
          RAISE EXCEPTION 'Simulated mid-batch DB failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.raw(`
      CREATE TRIGGER ${failTriggerName}
      BEFORE UPDATE ON entra_contact_links
      FOR EACH ROW EXECUTE FUNCTION public.${failTriggerFn}();
    `);

    try {
      const syncResult = await executeEntraSync({
        tenantId: env.tenantId,
        clientId: env.clientA,
        managedTenantId: env.managedTenantId,
        mappingId: env.mappingA,
        expectedMappingRevision: 1,
        expectedSiblingMappings,
        users: [],
        dryRun: false,
        throwOnStaleTransitionError: true,
        deactivateExcludedContacts: true,
        disabledIdentities: disTriple.map((entry) => ({
          entraTenantId: env.entraTenantId,
          entraObjectId: entry.objId,
          userPrincipalName: entry.upn,
          displayName: entry.displayName,
        })),
        deletedIdentities: delTriple.map((entry) => ({
          entraTenantId: env.entraTenantId,
          entraObjectId: entry.objId,
          userPrincipalName: entry.upn,
          displayName: entry.displayName,
        })),
        excludedIdentities: exclTriple.map((entry) => ({
          entraTenantId: env.entraTenantId,
          entraObjectId: entry.objId,
          userPrincipalName: entry.upn,
          displayName: entry.displayName,
          reason: 'no_matching_rule',
        })),
      });

      // Committed #1 and #3 in all three phases must be counted (6 total; 2 excluded out-of-scope).
      expect(syncResult.counters.inactivated).toBe(6);
      expect(syncResult.excludedContactsOutOfScope).toBe(2);
      expect(syncResult.counters.failed).toBe(3);

      // Each mid-batch failure must be attributed to identity #2 (never identity #1) with its metadata.
      expect(syncResult.userIssues).toEqual([
        expect.objectContaining({
          severity: 'failure',
          stage: 'link',
          entraObjectId: disTriple[1].objId,
          userPrincipalName: disTriple[1].upn,
          displayName: disTriple[1].displayName,
          contactNameId: null,
        }),
        expect.objectContaining({
          severity: 'failure',
          stage: 'link',
          entraObjectId: delTriple[1].objId,
          userPrincipalName: delTriple[1].upn,
          displayName: delTriple[1].displayName,
          contactNameId: null,
        }),
        expect.objectContaining({
          severity: 'failure',
          stage: 'link',
          entraObjectId: exclTriple[1].objId,
          userPrincipalName: exclTriple[1].upn,
          displayName: exclTriple[1].displayName,
          contactNameId: null,
        }),
      ]);
      for (const issue of syncResult.userIssues) {
        expect(issue.message).toContain('Simulated mid-batch DB failure');
      }

      // Database state: #1 and #3 inactivated with phase reason; #2 rolled back and still active.
      for (const [triple, expectedReason] of [
        [disTriple, 'disabled_upstream'],
        [delTriple, 'deleted_upstream'],
        [exclTriple, 'excluded_by_filter'],
      ] as const) {
        for (const healthy of [triple[0], triple[2]]) {
          const link = await db('entra_contact_links')
            .where({ tenant: env.tenantId, link_id: healthy.linkId })
            .first();
          const contact = await db('contacts')
            .where({ tenant: env.tenantId, contact_name_id: healthy.contactId })
            .first();
          expect(link.is_active).toBe(false);
          expect(link.link_status).toBe('inactive');
          expect(contact.is_inactive).toBe(true);
          expect(contact.entra_sync_status_reason).toBe(expectedReason);
        }

        const failedLink = await db('entra_contact_links')
          .where({ tenant: env.tenantId, link_id: triple[1].linkId })
          .first();
        const failedContact = await db('contacts')
          .where({ tenant: env.tenantId, contact_name_id: triple[1].contactId })
          .first();
        expect(failedLink.is_active).toBe(true);
        expect(failedLink.link_status).toBe('active');
        expect(failedContact.is_inactive).toBe(false);
        expect(failedContact.entra_sync_status_reason).toBeNull();
      }
    } finally {
      await db.raw(`DROP TRIGGER IF EXISTS ${failTriggerName} ON entra_contact_links;`);
      await db.raw(`DROP FUNCTION IF EXISTS public.${failTriggerFn}();`);
    }
  }, HOOK_TIMEOUT);
});
