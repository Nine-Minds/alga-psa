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

    // Verify default registry starts empty (dark S8 posture)
    expect(defaultEntraTransitionEffectRegistry.size).toBe(0);
  }, HOOK_TIMEOUT);

  it('T011: concurrent A vs B workers with outdated sibling mapping revision and stale snapshot serialize, reject stale writes, re-evaluate, and prevent last-writer-win', async () => {
    const env = await seedSharedDirectory();
    const userObjId = 'obj-race-alice';
    const userEmail = 'alice.race@shared.test';

    // 1. Seed initial active link on Client A at snapshot T0.
    const t0 = '2026-12-22T10:00:00.000Z';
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

    const t1Stale = '2026-12-22T10:01:00.000Z';
    const t2Fresh = '2026-12-22T10:05:00.000Z';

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
        collectedAt: '2026-12-22T10:10:00.000Z',
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [newbieObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [userObjId], pages: 1 },
        },
      }
    );

    await Promise.all([
      runManagedDirectorySyncWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        collectSnapshot: async () => newbieSnap,
      }),
      runManagedDirectorySyncWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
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
    const t0 = '2026-12-22T11:00:00.000Z';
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
          snapshotCollectedAt: '2026-12-22T11:05:00.000Z',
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
    const tTransfer = '2026-12-22T11:10:00.000Z';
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
      nowMs: Date.parse('2026-12-22T11:11:00.000Z'),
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
        collectedAt: '2026-12-22T11:15:00.000Z',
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
      nowMs: Date.parse('2026-12-22T11:15:00.000Z'),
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
        collectedAt: '2026-12-22T12:00:00.000Z',
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [sharedObjectId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );
    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenant1.tenantId,
      managedTenantId: tenant1.managedTenantId,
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
      snapshotCollectedAt: '2026-12-22T12:30:00.000Z',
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
        collectedAt: '2026-12-22T12:05:00.000Z',
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [sharedObjectId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    await runManagedDirectorySyncWithDb(db, {
      tenantId: tenant2.tenantId,
      managedTenantId: tenant2.managedTenantId,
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
      lastSnapshotCollectedAt: '2026-12-22T12:05:00.000Z',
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
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          env1.entraTenantId,
          [buildSnapshotUser(env1.entraTenantId, crashObjId, crashEmail)],
          {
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
      snapshotCollectedAt: '2026-12-22T14:00:00.000Z',
      snapshotComplete: true,
      effectRegistry: registry,
    });
    expect(transfer.action).toBe('transferred');
    if (transfer.action !== 'transferred') throw new Error('expected transferred');

    // Simulate worker crash mid-handler: block row is stuck in_progress at 14:00:00Z.
    const crashTimeIso = '2026-12-22T14:00:00.000Z';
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
      nowMs: Date.parse('2026-12-22T14:02:00.000Z'),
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
      nowMs: Date.parse('2026-12-22T14:06:00.000Z'),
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
});
