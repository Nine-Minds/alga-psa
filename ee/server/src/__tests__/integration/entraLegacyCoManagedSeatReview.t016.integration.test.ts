/**
 * PostgreSQL integration tests for Slice S12 ("Legacy seats without a contact link
 * go to review, never matched by email"):
 *   Covers plan pl-f9418610 feature F038 and test T016 on an isolated throwaway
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
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

import {
  acceptCoManagedSeatInvitation,
  createCoManagedSeatArrangement,
  inviteCoManagedSeatTechnician,
  setCoManagedSeatBoardScope,
} from '@alga-psa/co-managed';
import {
  CO_MANAGED_SEAT_RESOLVER_ID,
  coManagedSeatResolver,
} from '@alga-psa/co-managed/seatAuthority';
import {
  BuiltinAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  registerBuiltinRuleResolver,
  type AuthorizationRecord,
} from '@alga-psa/authorization/kernel';
import {
  resolveAuthorizationSubject,
  retainBuiltinResolverSubject,
} from '@alga-psa/authorization/subject';
import { listOpenEntraReconciliationQueue } from '@ee/lib/integrations/entra/reconciliationQueueService';
import {
  ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
  listLegacyCoManagedSeatReviewsWithDb,
} from '@ee/lib/integrations/entra/sync/legacyCoManagedSeatReview';
import {
  drainPendingEntraTransitionEffectsWithDb,
  listIncompleteEntraTransitionReconciliationsWithDb,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import {
  markDisabledEntraUsersInactive,
  markExcludedEntraUsersInactive,
} from '@ee/lib/integrations/entra/sync/disableHandler';
import { applyEntraContactDepartureWithDb } from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import { previewEntraContactTransferDestinationWithDb } from '@ee/lib/integrations/entra/sync/contactTransferCommand';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import { EntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';
import { runManagedDirectorySyncWithDb } from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { runEntraPreflight } from '@ee/lib/integrations/entra/sync/preflightService';
import type {
  EntraDirectorySnapshot,
  EntraDirectorySnapshotUser,
} from '@ee/lib/integrations/entra/snapshot/types';

const DAY_MS = 86_400_000;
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

let snapshotClockMs = Date.now();
function nextMonotonicSnapshotIso(): string {
  snapshotClockMs = Math.max(Date.now(), snapshotClockMs + 10);
  return new Date(snapshotClockMs).toISOString();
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
    displayName: overrides.displayName ?? `Tech ${entraObjectId.slice(0, 8)}`,
    givenName: 'Tech',
    surname: entraObjectId.slice(0, 6),
    accountEnabled: true,
    userType: 'Member',
    assignedLicenseCount: 1,
    jobTitle: 'IT Technician',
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

describe('Entra legacy unlinked co-managed seat manual review (S12 — F038 / T016)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ relationshipRules: [] }),
    rbacEvaluator: async () => true,
  });

  const authorizeFreshRequest = async (tenantId: string, userId: string) => {
    const subject = await resolveAuthorizationSubject(db, {
      tenant: tenantId,
      user: { user_id: userId, user_type: 'internal' },
      requestCache: new RequestLocalAuthorizationCache(),
    });
    return {
      subject,
      decide: (resource: string, action: string, record: AuthorizationRecord) =>
        kernel.authorizeResource({ subject, resource: { type: resource, action }, record }),
    };
  };

  beforeAll(async () => {
    dbName = `alga_entra_s12_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    admin = connectTo('postgres', 2);
    await admin.raw(`CREATE DATABASE "${dbName}"`);

    db = connectTo(dbName, 12);
    state.conn = db;

    const migrationSource = new OverlayMigrationSource([
      path.join(repoRoot, 'server', 'migrations'),
      path.join(repoRoot, 'ee', 'server', 'migrations'),
    ]);
    await db.migrate.latest({ migrationSource: migrationSource as any });

    registerBuiltinRuleResolver(coManagedSeatResolver);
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

  async function seedSharedDirectoryWithSeats(options?: {
    entraTenantId?: string;
    poolCapacity?: number;
    clientASeats?: number;
    clientBSeats?: number;
    clientADeactivateExcluded?: boolean | null;
    clientBDeactivateExcluded?: boolean | null;
    defaultDeactivateExcluded?: boolean;
  }) {
    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = options?.entraTenantId ?? `entra-s12-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();
    const clientB = randomUUID();
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const connectionId = randomUUID();
    const boardA = randomUUID();
    const boardB = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S12 MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s12.test`,
      plan: 'pro',
      product_code: 'psa',
    });

    await db('clients').insert([
      { tenant: tenantId, client_id: clientA, client_name: 'Client Alpha' },
      { tenant: tenantId, client_id: clientB, client_name: 'Client Beta' },
    ]);

    await db('boards').insert([
      { tenant: tenantId, board_id: boardA, board_name: 'Alpha Desk', is_default: false },
      { tenant: tenantId, board_id: boardB, board_name: 'Beta Desk', is_default: false },
    ]);

    await db('co_managed_entitlements').insert({
      tenant: tenantId,
      source: 'hosted',
      source_reference: `sub_${randomUUID()}`,
      capacity: options?.poolCapacity ?? 10,
      verified_at: new Date(Date.now() - 400 * DAY_MS),
      valid_until: new Date(Date.now() + 365 * DAY_MS),
    });

    const arrangementA = await createCoManagedSeatArrangement(db, {
      sponsorTenant: tenantId,
      clientId: clientA,
      operationId: randomUUID(),
      seats: options?.clientASeats ?? 4,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: tenantId,
      arrangementId: arrangementA.arrangement_id,
      boards: [{ boardId: boardA, canCreate: true }],
    });

    const arrangementB = await createCoManagedSeatArrangement(db, {
      sponsorTenant: tenantId,
      clientId: clientB,
      operationId: randomUUID(),
      seats: options?.clientBSeats ?? 4,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: tenantId,
      arrangementId: arrangementB.arrangement_id,
      boards: [{ boardId: boardB, canCreate: true }],
    });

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
      display_name: 'Shared Corp S12',
    });
    await db('entra_sync_settings').insert({
      tenant: tenantId,
      settings_id: randomUUID(),
      sync_enabled: true,
      sync_interval_minutes: 1440,
      field_sync_config: JSON.stringify({ email: true, displayName: true, role: false }),
      user_filter_config: JSON.stringify({
        memberUsersOnly: true,
        deactivateExcludedContacts: options?.defaultDeactivateExcluded ?? true,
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
          options?.clientADeactivateExcluded === undefined
            ? null
            : options.clientADeactivateExcluded,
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
          options?.clientBDeactivateExcluded === undefined
            ? null
            : options.clientBDeactivateExcluded,
      },
    ]);

    return {
      tenantId,
      managedTenantId,
      entraTenantId,
      clientA,
      clientB,
      mappingA,
      mappingB,
      boardA,
      boardB,
      arrangementAId: arrangementA.arrangement_id,
      arrangementBId: arrangementB.arrangement_id,
    };
  }

  async function seedLegacyActiveSeat(params: {
    tenantId: string;
    arrangementId: string;
    userEmail: string;
    invitationEmail?: string;
    state?: 'active' | 'revoked';
  }) {
    const userId = randomUUID();
    const assignmentId = randomUUID();
    const invitationId = params.invitationEmail ? randomUUID() : null;
    const isRevoked = params.state === 'revoked';

    await db('users').insert({
      tenant: params.tenantId,
      user_id: userId,
      username: params.userEmail,
      email: params.userEmail,
      first_name: 'Legacy',
      last_name: 'Tech',
      hashed_password: 'test-password-hash',
      user_type: 'internal',
      is_inactive: isRevoked,
      seat_reader: !isRevoked,
    });

    if (invitationId && params.invitationEmail) {
      await db('user_invitations').insert({
        tenant: params.tenantId,
        invitation_id: invitationId,
        email: params.invitationEmail,
        email_normalized: params.invitationEmail.trim().toLowerCase(),
        first_name: 'Legacy',
        last_name: 'Tech',
        token: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
        expires_at: new Date(Date.now() + DAY_MS),
        used_at: new Date(),
      });
    }

    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(
        trx,
        { tenant: params.tenantId, userId },
        CO_MANAGED_SEAT_RESOLVER_ID
      );
      await trx('co_managed_seat_assignments').insert({
        tenant: params.tenantId,
        assignment_id: assignmentId,
        arrangement_id: params.arrangementId,
        invitation_id: invitationId,
        user_id: userId,
        contact_id: null,
        state: isRevoked ? 'revoked' : 'active',
        revoked_at: isRevoked ? new Date() : null,
        ended_reason: isRevoked ? 'revoked' : null,
      });
    });

    return { userId, assignmentId, invitationId };
  }

  async function seedLegacyInvitedSeat(params: {
    tenantId: string;
    arrangementId: string;
    invitationEmail: string;
  }) {
    const assignmentId = randomUUID();
    const invitationId = randomUUID();

    await db('user_invitations').insert({
      tenant: params.tenantId,
      invitation_id: invitationId,
      email: params.invitationEmail,
      email_normalized: params.invitationEmail.trim().toLowerCase(),
      first_name: 'Legacy',
      last_name: 'Invited',
      token: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
      expires_at: new Date(Date.now() + 7 * DAY_MS),
    });

    await db('co_managed_seat_assignments').insert({
      tenant: params.tenantId,
      assignment_id: assignmentId,
      arrangement_id: params.arrangementId,
      invitation_id: invitationId,
      user_id: null,
      contact_id: null,
      state: 'invited',
    });

    return { assignmentId, invitationId };
  }

  async function snapshotTenantState(tenantId: string) {
    const [contacts, links, effects, reviews, queue, assignments, invitations, users] =
      await Promise.all([
        db('contacts').where({ tenant: tenantId }).orderBy('contact_name_id'),
        db('entra_contact_links').where({ tenant: tenantId }).orderBy('link_id'),
        db('entra_transition_pending_effects').where({ tenant: tenantId }).orderBy('effect_id'),
        db('entra_legacy_co_managed_seat_reviews').where({ tenant: tenantId }).orderBy('review_id'),
        db('entra_contact_reconciliation_queue')
          .where({ tenant: tenantId })
          .orderBy('queue_item_id'),
        db('co_managed_seat_assignments').where({ tenant: tenantId }).orderBy('assignment_id'),
        db('user_invitations').where({ tenant: tenantId }).orderBy('invitation_id'),
        db('users').where({ tenant: tenantId }).orderBy('user_id'),
      ]);
    return { contacts, links, effects, reviews, queue, assignments, invitations, users };
  }

  it('verifies EE migration idempotency (up -> up -> down -> up)', async () => {
    const migration = require(
      path.join(
        repoRoot,
        'ee',
        'server',
        'migrations',
        '20261222180000_create_entra_legacy_co_managed_seat_reviews.cjs'
      )
    );
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasTable('entra_legacy_co_managed_seat_reviews')).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasTable('entra_legacy_co_managed_seat_reviews')).toBe(true);
    await migration.up(db);
  });

  it('T016 (F038): overlap with a live legacy seat holds ownership, leaves the legacy seat & authorization intact, deduplicates one review item on replay, and exposes it only in incomplete reconciliations (never in visible queue or drainer)', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const objId = `obj-overlap-${randomUUID().slice(0, 6)}`;
    const email = `overlap.legacy.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Seed initial linked contact on Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, objId, email, { displayName: 'Overlap Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [objId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // 2. Seed a live legacy active seat (`contact_id IS NULL`) on Client A matching email (mixed case)
    const legacySeat = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: email.toUpperCase(),
    });

    // 3. Dry-run overlap (member of both grp-a and grp-b): predicts legacy review with ZERO writes
    const overlapSnapshot = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [buildSnapshotUser(env.entraTenantId, objId, email, { displayName: 'Overlap Tech' })],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [objId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [objId], pages: 1 },
        },
      }
    );

    const beforeDry = await snapshotTenantState(env.tenantId);
    const dryOverlap = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => overlapSnapshot,
    });
    expect(await snapshotTenantState(env.tenantId)).toEqual(beforeDry);
    expect(dryOverlap.result?.clientResultsById[env.clientA]?.legacyCoManagedSeatReviews).toMatchObject({
      count: 1,
      items: [
        expect.objectContaining({
          action: 'manual_review_legacy_seat',
          assignmentId: legacySeat.assignmentId,
          arrangementId: env.arrangementAId,
          clientId: env.clientA,
          currentState: 'active',
          triggerKind: 'overlap',
          matchedEmail: email,
          matchedSignal: 'user_email',
        }),
      ],
    });

    // 4. Real overlap sync (and immediate replay)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () => overlapSnapshot,
    });
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () => overlapSnapshot,
    });

    // Legacy seat untouched: contact_id STILL NULL, state STILL active, user active, authorization intact!
    const legacyRow = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: legacySeat.assignmentId })
      .first();
    expect(legacyRow.contact_id).toBeNull();
    expect(legacyRow.state).toBe('active');
    expect(legacyRow.revoked_at).toBeNull();

    const legacyUser = await db('users')
      .where({ tenant: env.tenantId, user_id: legacySeat.userId })
      .first();
    expect(legacyUser.is_inactive).toBe(false);
    expect(legacyUser.seat_reader).toBe(true);

    const authClientA = await (
      await authorizeFreshRequest(env.tenantId, legacySeat.userId)
    ).decide('ticket', 'read', { id: randomUUID(), clientId: env.clientA, boardId: env.boardA });
    expect(authClientA.allowed).toBe(true);
    // Overlap MUST NOT grant broader authority on Client B!
    const authClientB = await (
      await authorizeFreshRequest(env.tenantId, legacySeat.userId)
    ).decide('ticket', 'read', { id: randomUUID(), clientId: env.clientB, boardId: env.boardB });
    expect(authClientB.allowed).toBe(false);

    // Exactly ONE deduplicated review item persisted
    const storedReviews = await db('entra_legacy_co_managed_seat_reviews').where({
      tenant: env.tenantId,
    });
    expect(storedReviews).toHaveLength(1);

    // Surfaced in listIncompleteEntraTransitionReconciliationsWithDb with readable client name
    const incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]).toMatchObject({
      effectType: ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
      transitionKind: 'overlap',
      status: 'pending',
      manualReviewRequired: true,
      blockedByIncompleteBlockPhase: false,
      sourceClientId: env.clientA,
      sourceClientName: 'Client Alpha',
      payload: expect.objectContaining({
        manualReviewRequired: true,
        clientName: 'Client Alpha',
        assignmentId: legacySeat.assignmentId,
        arrangementId: env.arrangementAId,
        assignmentState: 'active',
        matchedEmail: email,
        matchedSignal: 'user_email',
      }),
    });

    // Does NOT leak into EntraReconciliationQueue (`listOpenEntraReconciliationQueue`)
    const openQueue = await listOpenEntraReconciliationQueue(env.tenantId, 50);
    expect(
      openQueue.filter(
        (item) =>
          (item.payload as Record<string, unknown> | undefined)?.reason ===
          ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE
      )
    ).toEqual([]);

    // Drain never retries, fails, or loops on legacy manual-review items
    const drain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain).toMatchObject({ processed: 0, completed: 0, failed: 0, linksPromoted: 0 });
  });

  it('T016 (F038): join with a live legacy seat (active on sibling client + invited on target client) links/creates the contact without auto-granting or backfilling contact_id, and records deduplicated review items', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const joinObjId = `obj-join-${randomUUID().slice(0, 6)}`;
    const joinEmail = `join.legacy.${randomUUID().slice(0, 6)}@shared.test`;

    // Active legacy seat on sibling Client A AND invited legacy seat on target Client B
    const siblingActiveLegacy = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: joinEmail,
    });
    const targetInvitedLegacy = await seedLegacyInvitedSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementBId,
      invitationEmail: `  ${joinEmail.toUpperCase()}  `,
    });

    const joinSnapshot = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [buildSnapshotUser(env.entraTenantId, joinObjId, joinEmail, { displayName: 'Joining Tech' })],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [joinObjId], pages: 1 },
        },
      }
    );

    // S15 (F041): Preflight endpoint forwards legacyCoManagedSeatReviews (manual-review only)
    // with readable client names and writes NOTHING to domain/review tables.
    const beforeDry = await snapshotTenantState(env.tenantId);
    const preflight = await runEntraPreflight({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientB,
      snapshotOverride: joinSnapshot,
    });
    expect(await snapshotTenantState(env.tenantId)).toEqual(beforeDry);
    expect(preflight.legacyCoManagedSeatReviews.count).toBe(2);
    expect(
      preflight.legacyCoManagedSeatReviews.items.map((item) => item.assignmentId).sort()
    ).toEqual([siblingActiveLegacy.assignmentId, targetInvitedLegacy.assignmentId].sort());
    expect(preflight.directoryPreview.legacyCoManagedSeatReviews.count).toBe(2);

    // Internal server-side dry-run still computes both legacy review items with zero DB writes
    const dryJoin = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => joinSnapshot,
    });
    expect(await snapshotTenantState(env.tenantId)).toEqual(beforeDry);
    expect(dryJoin.result?.clientResultsById[env.clientB]?.legacyCoManagedSeatReviews?.count).toBe(
      2
    );

    // Real join sync
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () => joinSnapshot,
    });

    // Contact created and linked on Client B
    const joinedLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: joinObjId })
      .first();
    expect(joinedLink).toBeDefined();
    expect(joinedLink.client_id).toBe(env.clientB);
    expect(joinedLink.is_active).toBe(true);

    // NO seat auto-granted for the new contact, and NEITHER legacy seat was backfilled or altered!
    const seatsForJoinedContact = await db('co_managed_seat_assignments').where({
      tenant: env.tenantId,
      contact_id: joinedLink.contact_name_id,
    });
    expect(seatsForJoinedContact).toEqual([]);

    const siblingRow = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: siblingActiveLegacy.assignmentId })
      .first();
    expect(siblingRow.contact_id).toBeNull();
    expect(siblingRow.state).toBe('active');

    const targetRow = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: targetInvitedLegacy.assignmentId })
      .first();
    expect(targetRow.contact_id).toBeNull();
    expect(targetRow.state).toBe('invited');

    // Both review items surfaced with readable client display names
    const incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: joinObjId,
    });
    expect(incomplete).toHaveLength(2);
    expect(incomplete.map((item) => item.payload.clientName).sort()).toEqual([
      'Client Alpha',
      'Client Beta',
    ]);
    expect(incomplete.every((item) => item.transitionKind === 'join')).toBe(true);
    expect(incomplete.every((item) => item.manualReviewRequired === true)).toBe(true);
  });

  it('T016 (F038): return with (a) a live legacy seat goes to review without email-based changes/backfill, and (b) previously revoked seats (linked and legacy) are never restored or flagged', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const returnLiveObjId = `obj-ret-live-${randomUUID().slice(0, 6)}`;
    const returnLiveEmail = `ret.live.${randomUUID().slice(0, 6)}@shared.test`;
    const returnRevokedObjId = `obj-ret-rev-${randomUUID().slice(0, 6)}`;
    const returnRevokedEmail = `ret.revoked.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Initial join for both users on Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, returnLiveObjId, returnLiveEmail, {
              displayName: 'Return Live Legacy',
            }),
            buildSnapshotUser(env.entraTenantId, returnRevokedObjId, returnRevokedEmail, {
              displayName: 'Return Revoked Seat',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [returnLiveObjId, returnRevokedObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const revokedLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: returnRevokedObjId })
      .first();

    // Give returnRevokedObjId a properly linked seat AND a previously revoked legacy seat
    const linkedInv = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: revokedLink.contact_name_id,
    });
    const linkedAccepted = await acceptCoManagedSeatInvitation(db, {
      token: linkedInv.token,
      password: 'StrongPassword!123',
    });
    const preRevokedLegacy = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: returnRevokedEmail,
      state: 'revoked',
    });

    // 2. Both depart (disabled) -> revokes linkedAccepted via S11 and deactivates both links
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, returnLiveObjId, returnLiveEmail, {
              displayName: 'Return Live Legacy',
              accountEnabled: false,
            }),
            buildSnapshotUser(env.entraTenantId, returnRevokedObjId, returnRevokedEmail, {
              displayName: 'Return Revoked Seat',
              accountEnabled: false,
            }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const linkedAfterDep = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: linkedAccepted.assignment_id })
      .first();
    expect(linkedAfterDep.state).toBe('revoked');

    // 3. Seed live legacy seat (`contact_id IS NULL`) for returnLiveEmail BEFORE return
    const liveLegacyOnReturn = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: returnLiveEmail,
    });

    // 4. Both users return to Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, returnLiveObjId, returnLiveEmail, {
              displayName: 'Return Live Legacy',
              accountEnabled: true,
            }),
            buildSnapshotUser(env.entraTenantId, returnRevokedObjId, returnRevokedEmail, {
              displayName: 'Return Revoked Seat',
              accountEnabled: true,
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [returnLiveObjId, returnRevokedObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // (a) Live legacy seat on return: untouched (`contact_id` still NULL, state active), review recorded!
    const liveLegacyAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: liveLegacyOnReturn.assignmentId })
      .first();
    expect(liveLegacyAfter.contact_id).toBeNull();
    expect(liveLegacyAfter.state).toBe('active');

    const liveReviews = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      entraObjectId: returnLiveObjId,
    });
    expect(liveReviews).toHaveLength(1);
    expect(liveReviews[0]).toMatchObject({
      effectType: ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
      transitionKind: 'return',
      manualReviewRequired: true,
      destinationClientName: 'Client Alpha',
      payload: expect.objectContaining({
        assignmentId: liveLegacyOnReturn.assignmentId,
        matchedEmail: returnLiveEmail,
      }),
    });

    // (b) Previously revoked seats (both linked AND legacy): STILL revoked, NO new seat, NO review!
    const linkedAfterReturn = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: linkedAccepted.assignment_id })
      .first();
    expect(linkedAfterReturn.state).toBe('revoked');

    const preRevokedLegacyAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: preRevokedLegacy.assignmentId })
      .first();
    expect(preRevokedLegacyAfter.state).toBe('revoked');
    expect(preRevokedLegacyAfter.contact_id).toBeNull();

    const liveSeatsForRevokedContact = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, contact_id: revokedLink.contact_name_id })
      .whereNot('state', 'revoked');
    expect(liveSeatsForRevokedContact).toEqual([]);

    const revokedReviews = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      entraObjectId: returnRevokedObjId,
    });
    expect(revokedReviews).toEqual([]);
  });

  it('T016 (F038): authority-ending transitions (departure, transfer with email rename, policy exclusion, legacy disableHandler) revoke linked seats via S11 while routing suspect legacy seats to review without stalling link promotion, and preserve unrelated seats, MSP users (even same email), customer workspaces, and a second PSA tenant', async () => {
    const sharedEntraTenantId = `entra-s12-iso-${randomUUID().slice(0, 8)}`;
    const env1 = await seedSharedDirectoryWithSeats({
      entraTenantId: sharedEntraTenantId,
      poolCapacity: 20,
      clientASeats: 10,
      clientBSeats: 10,
    });
    const env2 = await seedSharedDirectoryWithSeats({
      entraTenantId: sharedEntraTenantId,
      poolCapacity: 10,
      clientASeats: 5,
      clientBSeats: 5,
    });

    const txObjId = `obj-tx-${randomUUID().slice(0, 6)}`;
    const txOldEmail = `tx.old.${randomUUID().slice(0, 6)}@shared.test`;
    const txNewEmail = `tx.new.${randomUUID().slice(0, 6)}@shared.test`;
    const depObjId = `obj-dep-${randomUUID().slice(0, 6)}`;
    const depEmail = `dep.leg.${randomUUID().slice(0, 6)}@shared.test`;
    const exclObjId = `obj-excl-${randomUUID().slice(0, 6)}`;
    const exclEmail = `excl.leg.${randomUUID().slice(0, 6)}@shared.test`;
    const legacyDisableObjId = `obj-legdis-${randomUUID().slice(0, 6)}`;
    const legacyDisableEmail = `legdis.${randomUUID().slice(0, 6)}@shared.test`;
    const legacyExclObjId = `obj-legexcl-${randomUUID().slice(0, 6)}`;
    const legacyExclEmail = `legexcl.${randomUUID().slice(0, 6)}@shared.test`;
    const peerObjId = `obj-peer-${randomUUID().slice(0, 6)}`;
    const peerEmail = `peer.${randomUUID().slice(0, 6)}@shared.test`;

    // Seed initial contacts in Tenant 1
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, txObjId, txOldEmail, { displayName: 'Tx Tech' }),
            buildSnapshotUser(sharedEntraTenantId, depObjId, depEmail, { displayName: 'Dep Tech' }),
            buildSnapshotUser(sharedEntraTenantId, exclObjId, exclEmail, { displayName: 'Excl Tech' }),
            buildSnapshotUser(sharedEntraTenantId, legacyDisableObjId, legacyDisableEmail, {
              displayName: 'Legacy Disable',
            }),
            buildSnapshotUser(sharedEntraTenantId, legacyExclObjId, legacyExclEmail, {
              displayName: 'Legacy Exclude',
            }),
            buildSnapshotUser(sharedEntraTenantId, peerObjId, peerEmail, { displayName: 'Peer Tech' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [
                  txObjId,
                  depObjId,
                  exclObjId,
                  legacyDisableObjId,
                  legacyExclObjId,
                  peerObjId,
                ],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // Seed matching Entra IDs & emails in Tenant 2 (MUST stay 100% isolated!)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env2.tenantId,
      managedTenantId: env2.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env2.managedTenantId,
          sharedEntraTenantId,
          [buildSnapshotUser(sharedEntraTenantId, txObjId, txOldEmail, { displayName: 'T2 Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [txObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const getContactId = async (tenantId: string, objId: string) => {
      const row = await db('entra_contact_links')
        .where({ tenant: tenantId, entra_object_id: objId })
        .first();
      return String(row.contact_name_id);
    };

    const txContactAId = await getContactId(env1.tenantId, txObjId);
    const peerContactAId = await getContactId(env1.tenantId, peerObjId);

    // Linked seat for txContactAId (MUST STILL revoke via S11!) + linked seat for peer (MUST stay active!)
    const txLinkedInv = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env1.tenantId,
      arrangementId: env1.arrangementAId,
      contactId: txContactAId,
    });
    const txLinkedSeat = await acceptCoManagedSeatInvitation(db, {
      token: txLinkedInv.token,
      password: 'StrongPassword!123',
    });

    const peerInv = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env1.tenantId,
      arrangementId: env1.arrangementAId,
      contactId: peerContactAId,
    });
    const peerSeat = await acceptCoManagedSeatInvitation(db, {
      token: peerInv.token,
      password: 'StrongPassword!123',
    });

    // Legacy unlinked seats (`contact_id IS NULL`) on Client A:
    // - txLegacySeat matches txOldEmail via invitation email (even after Entra email renames to txNewEmail!)
    const txLegacySeat = await seedLegacyActiveSeat({
      tenantId: env1.tenantId,
      arrangementId: env1.arrangementAId,
      userEmail: `other.login.${randomUUID().slice(0, 6)}@shared.test`,
      invitationEmail: txOldEmail,
    });
    // - depLegacySeat (invited) matches depEmail
    const depLegacySeat = await seedLegacyInvitedSeat({
      tenantId: env1.tenantId,
      arrangementId: env1.arrangementAId,
      invitationEmail: depEmail,
    });
    // - exclLegacySeat (active) matches exclEmail
    const exclLegacySeat = await seedLegacyActiveSeat({
      tenantId: env1.tenantId,
      arrangementId: env1.arrangementAId,
      userEmail: exclEmail,
    });
    // - legacyDisableSeat & legacyExclSeat for legacy disableHandler paths
    const legDisSeat = await seedLegacyActiveSeat({
      tenantId: env1.tenantId,
      arrangementId: env1.arrangementAId,
      userEmail: legacyDisableEmail,
    });
    const legExclSeat = await seedLegacyInvitedSeat({
      tenantId: env1.tenantId,
      arrangementId: env1.arrangementAId,
      invitationEmail: legacyExclEmail,
    });
    // - unrelatedLegacySeat (different email -> MUST NEVER be flagged or touched!)
    const unrelatedLegacySeat = await seedLegacyActiveSeat({
      tenantId: env1.tenantId,
      arrangementId: env1.arrangementAId,
      userEmail: `unrelated.legacy.${randomUUID().slice(0, 6)}@shared.test`,
    });
    // - Tenant 2 legacy seat with the EXACT same txOldEmail (MUST stay isolated!)
    const t2LegacySeat = await seedLegacyActiveSeat({
      tenantId: env2.tenantId,
      arrangementId: env2.arrangementAId,
      userEmail: txOldEmail,
    });

    // Ordinary MSP internal user sharing the EXACT same email as depEmail (MUST NEVER be touched or flagged!)
    const sameEmailMspUserId = randomUUID();
    await db('users').insert({
      tenant: env1.tenantId,
      user_id: sameEmailMspUserId,
      username: `msp-${randomUUID().slice(0, 6)}`,
      email: depEmail,
      first_name: 'MSP',
      last_name: 'Staff',
      hashed_password: 'test-password-hash',
      user_type: 'internal',
      is_inactive: false,
      seat_reader: false,
    });

    // Customer workspace (`product_code = 'co_managed'`) + relationship + allocation (MUST stay untouched!)
    const workspaceTenantId = randomUUID();
    const workspaceAllocationId = randomUUID();
    const workspaceRelId = randomUUID();
    const workspaceAcceptedBy = randomUUID();
    await db('tenants').insert({
      tenant: workspaceTenantId,
      client_name: 'Co-Managed Customer Workspace',
      email: `ws-${workspaceTenantId.slice(0, 6)}@workspace.test`,
      plan: 'pro',
      product_code: 'co_managed',
    });
    await db('co_management_relationships').insert({
      tenant: workspaceTenantId,
      relationship_id: workspaceRelId,
      sponsor_tenant: env1.tenantId,
      sponsor_client_id: env1.clientA,
      state: 'active',
      accepted_by: workspaceAcceptedBy,
      accepted_at: new Date(),
    });
    await db('co_managed_allocations').insert({
      tenant: env1.tenantId,
      allocation_id: workspaceAllocationId,
      operation_id: randomUUID(),
      request_fingerprint: 'a'.repeat(64),
      allocation_kind: 'workspace',
      customer_tenant: workspaceTenantId,
      relationship_id: workspaceRelId,
      seats: 2,
      state: 'active',
    });

    // Execute Transfer (with email rename txOldEmail -> txNewEmail), Departure (depObjId), and Exclusion (exclObjId)
    const runResult = await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, txObjId, txNewEmail, { displayName: 'Tx Tech' }),
            buildSnapshotUser(sharedEntraTenantId, depObjId, depEmail, {
              displayName: 'Dep Tech',
              accountEnabled: false,
            }),
            buildSnapshotUser(sharedEntraTenantId, exclObjId, exclEmail, {
              displayName: 'Excl Tech',
            }),
            buildSnapshotUser(sharedEntraTenantId, legacyDisableObjId, legacyDisableEmail, {
              displayName: 'Legacy Disable',
            }),
            buildSnapshotUser(sharedEntraTenantId, legacyExclObjId, legacyExclEmail, {
              displayName: 'Legacy Exclude',
            }),
            buildSnapshotUser(sharedEntraTenantId, peerObjId, peerEmail, { displayName: 'Peer Tech' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [legacyDisableObjId, legacyExclObjId, peerObjId],
                pages: 1,
              },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [txObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    // S11 linked seat on txObjId WAS revoked AND canonical link promoted cleanly (NOT wedged by legacy review!)
    expect(runResult.postDrainResult?.completed).toBe(1);
    expect(runResult.postDrainResult?.linksPromoted).toBe(1);
    const txLinkedAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: txLinkedSeat.assignment_id })
      .first();
    expect(txLinkedAfter.state).toBe('revoked');

    const txLinkAfter = await db('entra_contact_links')
      .where({ tenant: env1.tenantId, entra_object_id: txObjId })
      .first();
    expect(txLinkAfter.client_id).toBe(env1.clientB);
    expect(txLinkAfter.is_active).toBe(true);
    expect(txLinkAfter.link_status).toBe('active');

    // Also exercise legacy disableHandler paths (departure + exclusion)
    await markDisabledEntraUsersInactive(
      env1.tenantId,
      env1.clientA,
      [{ entraTenantId: sharedEntraTenantId, entraObjectId: legacyDisableObjId }],
      { managedTenantId: env1.managedTenantId, mappingId: env1.mappingA, syncRunId: 'non-uuid-dis-1' }
    );
    await markExcludedEntraUsersInactive(
      env1.tenantId,
      env1.clientA,
      [{ entraTenantId: sharedEntraTenantId, entraObjectId: legacyExclObjId }],
      { managedTenantId: env1.managedTenantId, mappingId: env1.mappingA, syncRunId: 'non-uuid-excl-1' }
    );

    // ALL five suspect legacy seats MUST remain 100% untouched (contact_id NULL, state unchanged)!
    for (const check of [
      { id: txLegacySeat.assignmentId, expectedState: 'active' },
      { id: depLegacySeat.assignmentId, expectedState: 'invited' },
      { id: exclLegacySeat.assignmentId, expectedState: 'active' },
      { id: legDisSeat.assignmentId, expectedState: 'active' },
      { id: legExclSeat.assignmentId, expectedState: 'invited' },
    ]) {
      const row = await db('co_managed_seat_assignments')
        .where({ tenant: env1.tenantId, assignment_id: check.id })
        .first();
      expect(row.contact_id).toBeNull();
      expect(row.state).toBe(check.expectedState);
      expect(row.revoked_at).toBeNull();
    }

    // All 5 legacy reviews surfaced via listIncompleteEntraTransitionReconciliationsWithDb
    const t1Incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
    });
    expect(t1Incomplete).toHaveLength(5);
    const byObj = new Map(t1Incomplete.map((item) => [item.entraObjectId, item]));
    expect(byObj.get(txObjId)).toMatchObject({
      transitionKind: 'transfer',
      sourceClientName: 'Client Alpha',
      destinationClientName: 'Client Beta',
      manualReviewRequired: true,
      payload: expect.objectContaining({
        assignmentId: txLegacySeat.assignmentId,
        matchedEmail: txOldEmail,
        matchedSignal: 'invitation_email',
        clientName: 'Client Alpha',
      }),
    });
    expect(byObj.get(depObjId)).toMatchObject({
      transitionKind: 'departure',
      sourceClientName: 'Client Alpha',
      payload: expect.objectContaining({
        assignmentId: depLegacySeat.assignmentId,
        assignmentState: 'invited',
        matchedSignal: 'invitation_email',
      }),
    });
    expect(byObj.get(exclObjId)).toMatchObject({
      transitionKind: 'exclusion',
      sourceClientName: 'Client Alpha',
      payload: expect.objectContaining({
        assignmentId: exclLegacySeat.assignmentId,
        assignmentState: 'active',
        matchedSignal: 'user_email',
      }),
    });
    expect(byObj.get(legacyDisableObjId)).toMatchObject({
      transitionKind: 'departure',
      sourceClientName: 'Client Alpha',
      payload: expect.objectContaining({
        assignmentId: legDisSeat.assignmentId,
        rawSyncRunId: 'non-uuid-dis-1',
      }),
    });
    expect(byObj.get(legacyExclObjId)).toMatchObject({
      transitionKind: 'exclusion',
      sourceClientName: 'Client Alpha',
      payload: expect.objectContaining({
        assignmentId: legExclSeat.assignmentId,
        rawSyncRunId: 'non-uuid-excl-1',
      }),
    });

    // Verify filter support: clientId, transitionId, limit
    const txByTransition = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env1.tenantId,
      transitionId: byObj.get(txObjId)!.transitionId,
    });
    expect(txByTransition).toHaveLength(1);
    expect(txByTransition[0].entraObjectId).toBe(txObjId);

    const limited = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env1.tenantId,
      clientId: env1.clientA,
      limit: 2,
    });
    expect(limited).toHaveLength(2);

    // Direct typed reader also matches
    const directReviews = await listLegacyCoManagedSeatReviewsWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
    });
    expect(directReviews).toHaveLength(5);

    // PRESERVATION CHECKS:
    // 1. Unrelated linked seat (peer) still active & authorized
    const peerSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: peerSeat.assignment_id })
      .first();
    expect(peerSeatAfter.state).toBe('active');
    expect(
      (
        await (await authorizeFreshRequest(env1.tenantId, peerSeat.user_id)).decide(
          'ticket',
          'read',
          { id: randomUUID(), clientId: env1.clientA, boardId: env1.boardA }
        )
      ).allowed
    ).toBe(true);

    // 2. Unrelated legacy seat (different email) still active & NEVER flagged
    const unrelatedLegacyAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: unrelatedLegacySeat.assignmentId })
      .first();
    expect(unrelatedLegacyAfter.state).toBe('active');
    expect(unrelatedLegacyAfter.contact_id).toBeNull();
    expect(
      t1Incomplete.some((item) => item.payload.assignmentId === unrelatedLegacySeat.assignmentId)
    ).toBe(false);

    // 3. Ordinary MSP internal user sharing depEmail is 100% untouched & NEVER flagged
    const mspUserAfter = await db('users')
      .where({ tenant: env1.tenantId, user_id: sameEmailMspUserId })
      .first();
    expect(mspUserAfter.is_inactive).toBe(false);
    expect(mspUserAfter.seat_reader).toBe(false);
    expect(t1Incomplete.some((item) => item.payload.userId === sameEmailMspUserId)).toBe(false);

    // 4. Customer workspace tenant, allocation, relationship, and seat arrangements 100% untouched
    const wsTenantAfter = await db('tenants').where({ tenant: workspaceTenantId }).first();
    expect(wsTenantAfter.product_code).toBe('co_managed');
    const wsRelAfter = await db('co_management_relationships')
      .where({ tenant: workspaceTenantId, relationship_id: workspaceRelId })
      .first();
    expect(wsRelAfter.state).toBe('active');
    const wsAllocAfter = await db('co_managed_allocations')
      .where({ tenant: env1.tenantId, allocation_id: workspaceAllocationId })
      .first();
    expect(wsAllocAfter.state).toBe('active');
    const arrAAfter = await db('co_managed_seat_arrangements')
      .where({ tenant: env1.tenantId, arrangement_id: env1.arrangementAId })
      .first();
    expect(arrAAfter.state).toBe('active');

    // 5. Tenant 2 with identical external Entra IDs & email is 100% untouched and sees ZERO reviews
    const t2SeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env2.tenantId, assignment_id: t2LegacySeat.assignmentId })
      .first();
    expect(t2SeatAfter.state).toBe('active');
    expect(t2SeatAfter.contact_id).toBeNull();
    const t2Incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env2.tenantId,
      managedTenantId: env2.managedTenantId,
    });
    expect(t2Incomplete).toEqual([]);
  });

  it('T016 (F038): updating an open legacy review across different triggers (join -> departure and transfer -> overlap) clears stale transition_id and source/destination fields', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const joinDepObjId = `obj-jd-${randomUUID().slice(0, 6)}`;
    const joinDepEmail = `jd.${randomUUID().slice(0, 6)}@shared.test`;
    const txOverlapObjId = `obj-to-${randomUUID().slice(0, 6)}`;
    const txOverlapEmail = `to.${randomUUID().slice(0, 6)}@shared.test`;

    // Seed live legacy active seats (`contact_id IS NULL`) on Client A for both users
    const joinDepLegacy = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: joinDepEmail,
    });
    const txOverlapLegacy = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: txOverlapEmail,
    });

    // 1. Both users join Client A -> open reviews with trigger_kind = 'join', destination = Client A, source = NULL
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, joinDepObjId, joinDepEmail, {
              displayName: 'Join Then Depart',
            }),
            buildSnapshotUser(env.entraTenantId, txOverlapObjId, txOverlapEmail, {
              displayName: 'Transfer Then Overlap',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [joinDepObjId, txOverlapObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const joinReviewRow = await db('entra_legacy_co_managed_seat_reviews')
      .where({
        tenant: env.tenantId,
        entra_object_id: joinDepObjId,
        assignment_id: joinDepLegacy.assignmentId,
      })
      .first();
    expect(joinReviewRow).toBeDefined();
    expect(joinReviewRow.trigger_kind).toBe('join');
    expect(joinReviewRow.transition_id).toBeNull();
    expect(joinReviewRow.source_client_id).toBeNull();
    expect(joinReviewRow.source_contact_name_id).toBeNull();
    expect(joinReviewRow.destination_client_id).toBe(env.clientA);
    expect(joinReviewRow.destination_contact_name_id).toBeTruthy();

    // 2. joinDepObjId departs (disabled) AND txOverlapObjId transfers A -> B
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, joinDepObjId, joinDepEmail, {
              displayName: 'Join Then Depart',
              accountEnabled: false,
            }),
            buildSnapshotUser(env.entraTenantId, txOverlapObjId, txOverlapEmail, {
              displayName: 'Transfer Then Overlap',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [txOverlapObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    // join -> departure MUST update the same open row and clear stale destination_* fields
    const afterDepartRows = await db('entra_legacy_co_managed_seat_reviews').where({
      tenant: env.tenantId,
      entra_object_id: joinDepObjId,
      assignment_id: joinDepLegacy.assignmentId,
    });
    expect(afterDepartRows).toHaveLength(1);
    expect(afterDepartRows[0].review_id).toBe(joinReviewRow.review_id);
    expect(afterDepartRows[0].trigger_kind).toBe('departure');
    expect(afterDepartRows[0].transition_id).toBeTruthy();
    expect(afterDepartRows[0].source_client_id).toBe(env.clientA);
    expect(afterDepartRows[0].source_contact_name_id).toBeTruthy();
    expect(afterDepartRows[0].destination_client_id).toBeNull();
    expect(afterDepartRows[0].destination_contact_name_id).toBeNull();

    const departIncomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: joinDepObjId,
    });
    expect(departIncomplete).toHaveLength(1);
    expect(departIncomplete[0]).toMatchObject({
      transitionKind: 'departure',
      sourceClientId: env.clientA,
      sourceClientName: 'Client Alpha',
      destinationClientId: null,
      destinationClientName: null,
    });

    // transfer A -> B sets transition_id, source = Client A, destination = Client B
    const transferReviewRow = await db('entra_legacy_co_managed_seat_reviews')
      .where({
        tenant: env.tenantId,
        entra_object_id: txOverlapObjId,
        assignment_id: txOverlapLegacy.assignmentId,
      })
      .first();
    expect(transferReviewRow.trigger_kind).toBe('transfer');
    expect(transferReviewRow.transition_id).toBeTruthy();
    expect(transferReviewRow.source_client_id).toBe(env.clientA);
    expect(transferReviewRow.destination_client_id).toBe(env.clientB);
    expect(transferReviewRow.destination_contact_name_id).toBeTruthy();
    const staleTransferTransitionId = String(transferReviewRow.transition_id);

    // 3. Now txOverlapObjId enters overlap (in both grp-a and grp-b) while owned by Client B
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, joinDepObjId, joinDepEmail, {
              displayName: 'Join Then Depart',
              accountEnabled: false,
            }),
            buildSnapshotUser(env.entraTenantId, txOverlapObjId, txOverlapEmail, {
              displayName: 'Transfer Then Overlap',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [txOverlapObjId],
                pages: 1,
              },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [txOverlapObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    // transfer -> overlap MUST update the same open row and clear stale transition_id & destination_* fields
    const afterOverlapRows = await db('entra_legacy_co_managed_seat_reviews').where({
      tenant: env.tenantId,
      entra_object_id: txOverlapObjId,
      assignment_id: txOverlapLegacy.assignmentId,
    });
    expect(afterOverlapRows).toHaveLength(1);
    expect(afterOverlapRows[0].review_id).toBe(transferReviewRow.review_id);
    expect(afterOverlapRows[0].trigger_kind).toBe('overlap');
    expect(afterOverlapRows[0].transition_id).toBeNull();
    expect(afterOverlapRows[0].source_client_id).toBe(env.clientB);
    expect(afterOverlapRows[0].source_contact_name_id).toBeTruthy();
    expect(afterOverlapRows[0].destination_client_id).toBeNull();
    expect(afterOverlapRows[0].destination_contact_name_id).toBeNull();

    // Read model reflects clean overlap metadata and NO LONGER matches stale transfer transitionId
    const overlapIncomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: txOverlapObjId,
    });
    expect(overlapIncomplete).toHaveLength(1);
    expect(overlapIncomplete[0]).toMatchObject({
      transitionKind: 'overlap',
      sourceClientId: env.clientB,
      sourceClientName: 'Client Beta',
      destinationClientId: null,
      destinationClientName: null,
    });
    const staleTransitionLookup = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      transitionId: staleTransferTransitionId,
    });
    expect(staleTransitionLookup).toEqual([]);
  });

  it('T016 (F038): unlinked scoped departure in a single-client directory (dry-run, live planned sync, and live legacy disableHandler) surfaces and persists legacy seat manual review without mutating seat or creating contact/link', async () => {
    const tenantId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-single-${randomUUID().slice(0, 8)}`;
    const clientSingle = randomUUID();
    const clientOther = randomUUID();
    const mappingSingle = randomUUID();
    const boardSingle = randomUUID();
    const connectionId = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `Single Client MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@single.test`,
      plan: 'pro',
      product_code: 'psa',
    });
    await db('clients').insert([
      { tenant: tenantId, client_id: clientSingle, client_name: 'Solo Client' },
      { tenant: tenantId, client_id: clientOther, client_name: 'Other Client' },
    ]);
    await db('boards').insert({
      tenant: tenantId,
      board_id: boardSingle,
      board_name: 'Solo Desk',
      is_default: false,
    });
    await db('co_managed_entitlements').insert({
      tenant: tenantId,
      source: 'hosted',
      source_reference: `sub_${randomUUID()}`,
      capacity: 10,
      verified_at: new Date(Date.now() - 400 * DAY_MS),
      valid_until: new Date(Date.now() + 365 * DAY_MS),
    });
    const arrangementSingle = await createCoManagedSeatArrangement(db, {
      sponsorTenant: tenantId,
      clientId: clientSingle,
      operationId: randomUUID(),
      seats: 4,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: tenantId,
      arrangementId: arrangementSingle.arrangement_id,
      boards: [{ boardId: boardSingle, canCreate: true }],
    });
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
      display_name: 'Solo Corp',
    });
    await db('entra_sync_settings').insert({
      tenant: tenantId,
      settings_id: randomUUID(),
      sync_enabled: true,
      sync_interval_minutes: 1440,
      field_sync_config: JSON.stringify({ email: true, displayName: true }),
      user_filter_config: JSON.stringify({ memberUsersOnly: true, deactivateExcludedContacts: true }),
    });
    // Single-client unpartitioned legacy mapping
    await db('entra_client_tenant_mappings').insert({
      tenant: tenantId,
      mapping_id: mappingSingle,
      managed_tenant_id: managedTenantId,
      client_id: clientSingle,
      mapping_state: 'mapped',
      is_active: true,
      revision: 1,
      partition_criteria: null,
      deactivate_excluded_contacts: null,
    });

    const unlinkedObjId = `obj-solo-dep-${randomUUID().slice(0, 6)}`;
    const unlinkedEmail = `solo.dep.${randomUUID().slice(0, 6)}@solo.test`;
    const legacyHandlerObjId = `obj-solo-leg-${randomUUID().slice(0, 6)}`;
    const legacyHandlerEmail = `solo.leg.${randomUUID().slice(0, 6)}@solo.test`;
    const foreignObjId = `obj-foreign-owned-${randomUUID().slice(0, 6)}`;
    const foreignEmail = `foreign.owned.${randomUUID().slice(0, 6)}@solo.test`;

    const plannedLegacySeat = await seedLegacyActiveSeat({
      tenantId,
      arrangementId: arrangementSingle.arrangement_id,
      userEmail: unlinkedEmail,
    });
    const handlerLegacySeat = await seedLegacyInvitedSeat({
      tenantId,
      arrangementId: arrangementSingle.arrangement_id,
      invitationEmail: legacyHandlerEmail,
    });
    const foreignLegacySeat = await seedLegacyActiveSeat({
      tenantId,
      arrangementId: arrangementSingle.arrangement_id,
      userEmail: foreignEmail,
    });

    // Seed a canonical link for foreignObjId owned by clientOther (NOT clientSingle)
    const foreignContactId = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: foreignContactId,
      client_id: clientOther,
      full_name: 'Foreign Owned Tech',
      email: foreignEmail,
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: tenantId,
      link_id: randomUUID(),
      client_id: clientOther,
      contact_name_id: foreignContactId,
      entra_tenant_id: entraTenantId,
      entra_object_id: foreignObjId,
      is_active: true,
      link_status: 'active',
    });

    const singleDepartureSnapshot = buildSnapshot(
      managedTenantId,
      entraTenantId,
      [
        buildSnapshotUser(entraTenantId, unlinkedObjId, unlinkedEmail, {
          displayName: 'Unlinked Solo Departed',
          accountEnabled: false,
        }),
      ]
    );

    // 1. Dry-run surfaces the legacy seat manual review without counting contact inactivation or writing to DB
    const beforeDry = await snapshotTenantState(tenantId);
    const dryRunRes = await runManagedDirectorySyncWithDb(db, {
      tenantId,
      managedTenantId,
      dryRun: true,
      collectSnapshot: async () => singleDepartureSnapshot,
    });
    expect(await snapshotTenantState(tenantId)).toEqual(beforeDry);
    const dryClientRes = dryRunRes.result?.clientResultsById[clientSingle];
    expect(dryClientRes?.counters.inactivated).toBe(0);
    expect(dryClientRes?.legacyCoManagedSeatReviews).toMatchObject({
      count: 1,
      items: [
        expect.objectContaining({
          triggerKind: 'departure',
          entraObjectId: unlinkedObjId,
          clientId: clientSingle,
          assignmentId: plannedLegacySeat.assignmentId,
          matchedEmail: unlinkedEmail,
        }),
      ],
    });

    // 2. Live planned sync records the open manual-review item without mutating the seat or creating contacts/links
    await runManagedDirectorySyncWithDb(db, {
      tenantId,
      managedTenantId,
      collectSnapshot: async () => singleDepartureSnapshot,
    });

    const unlinkedLinkAfter = await db('entra_contact_links')
      .where({ tenant: tenantId, entra_object_id: unlinkedObjId })
      .first();
    expect(unlinkedLinkAfter).toBeUndefined();
    const unlinkedContactsAfter = await db('contacts').where({
      tenant: tenantId,
      client_id: clientSingle,
    });
    expect(unlinkedContactsAfter).toEqual([]);
    const plannedSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: tenantId, assignment_id: plannedLegacySeat.assignmentId })
      .first();
    expect(plannedSeatAfter.state).toBe('active');
    expect(plannedSeatAfter.contact_id).toBeNull();

    // 3. Direct live legacy handler for an unlinked identity records review without mutating seat/contacts/links,
    //    while foreign-owned identity records NO review on clientSingle.
    const handlerInactivated = await markDisabledEntraUsersInactive(
      tenantId,
      clientSingle,
      [
        {
          entraTenantId,
          entraObjectId: legacyHandlerObjId,
          displayName: 'Unlinked Legacy Handler',
          email: legacyHandlerEmail,
          userPrincipalName: legacyHandlerEmail,
        },
        {
          entraTenantId,
          entraObjectId: foreignObjId,
          displayName: 'Foreign Owned Tech',
          email: foreignEmail,
          userPrincipalName: foreignEmail,
        },
      ],
      { managedTenantId, mappingId: mappingSingle, syncRunId: 'unlinked-leg-run-1' }
    );
    expect(handlerInactivated).toBe(0);

    const handlerSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: tenantId, assignment_id: handlerLegacySeat.assignmentId })
      .first();
    expect(handlerSeatAfter.state).toBe('invited');
    expect(handlerSeatAfter.contact_id).toBeNull();
    const foreignSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: tenantId, assignment_id: foreignLegacySeat.assignmentId })
      .first();
    expect(foreignSeatAfter.state).toBe('active');
    expect(foreignSeatAfter.contact_id).toBeNull();

    const incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId,
      managedTenantId,
    });
    expect(incomplete).toHaveLength(2);
    const byObj = new Map(incomplete.map((item) => [item.entraObjectId, item]));
    expect(byObj.get(unlinkedObjId)).toMatchObject({
      transitionKind: 'departure',
      linkId: null,
      sourceClientId: clientSingle,
      sourceClientName: 'Solo Client',
      sourceContactNameId: null,
      manualReviewRequired: true,
      payload: expect.objectContaining({
        assignmentId: plannedLegacySeat.assignmentId,
        matchedEmail: unlinkedEmail,
      }),
    });
    expect(byObj.get(legacyHandlerObjId)).toMatchObject({
      transitionKind: 'departure',
      linkId: null,
      sourceClientId: clientSingle,
      sourceClientName: 'Solo Client',
      sourceContactNameId: null,
      manualReviewRequired: true,
      payload: expect.objectContaining({
        assignmentId: handlerLegacySeat.assignmentId,
        matchedEmail: legacyHandlerEmail,
        rawSyncRunId: 'unlinked-leg-run-1',
      }),
    });
    expect(byObj.has(foreignObjId)).toBe(false);
  });

  it('T016 (F038): live transfer records legacy seat manual review when legacy seat matches ONLY source contact prior stored entra_user_principal_name after email and UPN rename', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const txObjId = `obj-upn-tx-${randomUUID().slice(0, 6)}`;
    const initialEmail = `initial.mail.${randomUUID().slice(0, 6)}@shared.test`;
    const priorStoredUpn = `prior.only.upn.${randomUUID().slice(0, 6)}@shared.test`;
    const renamedEmail = `renamed.mail.${randomUUID().slice(0, 6)}@shared.test`;
    const renamedUpn = `renamed.upn.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Join user on Client A with distinct email and UPN
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, txObjId, initialEmail, {
              userPrincipalName: priorStoredUpn,
              displayName: 'UPN Rename Tech',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [txObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const sourceLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: txObjId })
      .first();
    const sourceContact = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: sourceLink.contact_name_id })
      .first();
    expect(sourceContact.email).toBe(initialEmail);
    expect(sourceContact.entra_user_principal_name).toBe(priorStoredUpn);

    // 2. Seed a legacy active seat on Client A matching ONLY priorStoredUpn
    const upnLegacySeat = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: priorStoredUpn,
    });

    // 3. Transfer A -> B with BOTH email and UPN renamed to brand-new values
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, txObjId, renamedEmail, {
              userPrincipalName: renamedUpn,
              displayName: 'UPN Rename Tech',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [txObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    // Legacy seat untouched (still active, contact_id IS NULL)
    const seatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: upnLegacySeat.assignmentId })
      .first();
    expect(seatAfter.state).toBe('active');
    expect(seatAfter.contact_id).toBeNull();
    expect(seatAfter.revoked_at).toBeNull();

    // Open transfer manual review MUST be recorded matching priorStoredUpn
    const incomplete = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: txObjId,
    });
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]).toMatchObject({
      transitionKind: 'transfer',
      sourceClientId: env.clientA,
      sourceClientName: 'Client Alpha',
      destinationClientId: env.clientB,
      destinationClientName: 'Client Beta',
      manualReviewRequired: true,
      payload: expect.objectContaining({
        assignmentId: upnLegacySeat.assignmentId,
        matchedEmail: priorStoredUpn,
        matchedSignal: 'user_email',
      }),
    });
  });

  it('T016 (F038): incomplete-reconciliation ledger respects limit<=0, surfaces automated effects at limit=1 without starvation, returns reviews at limit=1 when only reviews exist, and reserves review slots at limit>=2', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const reviewObjId = `obj-backlog-rev-${randomUUID().slice(0, 6)}`;
    const reviewEmail = `backlog.rev.${randomUUID().slice(0, 6)}@shared.test`;

    const legacySeat = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: reviewEmail,
    });

    // Record an open legacy review via join
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, reviewObjId, reviewEmail)],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [reviewObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // Backdate the review slightly and insert 3 strictly newer pending/failed effects
    const olderTs = new Date(Date.now() - 60_000);
    await db('entra_legacy_co_managed_seat_reviews')
      .where({ tenant: env.tenantId, assignment_id: legacySeat.assignmentId })
      .update({ created_at: olderTs, updated_at: olderTs });

    const newerTs = new Date(Date.now() + 60_000);
    for (let idx = 0; idx < 3; idx += 1) {
      await db('entra_transition_pending_effects').insert({
        effect_id: randomUUID(),
        tenant: env.tenantId,
        transition_id: null,
        transition_kind: 'transfer',
        link_id: null,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: `obj-eff-backlog-${idx}`,
        phase: 'block',
        effect_type: 'co_managed_seat_reconciliation',
        dedupe_key: `backlog-dedupe-${idx}-${randomUUID()}`,
        status: idx === 0 ? 'failed' : 'pending',
        attempt_count: 1,
        max_attempts: 5,
        source_client_id: env.clientA,
        destination_client_id: env.clientB,
        payload: JSON.stringify({ testBacklogIndex: idx }),
        created_at: newerTs,
        updated_at: newerTs,
      });
    }

    // limit: 0 and negative limits return []
    expect(
      await listIncompleteEntraTransitionReconciliationsWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        limit: 0,
      })
    ).toEqual([]);
    expect(
      await listIncompleteEntraTransitionReconciliationsWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        limit: -1,
      })
    ).toEqual([]);

    // limit: 1 with both effects and reviews surfaces the automated effect (not starved by reviews)
    const atLimit1 = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      limit: 1,
    });
    expect(atLimit1).toHaveLength(1);
    expect(atLimit1[0]).toMatchObject({
      manualReviewRequired: false,
      effectType: 'co_managed_seat_reconciliation',
    });

    // limit: 1 when only reviews match still surfaces the open review
    const atLimit1ReviewOnly = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: reviewObjId,
      limit: 1,
    });
    expect(atLimit1ReviewOnly).toHaveLength(1);
    expect(atLimit1ReviewOnly[0]).toMatchObject({
      effectType: ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
      manualReviewRequired: true,
      entraObjectId: reviewObjId,
      payload: expect.objectContaining({
        assignmentId: legacySeat.assignmentId,
      }),
    });

    // limit: 2 still guarantees review slot visibility despite newer effect backlog
    const atLimit2 = await listIncompleteEntraTransitionReconciliationsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      limit: 2,
    });
    expect(atLimit2).toHaveLength(2);
    expect(
      atLimit2.some(
        (item) =>
          item.effectType === ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE &&
          item.manualReviewRequired === true &&
          item.entraObjectId === reviewObjId
      )
    ).toBe(true);
    expect(atLimit2.some((item) => item.manualReviewRequired === false)).toBe(true);
  });

  it('T016 (F038 — S12 audit fix #1): dry-run departures on client A skip foreign-owned identities linked to sibling client B even when a matching legacy seat exists on client A', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const foreignObjId = `obj-foreign-b-${randomUUID().slice(0, 6)}`;
    const foreignEmail = `foreign.b.${randomUUID().slice(0, 6)}@shared.test`;
    const unlinkedObjId = `obj-unlinked-a-${randomUUID().slice(0, 6)}`;
    const unlinkedEmail = `unlinked.a.${randomUUID().slice(0, 6)}@shared.test`;

    // Seed canonical contact + link owned by sibling Client B
    const foreignContactBId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: foreignContactBId,
      client_id: env.clientB,
      full_name: 'Foreign Owned Tech',
      email: foreignEmail,
      entra_user_principal_name: foreignEmail,
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: randomUUID(),
      contact_name_id: foreignContactBId,
      client_id: env.clientB,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: foreignObjId,
      is_active: true,
      link_status: 'active',
      metadata: JSON.stringify({}),
    });

    // Seed legacy contact_id IS NULL seats on Client A matching BOTH emails
    await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: foreignEmail,
    });
    const unlinkedSeatA = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: unlinkedEmail,
    });

    // 1. Planned departureTransitions dry-run on Client A
    const plannedDry = await executeEntraSync({
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      users: [],
      departureTransitions: [
        {
          kind: 'departure',
          identity: { entraTenantId: env.entraTenantId, entraObjectId: foreignObjId },
          departureReason: 'disabled',
          targetClientId: env.clientA,
          targetMappingId: env.mappingA,
          targetMappingRevision: 1,
          priorOwner: null,
          user: {
            entraTenantId: env.entraTenantId,
            entraObjectId: foreignObjId,
            userPrincipalName: foreignEmail,
            email: foreignEmail,
            displayName: 'Foreign Owned Tech',
            givenName: 'Foreign',
            surname: 'Tech',
            accountEnabled: false,
            jobTitle: null,
            mobilePhone: null,
            businessPhones: [],
            raw: {},
          },
        },
        {
          kind: 'departure',
          identity: { entraTenantId: env.entraTenantId, entraObjectId: unlinkedObjId },
          departureReason: 'disabled',
          targetClientId: env.clientA,
          targetMappingId: env.mappingA,
          targetMappingRevision: 1,
          priorOwner: null,
          user: {
            entraTenantId: env.entraTenantId,
            entraObjectId: unlinkedObjId,
            userPrincipalName: unlinkedEmail,
            email: unlinkedEmail,
            displayName: 'Truly Unlinked Tech',
            givenName: 'Unlinked',
            surname: 'Tech',
            accountEnabled: false,
            jobTitle: null,
            mobilePhone: null,
            businessPhones: [],
            raw: {},
          },
        },
      ],
    });

    expect(plannedDry.legacyCoManagedSeatReviews?.count).toBe(1);
    expect(plannedDry.legacyCoManagedSeatReviews?.items).toEqual([
      expect.objectContaining({
        assignmentId: unlinkedSeatA.assignmentId,
        clientId: env.clientA,
        entraObjectId: unlinkedObjId,
        matchedEmail: unlinkedEmail,
      }),
    ]);

    // 2. Legacy disabledIdentities + deletedIdentities dry-run on Client A for foreign-owned identity
    const legacyDry = await executeEntraSync({
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      users: [],
      disabledIdentities: [
        {
          entraTenantId: env.entraTenantId,
          entraObjectId: foreignObjId,
          displayName: 'Foreign Owned Tech',
          email: foreignEmail,
          userPrincipalName: foreignEmail,
        },
      ],
      deletedIdentities: [
        {
          entraTenantId: env.entraTenantId,
          entraObjectId: foreignObjId,
          displayName: 'Foreign Owned Tech',
          email: foreignEmail,
          userPrincipalName: foreignEmail,
        },
      ],
    });

    expect(legacyDry.legacyCoManagedSeatReviews).toEqual({ count: 0, items: [] });

    // Dry run must persist zero review rows
    const storedReviews = await listLegacyCoManagedSeatReviewsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(storedReviews).toEqual([]);
  });

  it('T016 (F038 — S12 audit fix #2): live unlinked departure rejects incomplete or stale snapshots with STALE_SNAPSHOT and persists zero review rows', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const unlinkedObjId = `obj-stale-unlinked-${randomUUID().slice(0, 6)}`;
    const unlinkedEmail = `stale.unlinked.${randomUUID().slice(0, 6)}@shared.test`;

    await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementAId,
      userEmail: unlinkedEmail,
    });

    const transition = {
      kind: 'departure' as const,
      identity: { entraTenantId: env.entraTenantId, entraObjectId: unlinkedObjId },
      departureReason: 'disabled' as const,
      targetClientId: env.clientA,
      targetMappingId: env.mappingA,
      targetMappingRevision: 1,
      priorOwner: null,
      user: {
        entraTenantId: env.entraTenantId,
        entraObjectId: unlinkedObjId,
        userPrincipalName: unlinkedEmail,
        email: unlinkedEmail,
        displayName: 'Unlinked Stale Tech',
        givenName: 'Unlinked',
        surname: 'Stale',
        accountEnabled: false,
        jobTitle: null,
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
    };

    // 1. Incomplete snapshot MUST throw STALE_SNAPSHOT and persist zero rows
    await expect(
      applyEntraContactDepartureWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        clientId: env.clientA,
        transition,
        snapshotId: 'snap-incomplete',
        snapshotRevision: 'rev-incomplete',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: false,
      })
    ).rejects.toMatchObject({
      name: EntraContactLinkGuardError.name,
      code: 'STALE_SNAPSHOT',
    });

    // 2. Stale snapshot (age > maxSnapshotAgeMs) MUST throw STALE_SNAPSHOT and persist zero rows
    const oldCollectedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await expect(
      applyEntraContactDepartureWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        clientId: env.clientA,
        transition,
        snapshotId: 'snap-expired',
        snapshotRevision: 'rev-expired',
        snapshotCollectedAt: oldCollectedAt,
        snapshotComplete: true,
        maxSnapshotAgeMs: 60_000,
        nowMs: Date.now(),
      })
    ).rejects.toMatchObject({
      name: EntraContactLinkGuardError.name,
      code: 'STALE_SNAPSHOT',
    });

    const storedReviews = await listLegacyCoManagedSeatReviewsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: unlinkedObjId,
    });
    expect(storedReviews).toEqual([]);
  });

  it('T016 (F038 — S12 audit fix #4): both incoming and outgoing dry-run transfer previews catch destination-only stored UPN legacy seats with zero writes', async () => {
    const env = await seedSharedDirectoryWithSeats();
    const txObjId = `obj-dest-upn-prev-${randomUUID().slice(0, 6)}`;
    const sourceEmail = `source.only.${randomUUID().slice(0, 6)}@shared.test`;
    const currentEntraEmail = `current.entra.${randomUUID().slice(0, 6)}@shared.test`;
    const destStoredUpn = `dest.legacy.upn.${randomUUID().slice(0, 6)}@shared.test`;

    // Source contact on Client A (linked to txObjId) with unrelated email/UPN
    const sourceContactAId = randomUUID();
    const sourceLinkId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: sourceContactAId,
      client_id: env.clientA,
      full_name: 'Source Alpha Tech',
      email: sourceEmail,
      entra_user_principal_name: sourceEmail,
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: sourceLinkId,
      contact_name_id: sourceContactAId,
      client_id: env.clientA,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: txObjId,
      is_active: true,
      link_status: 'active',
      metadata: JSON.stringify({}),
    });

    // Existing destination contact on Client B matched by currentEntraEmail, whose stored
    // entra_user_principal_name is destStoredUpn (distinct from Entra user & source contact)
    const destContactBId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: destContactBId,
      client_id: env.clientB,
      full_name: 'Destination Beta Tech',
      email: currentEntraEmail,
      entra_user_principal_name: destStoredUpn,
      is_inactive: false,
    });

    // Legacy contact_id IS NULL seat on Client B matching ONLY destStoredUpn
    const destUpnSeat = await seedLegacyActiveSeat({
      tenantId: env.tenantId,
      arrangementId: env.arrangementBId,
      userEmail: destStoredUpn,
    });

    const transferUser = {
      entraTenantId: env.entraTenantId,
      entraObjectId: txObjId,
      userPrincipalName: currentEntraEmail,
      email: currentEntraEmail,
      displayName: 'Transferred Tech',
      givenName: 'Transferred',
      surname: 'Tech',
      accountEnabled: true,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
    };

    // Direct destination preview helper exposes destinationContactNameId
    const directDestPreview = await previewEntraContactTransferDestinationWithDb(db, {
      tenantId: env.tenantId,
      toClientId: env.clientB,
      user: transferUser,
      actualLinkId: sourceLinkId,
    });
    expect(directDestPreview).toMatchObject({
      bucket: 'link',
      destinationContactNameId: destContactBId,
    });

    const transferTransition = {
      kind: 'transfer' as const,
      identity: { entraTenantId: env.entraTenantId, entraObjectId: txObjId },
      fromClientId: env.clientA,
      fromContactNameId: sourceContactAId,
      fromLinkId: sourceLinkId,
      fromMappingId: env.mappingA,
      fromMappingRevision: 1,
      deactivateSourceContact: true,
      toClientId: env.clientB,
      toMappingId: env.mappingB,
      toMappingRevision: 1,
      targetClientId: env.clientB,
      targetMappingId: env.mappingB,
      owner: {
        clientId: env.clientB,
        mappingId: env.mappingB,
        matchedCriteria: {
          legacyUnrestricted: false,
          groupIds: ['grp-b'],
          mailDomains: [],
          upnSuffixes: [],
          departments: [],
          companyNames: [],
        },
      },
      priorOwner: {
        linkId: sourceLinkId,
        contactNameId: sourceContactAId,
        clientId: env.clientA,
        entraTenantId: env.entraTenantId,
        entraObjectId: txObjId,
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: transferUser,
    };

    // 1. Incoming transfer dry-run preview (evaluated for destination Client B)
    const incomingDry = await executeEntraSync({
      tenantId: env.tenantId,
      clientId: env.clientB,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      users: [],
      transfersIn: [transferTransition],
    });
    expect(incomingDry.legacyCoManagedSeatReviews?.count).toBe(1);
    expect(incomingDry.legacyCoManagedSeatReviews?.items).toEqual([
      expect.objectContaining({
        triggerKind: 'transfer',
        assignmentId: destUpnSeat.assignmentId,
        clientId: env.clientB,
        entraObjectId: txObjId,
        matchedEmail: destStoredUpn,
        matchedSignal: 'user_email',
      }),
    ]);

    // 2. Outgoing transfer dry-run preview (evaluated for source Client A)
    const outgoingDry = await executeEntraSync({
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      users: [],
      transfersOut: [transferTransition],
    });
    expect(outgoingDry.legacyCoManagedSeatReviews?.count).toBe(1);
    expect(outgoingDry.legacyCoManagedSeatReviews?.items).toEqual([
      expect.objectContaining({
        triggerKind: 'transfer',
        assignmentId: destUpnSeat.assignmentId,
        clientId: env.clientB,
        entraObjectId: txObjId,
        matchedEmail: destStoredUpn,
        matchedSignal: 'user_email',
      }),
    ]);

    // Dry runs must persist zero review rows
    const storedReviews = await listLegacyCoManagedSeatReviewsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      entraObjectId: txObjId,
    });
    expect(storedReviews).toEqual([]);
  });
});
