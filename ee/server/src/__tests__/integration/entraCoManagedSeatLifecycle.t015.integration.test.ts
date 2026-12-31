/**
 * PostgreSQL integration tests for Slice S11 ("Co-managed invitations and seats
 * end when the contact's authority ends"):
 *   Covers plan pl-f9418610 features F036, F037, F039 and test T015 on an
 *   isolated throwaway PostgreSQL database with full CE + EE migrations.
 *   Never touches or resets the shared dev database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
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
  CoManagedSeatInvitationError,
  acceptCoManagedSeatInvitation,
  createCoManagedSeatArrangement,
  inviteCoManagedSeatTechnician,
  revokeCoManagedSeatAssignment,
  revokeCoManagedSeatInvitation,
  setCoManagedSeatBoardScope,
} from '@alga-psa/co-managed';
import {
  CO_MANAGED_SEAT_RESOLVER_ID,
  coManagedSeatAuthority,
  coManagedSeatResolver,
  isCoManagedSeatSubject,
} from '@alga-psa/co-managed/seatAuthority';
import {
  BuiltinAuthorizationKernelProvider,
  RESOLVER_CLOSED_BASELINE_DENIED_CODE,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  registerBuiltinRuleResolver,
  type AuthorizationDecision,
  type AuthorizationRecord,
} from '@alga-psa/authorization/kernel';
import {
  resolveAuthorizationSubject,
  retainBuiltinResolverSubject,
} from '@alga-psa/authorization/subject';
import {
  ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
  entraCoManagedSeatTransitionEffectHandler,
  findLiveCoManagedSeatAssignmentsForSourceContact,
  reconcileCoManagedSeatsForSourceContactWithDb,
} from '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect';
import {
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  buildExpectedSiblingMappings,
} from '@ee/lib/integrations/entra/sync/transitionCommitGuards';
import {
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  drainPendingEntraTransitionEffectsWithDb,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import {
  executeEntraContactTransferWithDb,
  previewEntraContactTransferDestinationWithDb,
} from '@ee/lib/integrations/entra/sync/contactTransferCommand';
import { applyEntraContactReturnWithDb } from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import { recordEntraContactLinkTransition } from '@ee/lib/integrations/entra/sync/contactTransitionHistory';
import {
  markDisabledEntraUsersInactive,
  markExcludedEntraUsersInactive,
} from '@ee/lib/integrations/entra/sync/disableHandler';
import { runManagedDirectorySyncWithDb } from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { runEntraPreflight } from '@ee/lib/integrations/entra/sync/preflightService';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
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

describe('Entra co-managed invitation and seat lifecycle reconciliation (S11 — F036, F037, F039 / T015)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  // RBAC and relationship rules allow everything so every denial is proven to come
  // from the live co-managed seat resolver (matching coManagedSeatAuthority.db.test.ts).
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ relationshipRules: [] }),
    rbacEvaluator: async () => true,
  });

  const closedBySeatResolver = (decision: AuthorizationDecision): boolean =>
    decision.reasons.some(
      (reason) =>
        reason.code === RESOLVER_CLOSED_BASELINE_DENIED_CODE &&
        reason.sourceId === CO_MANAGED_SEAT_RESOLVER_ID
    );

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
    dbName = `alga_entra_s11_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
    const entraTenantId = options?.entraTenantId ?? `entra-s11-${randomUUID().slice(0, 8)}`;
    const clientA = randomUUID();
    const clientB = randomUUID();
    const mappingA = randomUUID();
    const mappingB = randomUUID();
    const connectionId = randomUUID();
    const boardA = randomUUID();
    const boardB = randomUUID();

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S11 MSP ${tenantId.slice(0, 6)}`,
      email: `${tenantId}@s11.test`,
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

    // Hosted co-managed pool entitlement for this sponsor tenant.
    const poolCapacity = options?.poolCapacity ?? 10;
    await db('co_managed_entitlements').insert({
      tenant: tenantId,
      source: 'hosted',
      source_reference: `sub_${randomUUID()}`,
      capacity: poolCapacity,
      verified_at: new Date(Date.now() - 400 * DAY_MS),
      valid_until: new Date(Date.now() + 365 * DAY_MS),
    });

    const arrangementA = await createCoManagedSeatArrangement(db, {
      sponsorTenant: tenantId,
      clientId: clientA,
      operationId: randomUUID(),
      seats: options?.clientASeats ?? 1,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: tenantId,
      arrangementId: arrangementA.arrangement_id,
      boards: [{ boardId: boardA, canCreate: true }],
    });

    let arrangementBId: string | null = null;
    if ((options?.clientBSeats ?? 0) > 0) {
      const arrangementB = await createCoManagedSeatArrangement(db, {
        sponsorTenant: tenantId,
        clientId: clientB,
        operationId: randomUUID(),
        seats: options!.clientBSeats!,
      });
      arrangementBId = arrangementB.arrangement_id;
      await setCoManagedSeatBoardScope(db, {
        sponsorTenant: tenantId,
        arrangementId: arrangementBId,
        boards: [{ boardId: boardB, canCreate: true }],
      });
    }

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
      display_name: 'Shared Corp S11',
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
      arrangementBId,
    };
  }

  async function seedReplacementContact(tenantId: string, clientId: string, email: string, fullName: string) {
    const contactId = randomUUID();
    await db('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      client_id: clientId,
      full_name: fullName,
      email,
      is_inactive: false,
    });
    return contactId;
  }

  async function seedActiveSession(tenantId: string, userId: string): Promise<string> {
    const sessionId = randomUUID();
    await db('sessions').insert({
      tenant: tenantId,
      session_id: sessionId,
      user_id: userId,
      ip_address: '127.0.0.1',
      user_agent: 'vitest-t015',
      device_fingerprint: `fp-${sessionId.slice(0, 8)}`,
      device_name: 'Test Device',
      device_type: 'desktop',
      last_activity_at: new Date(),
      expires_at: new Date(Date.now() + DAY_MS),
      login_method: 'credentials',
    });
    return sessionId;
  }

  async function snapshotTenantState(tenantId: string) {
    const [contacts, links, effects, assignments, invitations, users, sessions] = await Promise.all([
      db('contacts').where({ tenant: tenantId }).orderBy('contact_name_id'),
      db('entra_contact_links').where({ tenant: tenantId }).orderBy('link_id'),
      db('entra_transition_pending_effects').where({ tenant: tenantId }).orderBy('effect_id'),
      db('co_managed_seat_assignments').where({ tenant: tenantId }).orderBy('assignment_id'),
      db('user_invitations').where({ tenant: tenantId }).orderBy('invitation_id'),
      db('users').where({ tenant: tenantId }).orderBy('user_id'),
      db('sessions').where({ tenant: tenantId }).orderBy('session_id'),
    ]);
    return { contacts, links, effects, assignments, invitations, users, sessions };
  }

  it('registers the S11 co-managed seat reconciliation effect handler by default', () => {
    expect(
      defaultEntraTransitionEffectRegistry.has(ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE)
    ).toBe(true);
  });

  it('T015 (F036): previews then withdraws pending co-managed invitations on departure, transfer away (including deactivateSourceContact: false), and policy-driven exclusion deactivation, freeing tight seat capacity once and rejecting subsequent acceptance', async () => {
    // ------------------------------------------------------------------------
    // Part A: Departure (disabled) with tight poolCapacity=1, seats=1
    // ------------------------------------------------------------------------
    const envDep = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
    });
    const depObjId = `obj-inv-dep-${randomUUID().slice(0, 6)}`;
    const depEmail = `inv.dep.${randomUUID().slice(0, 6)}@shared.test`;

    // Initial sync joins contact into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envDep.managedTenantId,
          envDep.entraTenantId,
          [buildSnapshotUser(envDep.entraTenantId, depObjId, depEmail, { displayName: 'Invited Depart' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [depObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const depLink = await db('entra_contact_links')
      .where({ tenant: envDep.tenantId, entra_object_id: depObjId })
      .first();
    const depContactId = String(depLink.contact_name_id);

    const depInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envDep.tenantId,
      arrangementId: envDep.arrangementAId,
      contactId: depContactId,
    });
    expect(depInvite.state).toBe('invited');

    // Tight capacity=1: inviting a replacement contact MUST fail with SEAT_LIMIT before revocation.
    const depReplacementContactId = await seedReplacementContact(
      envDep.tenantId,
      envDep.clientA,
      `rep.dep.${randomUUID().slice(0, 6)}@shared.test`,
      'Replacement Dep'
    );
    await expect(
      inviteCoManagedSeatTechnician(db, {
        sponsorTenant: envDep.tenantId,
        arrangementId: envDep.arrangementAId,
        contactId: depReplacementContactId,
      })
    ).rejects.toMatchObject({ code: 'SEAT_LIMIT' });

    // Dry-run preview of departure: reports withdraw_invitation with STRICTLY ZERO DB writes
    const depSnapshot = buildSnapshot(
      envDep.managedTenantId,
      envDep.entraTenantId,
      [
        buildSnapshotUser(envDep.entraTenantId, depObjId, depEmail, {
          displayName: 'Invited Depart',
          accountEnabled: false,
        }),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    const beforeDryRun = await snapshotTenantState(envDep.tenantId);
    const dryRunDep = await runManagedDirectorySyncWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => depSnapshot,
    });
    const afterDryRun = await snapshotTenantState(envDep.tenantId);
    expect(afterDryRun).toEqual(beforeDryRun);

    const depClientDry = dryRunDep.result?.clientResultsById[envDep.clientA];
    expect(depClientDry?.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 0,
      total: 1,
    });
    expect(depClientDry?.coManagedSeatConsequences?.items[0]).toMatchObject({
      action: 'withdraw_invitation',
      assignmentId: depInvite.assignment_id,
      arrangementId: envDep.arrangementAId,
      contactNameId: depContactId,
      transitionKind: 'departure',
      reason: 'disabled_upstream',
      entraObjectId: depObjId,
    });
    expect(
      depClientDry?.preview?.find((p) => p.entraObjectId === depObjId)?.coManagedSeatConsequences
    ).toEqual(['withdraw_invitation']);

    // Also verify runEntraPreflight surfaces the same consequence without touching domain tables
    const preflightDep = await runEntraPreflight({
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
      clientId: envDep.clientA,
      snapshotOverride: depSnapshot,
    });
    expect(preflightDep.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 0,
      total: 1,
    });
    const afterPreflight = await snapshotTenantState(envDep.tenantId);
    expect(afterPreflight).toEqual(beforeDryRun);

    // Apply real departure sync (commits departure + drains block effect)
    const depApplied = await runManagedDirectorySyncWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
      collectSnapshot: async () => depSnapshot,
    });
    expect(depApplied.postDrainResult?.completed).toBe(1);

    const depAssignmentAfter = await db('co_managed_seat_assignments')
      .where({ tenant: envDep.tenantId, assignment_id: depInvite.assignment_id })
      .first();
    expect(depAssignmentAfter.state).toBe('revoked');
    expect(depAssignmentAfter.revoked_at).not.toBeNull();

    // Subsequent acceptance MUST fail with INVITATION_REVOKED and create NO user
    const usersBeforeAccept = await db('users').where({ tenant: envDep.tenantId }).select('user_id');
    await expect(
      acceptCoManagedSeatInvitation(db, {
        token: depInvite.token,
        password: 'StrongPassword!123',
      })
    ).rejects.toMatchObject({ code: 'INVITATION_REVOKED' });
    const usersAfterAccept = await db('users').where({ tenant: envDep.tenantId }).select('user_id');
    expect(usersAfterAccept).toEqual(usersBeforeAccept);

    // Tight capacity=1: replacement invite NOW succeeds, and a 2nd invite throws SEAT_LIMIT
    const repInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envDep.tenantId,
      arrangementId: envDep.arrangementAId,
      contactId: depReplacementContactId,
    });
    expect(repInvite.created).toBe(true);
    const secondReplacementContactId = await seedReplacementContact(
      envDep.tenantId,
      envDep.clientA,
      `rep2.dep.${randomUUID().slice(0, 6)}@shared.test`,
      'Replacement Two'
    );
    await expect(
      inviteCoManagedSeatTechnician(db, {
        sponsorTenant: envDep.tenantId,
        arrangementId: envDep.arrangementAId,
        contactId: secondReplacementContactId,
      })
    ).rejects.toMatchObject({ code: 'SEAT_LIMIT' });

    // ------------------------------------------------------------------------
    // Part B: Transfer away with EXPLICIT deactivateSourceContact: false
    // ------------------------------------------------------------------------
    const envTx = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
      clientADeactivateExcluded: false, // explicit false retains source contact locally!
    });
    const txObjId = `obj-inv-tx-${randomUUID().slice(0, 6)}`;
    const txEmail = `inv.tx.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: envTx.tenantId,
      managedTenantId: envTx.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envTx.managedTenantId,
          envTx.entraTenantId,
          [buildSnapshotUser(envTx.entraTenantId, txObjId, txEmail, { displayName: 'Invited Transfer' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [txObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const txLinkBefore = await db('entra_contact_links')
      .where({ tenant: envTx.tenantId, entra_object_id: txObjId })
      .first();
    const txContactAId = String(txLinkBefore.contact_name_id);

    const txInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envTx.tenantId,
      arrangementId: envTx.arrangementAId,
      contactId: txContactAId,
    });

    const txSnapshot = buildSnapshot(
      envTx.managedTenantId,
      envTx.entraTenantId,
      [buildSnapshotUser(envTx.entraTenantId, txObjId, txEmail, { displayName: 'Invited Transfer' })],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [txObjId], pages: 1 },
        },
      }
    );

    // Dry run MUST STILL report withdraw_invitation even though deactivateSourceContact === false!
    const beforeTxDry = await snapshotTenantState(envTx.tenantId);
    const txDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: envTx.tenantId,
      managedTenantId: envTx.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => txSnapshot,
    });
    expect(await snapshotTenantState(envTx.tenantId)).toEqual(beforeTxDry);

    const txClientADry = txDry.result?.clientResultsById[envTx.clientA];
    expect(txClientADry?.counters.inactivated).toBe(0);
    expect(txClientADry?.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 0,
      total: 1,
    });
    expect(
      txClientADry?.preview?.find((p) => p.entraObjectId === txObjId)
    ).toMatchObject({
      bucket: 'no_change',
      reason: 'transferred_out',
      coManagedSeatConsequences: ['withdraw_invitation'],
    });
    // Incoming side (Client B) reports the source Client A invitation withdrawal
    // that a Client B-scoped transfer will execute, while never creating/assigning a Client B seat
    expect(txDry.result?.clientResultsById[envTx.clientB]?.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 0,
      total: 1,
      items: [
        expect.objectContaining({
          action: 'withdraw_invitation',
          assignmentId: txInvite.assignment_id,
          arrangementId: envTx.arrangementAId,
          clientId: envTx.clientA,
          contactNameId: txContactAId,
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: txObjId,
        }),
      ],
    });

    // Apply real transfer
    const txApplied = await runManagedDirectorySyncWithDb(db, {
      tenantId: envTx.tenantId,
      managedTenantId: envTx.managedTenantId,
      collectSnapshot: async () => txSnapshot,
    });
    expect(txApplied.postDrainResult?.completed).toBe(1);
    expect(txApplied.postDrainResult?.linksPromoted).toBe(1);

    // Source contact remained active locally (explicit false), yet invitation IS withdrawn & link promoted to B!
    const sourceContactAfterTx = await db('contacts')
      .where({ tenant: envTx.tenantId, contact_name_id: txContactAId })
      .first();
    expect(sourceContactAfterTx.is_inactive).toBe(false);

    const txAssignmentAfter = await db('co_managed_seat_assignments')
      .where({ tenant: envTx.tenantId, assignment_id: txInvite.assignment_id })
      .first();
    expect(txAssignmentAfter.state).toBe('revoked');

    const txLinkAfter = await db('entra_contact_links')
      .where({ tenant: envTx.tenantId, entra_object_id: txObjId })
      .first();
    expect(txLinkAfter.client_id).toBe(envTx.clientB);
    expect(txLinkAfter.is_active).toBe(true);
    expect(txLinkAfter.link_status).toBe('active');

    await expect(
      acceptCoManagedSeatInvitation(db, {
        token: txInvite.token,
        password: 'StrongPassword!123',
      })
    ).rejects.toMatchObject({ code: 'INVITATION_REVOKED' });

    // ------------------------------------------------------------------------
    // Part C: Policy-driven exclusion deactivation (deactivateExcludedContacts: true)
    // ------------------------------------------------------------------------
    const envExcl = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
      clientADeactivateExcluded: true,
    });
    const keepObjId = `obj-keep-${randomUUID().slice(0, 6)}`;
    const exclObjId = `obj-inv-excl-${randomUUID().slice(0, 6)}`;
    const keepEmail = `keep.${randomUUID().slice(0, 6)}@shared.test`;
    const exclEmail = `inv.excl.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envExcl.managedTenantId,
          envExcl.entraTenantId,
          [
            buildSnapshotUser(envExcl.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(envExcl.entraTenantId, exclObjId, exclEmail),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [keepObjId, exclObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const exclLink = await db('entra_contact_links')
      .where({ tenant: envExcl.tenantId, entra_object_id: exclObjId })
      .first();
    const exclContactId = String(exclLink.contact_name_id);

    const exclInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envExcl.tenantId,
      arrangementId: envExcl.arrangementAId,
      contactId: exclContactId,
    });

    // Exclude exclObjId from grp-a while keepObjId remains eligible (avoids everyUserExcluded brake)
    const exclSnapshot = buildSnapshot(
      envExcl.managedTenantId,
      envExcl.entraTenantId,
      [
        buildSnapshotUser(envExcl.entraTenantId, keepObjId, keepEmail),
        buildSnapshotUser(envExcl.entraTenantId, exclObjId, exclEmail),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [keepObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    const exclDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => exclSnapshot,
    });
    expect(
      exclDry.result?.clientResultsById[envExcl.clientA]?.coManagedSeatConsequences
    ).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 0,
      total: 1,
      items: [
        expect.objectContaining({
          action: 'withdraw_invitation',
          transitionKind: 'exclusion',
          reason: 'excluded_by_filter',
          entraObjectId: exclObjId,
        }),
      ],
    });

    const exclApplied = await runManagedDirectorySyncWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
      collectSnapshot: async () => exclSnapshot,
    });
    expect(exclApplied.postDrainResult?.completed).toBe(1);

    const exclAssignmentAfter = await db('co_managed_seat_assignments')
      .where({ tenant: envExcl.tenantId, assignment_id: exclInvite.assignment_id })
      .first();
    expect(exclAssignmentAfter.state).toBe('revoked');

    await expect(
      acceptCoManagedSeatInvitation(db, {
        token: exclInvite.token,
        password: 'StrongPassword!123',
      })
    ).rejects.toMatchObject({ code: 'INVITATION_REVOKED' });
  }, HOOK_TIMEOUT);

  it('T015 (F037): enforces block-phase pending_reconciliation barrier on transfer, revokes active seat, clears roles/sessions/seat_reader, frees capacity, promotes link, and denies the very next authorized read (while retained exclusion leaves active seat intact)', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
      clientBSeats: 0,
      clientADeactivateExcluded: false, // First verify retained exclusion does NOT revoke!
    });

    const keepObjId = `obj-active-keep-${randomUUID().slice(0, 6)}`;
    const techObjId = `obj-active-tech-${randomUUID().slice(0, 6)}`;
    const keepEmail = `active.keep.${randomUUID().slice(0, 6)}@shared.test`;
    const techEmail = `active.tech.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Sync users into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, techObjId, techEmail, { displayName: 'Active Seat Tech' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [keepObjId, techObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const techLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: techObjId })
      .first();
    const techContactId = String(techLink.contact_name_id);

    // 2. Invite & accept seat technician + seed live session
    const invite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: techContactId,
    });
    const accepted = await acceptCoManagedSeatInvitation(db, {
      token: invite.token,
      password: 'StrongPassword!123',
    });
    const techUserId = accepted.user_id;
    const sessionId = await seedActiveSession(env.tenantId, techUserId);

    // Verify authorization ALLOWS scoped ticket read BEFORE transition
    const beforeAuth = await authorizeFreshRequest(env.tenantId, techUserId);
    expect(isCoManagedSeatSubject(beforeAuth.subject)).toBe(true);
    expect(coManagedSeatAuthority(beforeAuth.subject)?.scope).toMatchObject({
      arrangementId: env.arrangementAId,
      clientId: env.clientA,
      boardIds: [env.boardA],
    });
    const allowedBefore = await beforeAuth.decide('ticket', 'read', {
      id: randomUUID(),
      clientId: env.clientA,
      boardId: env.boardA,
    });
    expect(allowedBefore.allowed).toBe(true);

    // 3. Retained exclusion (deactivateExcludedContacts: false): dry run reports ZERO consequences,
    //    real run leaves the active seat and authorization completely intact!
    const retainedExclSnap = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
        buildSnapshotUser(env.entraTenantId, techObjId, techEmail, { displayName: 'Active Seat Tech' }),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [keepObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    const retainedDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => retainedExclSnap,
    });
    expect(
      retainedDry.result?.clientResultsById[env.clientA]?.coManagedSeatConsequences
    ).toEqual({
      withdrawInvitationCount: 0,
      revokeSeatCount: 0,
      total: 0,
      items: [],
    });

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () => retainedExclSnap,
    });
    const seatAfterRetainedExcl = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: accepted.assignment_id })
      .first();
    expect(seatAfterRetainedExcl.state).toBe('active');
    const authAfterRetained = await authorizeFreshRequest(env.tenantId, techUserId);
    expect(
      (
        await authAfterRetained.decide('ticket', 'read', {
          id: randomUUID(),
          clientId: env.clientA,
          boardId: env.boardA,
        })
      ).allowed
    ).toBe(true);

    // 4. Dry-run preview of transfer A -> B reports revoke_seat with zero writes
    const transferSnap = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
        buildSnapshotUser(env.entraTenantId, techObjId, techEmail, { displayName: 'Active Seat Tech' }),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [keepObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [techObjId], pages: 1 },
        },
      }
    );

    const beforeTransferDry = await snapshotTenantState(env.tenantId);
    const transferDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => transferSnap,
    });
    expect(await snapshotTenantState(env.tenantId)).toEqual(beforeTransferDry);
    expect(
      transferDry.result?.clientResultsById[env.clientA]?.coManagedSeatConsequences
    ).toMatchObject({
      withdrawInvitationCount: 0,
      revokeSeatCount: 1,
      total: 1,
      items: [
        expect.objectContaining({
          action: 'revoke_seat',
          assignmentId: accepted.assignment_id,
          arrangementId: env.arrangementAId,
          contactNameId: techContactId,
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: techObjId,
        }),
      ],
    });

    // 5. Commit transfer WITHOUT draining yet -> verify block-phase barrier holds destination link in pending_reconciliation
    const transferResult = await executeEntraContactTransferWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      fromClientId: env.clientA,
      fromContactNameId: techContactId,
      fromLinkId: String(techLink.link_id),
      fromMappingId: env.mappingA,
      expectedFromMappingRevision: 1,
      toClientId: env.clientB,
      toMappingId: env.mappingB,
      expectedToMappingRevision: 1,
      expectedSiblingMappings: buildExpectedSiblingMappings([
        { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
        { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
      ]),
      user: {
        entraTenantId: env.entraTenantId,
        entraObjectId: techObjId,
        userPrincipalName: techEmail,
        email: techEmail,
        displayName: 'Active Seat Tech',
        givenName: 'Active',
        surname: 'Tech',
        accountEnabled: true,
        jobTitle: 'IT Technician',
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
      snapshotId: transferSnap.snapshotId,
      snapshotRevision: transferSnap.revision,
      snapshotCollectedAt: transferSnap.collectedAt,
      snapshotComplete: true,
    });

    expect(transferResult.action).toBe('transferred');
    if (transferResult.action !== 'transferred') throw new Error('expected transferred');
    expect(transferResult.linkStatus).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
    expect(transferResult.pendingEffectIds).toHaveLength(1);

    const pendingLinkRow = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: techObjId })
      .first();
    expect(pendingLinkRow.client_id).toBe(env.clientB);
    expect(pendingLinkRow.is_active).toBe(false);
    expect(pendingLinkRow.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);

    const pendingEffectRow = await db('entra_transition_pending_effects')
      .where({ tenant: env.tenantId, effect_id: transferResult.pendingEffectIds[0] })
      .first();
    expect(pendingEffectRow).toMatchObject({
      effect_type: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
      phase: 'block',
      status: 'pending',
      source_client_id: env.clientA,
      source_contact_name_id: techContactId,
    });

    // 6. Drain pending effects -> revokes seat, clears user/roles/sessions, frees capacity, promotes link!
    const drained = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drained).toMatchObject({
      processed: 1,
      completed: 1,
      failed: 0,
      linksPromoted: 1,
    });

    const assignmentAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: accepted.assignment_id })
      .first();
    expect(assignmentAfter.state).toBe('revoked');
    expect(assignmentAfter.ended_reason).toBe('revoked');
    expect(assignmentAfter.revoked_at).not.toBeNull();

    const userAfter = await db('users')
      .where({ tenant: env.tenantId, user_id: techUserId })
      .first();
    expect(userAfter.is_inactive).toBe(true);
    expect(userAfter.seat_reader).toBe(false);

    const rolesAfter = await db('user_roles')
      .where({ tenant: env.tenantId, user_id: techUserId })
      .select('role_id');
    expect(rolesAfter).toEqual([]);

    const sessionAfter = await db('sessions')
      .where({ tenant: env.tenantId, session_id: sessionId })
      .first();
    expect(sessionAfter.revoked_at).not.toBeNull();

    const promotedLinkRow = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: techObjId })
      .first();
    expect(promotedLinkRow.client_id).toBe(env.clientB);
    expect(promotedLinkRow.is_active).toBe(true);
    expect(promotedLinkRow.link_status).toBe('active');

    // 7. Very next authorized read (fresh subject resolution, zero cached state) MUST BE DENIED!
    const nextAuth = await authorizeFreshRequest(env.tenantId, techUserId);
    expect(isCoManagedSeatSubject(nextAuth.subject)).toBe(true);
    expect(coManagedSeatAuthority(nextAuth.subject)).toEqual({ scope: null });
    const deniedAfter = await nextAuth.decide('ticket', 'read', {
      id: randomUUID(),
      clientId: env.clientA,
      boardId: env.boardA,
    });
    expect(deniedAfter.allowed).toBe(false);
    expect(closedBySeatResolver(deniedAfter)).toBe(true);

    // 8. Tight capacity=1: replacement invite now succeeds, then replay MUST NOT free capacity twice
    //    or touch the newly invited replacement technician!
    const replacementContactId = await seedReplacementContact(
      env.tenantId,
      env.clientA,
      `rep.active.${randomUUID().slice(0, 6)}@shared.test`,
      'Replacement Active'
    );
    const replacementInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: replacementContactId,
    });
    expect(replacementInvite.created).toBe(true);

    // Replay: direct command, handler.execute, re-drain, and re-sync
    const directReplay = await revokeCoManagedSeatAssignment(db, {
      sponsorTenant: env.tenantId,
      assignmentId: accepted.assignment_id,
      arrangementId: env.arrangementAId,
    });
    expect(directReplay.revoked).toBe(false);

    await entraCoManagedSeatTransitionEffectHandler.execute(
      {
        effectId: pendingEffectRow.effect_id,
        tenantId: env.tenantId,
        transitionId: transferResult.transitionId,
        linkId: transferResult.linkId,
        managedTenantId: env.managedTenantId,
        entraTenantId: env.entraTenantId,
        entraObjectId: techObjId,
        transitionKind: 'transfer',
        effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
        phase: 'block',
        dedupeKey: pendingEffectRow.dedupe_key,
        sourceClientId: env.clientA,
        sourceContactNameId: techContactId,
        sourceMappingId: env.mappingA,
        destinationClientId: env.clientB,
        destinationContactNameId: transferResult.toContactNameId,
        destinationMappingId: env.mappingB,
        payload: { sourceDeactivated: false },
        snapshotId: transferSnap.snapshotId,
        snapshotRevision: transferSnap.revision,
        syncRunId: null,
        status: 'in_progress',
        attemptCount: 2,
        maxAttempts: 5,
        nextAttemptAt: null,
        lastAttemptedAt: new Date().toISOString(),
        completedAt: null,
        lastError: null,
        lastErrorCode: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { knex: db, tenantId: env.tenantId }
    );

    const redrain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(redrain.processed).toBe(0);

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, techObjId, techEmail, { displayName: 'Active Seat Tech' }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [keepObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [techObjId], pages: 1 },
            },
          }
        ),
    });

    // Replacement technician's invitation is completely untouched and seat limit is still enforced!
    const repAssignmentAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: replacementInvite.assignment_id })
      .first();
    expect(repAssignmentAfter.state).toBe('invited');

    const overflowContactId = await seedReplacementContact(
      env.tenantId,
      env.clientA,
      `overflow.${randomUUID().slice(0, 6)}@shared.test`,
      'Overflow Contact'
    );
    await expect(
      inviteCoManagedSeatTechnician(db, {
        sponsorTenant: env.tenantId,
        arrangementId: env.arrangementAId,
        contactId: overflowContactId,
      })
    ).rejects.toMatchObject({ code: 'SEAT_LIMIT' });

    // 9. Active seat revocation on departure AND policy-driven exclusion deactivation (F037)
    const envDepActive = await seedSharedDirectoryWithSeats({
      poolCapacity: 2,
      clientASeats: 2,
      clientADeactivateExcluded: true,
    });
    const depActObjId = `obj-act-dep-${randomUUID().slice(0, 6)}`;
    const exclActObjId = `obj-act-excl-${randomUUID().slice(0, 6)}`;
    const stayObjId = `obj-act-stay-${randomUUID().slice(0, 6)}`;
    const depActEmail = `act.dep.${randomUUID().slice(0, 6)}@shared.test`;
    const exclActEmail = `act.excl.${randomUUID().slice(0, 6)}@shared.test`;
    const stayEmail = `act.stay.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: envDepActive.tenantId,
      managedTenantId: envDepActive.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envDepActive.managedTenantId,
          envDepActive.entraTenantId,
          [
            buildSnapshotUser(envDepActive.entraTenantId, depActObjId, depActEmail),
            buildSnapshotUser(envDepActive.entraTenantId, exclActObjId, exclActEmail),
            buildSnapshotUser(envDepActive.entraTenantId, stayObjId, stayEmail),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [depActObjId, exclActObjId, stayObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const depActLink = await db('entra_contact_links')
      .where({ tenant: envDepActive.tenantId, entra_object_id: depActObjId })
      .first();
    const exclActLink = await db('entra_contact_links')
      .where({ tenant: envDepActive.tenantId, entra_object_id: exclActObjId })
      .first();

    const depActAccepted = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: envDepActive.tenantId,
          arrangementId: envDepActive.arrangementAId,
          contactId: String(depActLink.contact_name_id),
        })
      ).token,
      password: 'StrongPassword!123',
    });
    const exclActAccepted = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: envDepActive.tenantId,
          arrangementId: envDepActive.arrangementAId,
          contactId: String(exclActLink.contact_name_id),
        })
      ).token,
      password: 'StrongPassword!123',
    });

    // Depart depActObjId (disabled) and exclude exclActObjId (removed from grp-a while stayObjId stays)
    const depAndExclSnap = buildSnapshot(
      envDepActive.managedTenantId,
      envDepActive.entraTenantId,
      [
        buildSnapshotUser(envDepActive.entraTenantId, depActObjId, depActEmail, {
          accountEnabled: false,
        }),
        buildSnapshotUser(envDepActive.entraTenantId, exclActObjId, exclActEmail),
        buildSnapshotUser(envDepActive.entraTenantId, stayObjId, stayEmail),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [stayObjId], pages: 1 },
          'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
        },
      }
    );

    const depAndExclDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: envDepActive.tenantId,
      managedTenantId: envDepActive.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => depAndExclSnap,
    });
    expect(
      depAndExclDry.result?.clientResultsById[envDepActive.clientA]?.coManagedSeatConsequences
    ).toMatchObject({
      withdrawInvitationCount: 0,
      revokeSeatCount: 2,
      total: 2,
    });

    const depAndExclApplied = await runManagedDirectorySyncWithDb(db, {
      tenantId: envDepActive.tenantId,
      managedTenantId: envDepActive.managedTenantId,
      collectSnapshot: async () => depAndExclSnap,
    });
    expect(depAndExclApplied.postDrainResult?.completed).toBe(2);

    for (const revokedSeat of [depActAccepted, exclActAccepted]) {
      const row = await db('co_managed_seat_assignments')
        .where({ tenant: envDepActive.tenantId, assignment_id: revokedSeat.assignment_id })
        .first();
      expect(row.state).toBe('revoked');
      expect(row.ended_reason).toBe('revoked');

      const authAfter = await authorizeFreshRequest(envDepActive.tenantId, revokedSeat.user_id);
      expect(coManagedSeatAuthority(authAfter.subject)).toEqual({ scope: null });
      const decision = await authAfter.decide('ticket', 'read', {
        id: randomUUID(),
        clientId: envDepActive.clientA,
        boardId: envDepActive.boardA,
      });
      expect(decision.allowed).toBe(false);
      expect(closedBySeatResolver(decision)).toBe(true);
    }
  }, HOOK_TIMEOUT);

  it('T015 (concurrent acceptance race): when a pending invitation is accepted between lookup and revoke, ASSIGNMENT_NOT_PENDING falls through to revokeCoManagedSeatAssignment on real Postgres and denies the next request', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 2,
      clientASeats: 1,
    });
    const raceObjId = `obj-race-acc-${randomUUID().slice(0, 6)}`;
    const raceEmail = `race.acc.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, raceObjId, raceEmail, { displayName: 'Race Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [raceObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const link = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: raceObjId })
      .first();
    const contactId = String(link.contact_name_id);

    const invite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId,
    });

    // Simulate the exact race window:
    // 1. Lookup reads state === 'invited' from real Postgres.
    // 2. Before revokeCoManagedSeatInvitation executes, the invitee accepts the invitation on real Postgres!
    // 3. Real revokeCoManagedSeatInvitation throws CoManagedSeatInvitationError('ASSIGNMENT_NOT_PENDING').
    // 4. Our reconciler catches ASSIGNMENT_NOT_PENDING and immediately falls through to real revokeCoManagedSeatAssignment!
    let acceptedUserId: string | null = null;
    let sessionId: string | null = null;
    const result = await reconcileCoManagedSeatsForSourceContactWithDb(
      db,
      {
        tenantId: env.tenantId,
        sourceClientId: env.clientA,
        sourceContactNameId: contactId,
      },
      {
        findLiveAssignments: async (conn, params) => {
          const live = await findLiveCoManagedSeatAssignmentsForSourceContact(conn, params);
          expect(live).toHaveLength(1);
          expect(live[0].state).toBe('invited');
          // Concurrent acceptance right after lookup!
          const accepted = await acceptCoManagedSeatInvitation(db, {
            token: invite.token,
            password: 'StrongPassword!123',
          });
          acceptedUserId = accepted.user_id;
          sessionId = await seedActiveSession(env.tenantId, acceptedUserId);
          return live;
        },
        revokeInvitation: revokeCoManagedSeatInvitation,
        revokeAssignment: revokeCoManagedSeatAssignment,
      }
    );

    expect(result).toMatchObject({
      matchedCount: 1,
      invitationsWithdrawn: 0,
      seatsRevoked: 1,
      alreadyEnded: 0,
      outcomes: [
        expect.objectContaining({
          assignmentId: invite.assignment_id,
          initialState: 'invited',
          action: 'revoke_seat',
          revoked: true,
          concurrentAcceptanceFallback: true,
          sessionsRevoked: 1,
        }),
      ],
    });

    expect(acceptedUserId).toBeTruthy();
    const assignmentRow = await db('co_managed_seat_assignments')
      .where({ tenant: env.tenantId, assignment_id: invite.assignment_id })
      .first();
    expect(assignmentRow.state).toBe('revoked');
    expect(assignmentRow.ended_reason).toBe('revoked');

    const userRow = await db('users')
      .where({ tenant: env.tenantId, user_id: acceptedUserId! })
      .first();
    expect(userRow.is_inactive).toBe(true);
    expect(userRow.seat_reader).toBe(false);

    const sessionRow = await db('sessions')
      .where({ tenant: env.tenantId, session_id: sessionId! })
      .first();
    expect(sessionRow.revoked_at).not.toBeNull();

    const nextAuth = await authorizeFreshRequest(env.tenantId, acceptedUserId!);
    expect(coManagedSeatAuthority(nextAuth.subject)).toEqual({ scope: null });
    const denied = await nextAuth.decide('ticket', 'read', {
      id: randomUUID(),
      clientId: env.clientA,
      boardId: env.boardA,
    });
    expect(denied.allowed).toBe(false);
    expect(closedBySeatResolver(denied)).toBe(true);
  }, HOOK_TIMEOUT);

  it('T015 (F039): preserves authority independence and complete isolation across joins, incoming transfers, returns, unrelated seats, legacy null-contact seats with matching email, ordinary MSP users, and a second PSA tenant sharing identical Entra IDs', async () => {
    const sharedEntraTenantId = `entra-iso-${randomUUID().slice(0, 8)}`;
    const targetObjId = `obj-iso-target-${randomUUID().slice(0, 6)}`;
    const targetEmail = `iso.target.${randomUUID().slice(0, 6)}@shared.test`;
    const peerAObjId = `obj-iso-peera-${randomUUID().slice(0, 6)}`;
    const peerAEmail = `iso.peera.${randomUUID().slice(0, 6)}@shared.test`;
    const peerBObjId = `obj-iso-peerb-${randomUUID().slice(0, 6)}`;
    const peerBEmail = `iso.peerb.${randomUUID().slice(0, 6)}@shared.test`;
    const joinerObjId = `obj-iso-joiner-${randomUUID().slice(0, 6)}`;
    const joinerEmail = `iso.joiner.${randomUUID().slice(0, 6)}@shared.test`;

    // Primary PSA tenant with active seat arrangements on BOTH Client A and Client B
    const env1 = await seedSharedDirectoryWithSeats({
      entraTenantId: sharedEntraTenantId,
      poolCapacity: 10,
      clientASeats: 5,
      clientBSeats: 5,
    });

    // Second PSA tenant sharing the EXACT same external Entra tenant & object IDs!
    const env2 = await seedSharedDirectoryWithSeats({
      entraTenantId: sharedEntraTenantId,
      poolCapacity: 10,
      clientASeats: 3,
      clientBSeats: 3,
    });

    // 1. Initial sync on BOTH tenants:
    //    - Tenant 1: target + peerA in Client A, peerB in Client B
    //    - Tenant 2: target in Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, targetObjId, targetEmail, { displayName: 'Target Tech' }),
            buildSnapshotUser(sharedEntraTenantId, peerAObjId, peerAEmail, { displayName: 'Peer Alpha' }),
            buildSnapshotUser(sharedEntraTenantId, peerBObjId, peerBEmail, { displayName: 'Peer Beta' }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [targetObjId, peerAObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [peerBObjId], pages: 1 },
            },
          }
        ),
    });

    // Sync tenant 2 with the exact same Entra objectId (use distinct contact email because internal
    // user emails are platform-unique when accepting seats across tenants).
    const tenant2Email = `t2.target.${randomUUID().slice(0, 6)}@shared.test`;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env2.tenantId,
      managedTenantId: env2.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env2.managedTenantId,
          sharedEntraTenantId,
          [buildSnapshotUser(sharedEntraTenantId, targetObjId, tenant2Email, { displayName: 'Tenant2 Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [targetObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const getContactId = async (tenantId: string, entraObjectId: string) => {
      const row = await db('entra_contact_links')
        .where({ tenant: tenantId, entra_object_id: entraObjectId })
        .first();
      return String(row.contact_name_id);
    };

    const t1TargetContactId = await getContactId(env1.tenantId, targetObjId);
    const t1PeerAContactId = await getContactId(env1.tenantId, peerAObjId);
    const t1PeerBContactId = await getContactId(env1.tenantId, peerBObjId);
    const t2TargetContactId = await getContactId(env2.tenantId, targetObjId);

    // 2. Grant active co-managed seats to:
    //    - Tenant 1 target on Client A (WILL be revoked on transfer A -> B)
    //    - Tenant 1 peerA on Client A (unrelated same-client seat — MUST stay active)
    //    - Tenant 1 peerB on Client B (unrelated sibling-client seat — MUST stay active)
    //    - Tenant 2 target on Client A (other PSA tenant same Entra IDs — MUST stay active)
    const acceptSeat = async (tenantId: string, arrangementId: string, contactId: string) => {
      const inv = await inviteCoManagedSeatTechnician(db, {
        sponsorTenant: tenantId,
        arrangementId,
        contactId,
      });
      return acceptCoManagedSeatInvitation(db, {
        token: inv.token,
        password: 'StrongPassword!123',
      });
    };

    const t1TargetSeat = await acceptSeat(env1.tenantId, env1.arrangementAId, t1TargetContactId);
    const t1PeerASeat = await acceptSeat(env1.tenantId, env1.arrangementAId, t1PeerAContactId);
    const t1PeerBSeat = await acceptSeat(env1.tenantId, env1.arrangementBId!, t1PeerBContactId);
    const t2TargetSeat = await acceptSeat(env2.tenantId, env2.arrangementAId, t2TargetContactId);

    // 3. Seed a legacy unlinked seat assignment (contact_id IS NULL) on Client A with a user
    //    sharing a matching email pattern / legacy invitation email (S12 scope — MUST NEVER be touched!)
    const legacyUserId = randomUUID();
    const legacyAssignmentId = randomUUID();
    const legacyInvitationId = randomUUID();
    await db('users').insert({
      tenant: env1.tenantId,
      user_id: legacyUserId,
      username: `legacy.${randomUUID().slice(0, 6)}@shared.test`,
      email: `legacy.${randomUUID().slice(0, 6)}@shared.test`,
      first_name: 'Legacy',
      last_name: 'Tech',
      hashed_password: 'test-password-hash',
      user_type: 'internal',
      is_inactive: false,
      seat_reader: true,
    });
    // Store an unlinked invitation row carrying targetEmail to prove we NEVER match by email!
    await db('user_invitations').insert({
      tenant: env1.tenantId,
      invitation_id: legacyInvitationId,
      email: targetEmail,
      email_normalized: targetEmail,
      first_name: 'Legacy',
      last_name: 'EmailMatch',
      token: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
      expires_at: new Date(Date.now() + DAY_MS),
      used_at: new Date(),
    });
    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(
        trx,
        { tenant: env1.tenantId, userId: legacyUserId },
        CO_MANAGED_SEAT_RESOLVER_ID
      );
      await trx('co_managed_seat_assignments').insert({
        tenant: env1.tenantId,
        assignment_id: legacyAssignmentId,
        arrangement_id: env1.arrangementAId,
        invitation_id: legacyInvitationId,
        user_id: legacyUserId,
        contact_id: null,
        state: 'active',
      });
    });

    // 4. Seed an ordinary MSP internal user on Tenant 1 (MUST NEVER be touched!)
    const mspUserId = randomUUID();
    await db('users').insert({
      tenant: env1.tenantId,
      user_id: mspUserId,
      username: `msp.staff.${randomUUID().slice(0, 6)}@msp.test`,
      email: `msp.staff.${randomUUID().slice(0, 6)}@msp.test`,
      first_name: 'MSP',
      last_name: 'Admin',
      hashed_password: 'test-password-hash',
      user_type: 'internal',
      is_inactive: false,
      seat_reader: false,
    });

    // 5. Transfer target from Client A -> Client B AND join a new user (joinerObjId) into Client B
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, targetObjId, targetEmail, { displayName: 'Target Tech' }),
            buildSnapshotUser(sharedEntraTenantId, peerAObjId, peerAEmail, { displayName: 'Peer Alpha' }),
            buildSnapshotUser(sharedEntraTenantId, peerBObjId, peerBEmail, { displayName: 'Peer Beta' }),
            buildSnapshotUser(sharedEntraTenantId, joinerObjId, joinerEmail, { displayName: 'New Joiner' }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [peerAObjId], pages: 1 },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [targetObjId, peerBObjId, joinerObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    // Target's Client A seat IS revoked
    const t1TargetSeatAfterTransfer = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: t1TargetSeat.assignment_id })
      .first();
    expect(t1TargetSeatAfterTransfer.state).toBe('revoked');

    // Destination Client B has ONLY peerB's seat — NO seat was created for target or joiner!
    const clientBSeatsAfterTransfer = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, arrangement_id: env1.arrangementBId })
      .select('assignment_id', 'contact_id', 'state');
    expect(clientBSeatsAfterTransfer).toEqual([
      {
        assignment_id: t1PeerBSeat.assignment_id,
        contact_id: t1PeerBContactId,
        state: 'active',
      },
    ]);

    // 6. Now move target BACK to Client A (transfer back / return) AND verify returning NEVER restores the revoked seat!
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, targetObjId, targetEmail, { displayName: 'Target Tech' }),
            buildSnapshotUser(sharedEntraTenantId, peerAObjId, peerAEmail, { displayName: 'Peer Alpha' }),
            buildSnapshotUser(sharedEntraTenantId, peerBObjId, peerBEmail, { displayName: 'Peer Beta' }),
            buildSnapshotUser(sharedEntraTenantId, joinerObjId, joinerEmail, { displayName: 'New Joiner' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [targetObjId, peerAObjId],
                pages: 1,
              },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [peerBObjId, joinerObjId],
                pages: 1,
              },
            },
          }
        ),
    });

    // Also test a pure same-client departure -> return cycle for targetObjId (verified no seat restored)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, targetObjId, targetEmail, {
              displayName: 'Target Tech',
              accountEnabled: false,
            }),
            buildSnapshotUser(sharedEntraTenantId, peerAObjId, peerAEmail, { displayName: 'Peer Alpha' }),
            buildSnapshotUser(sharedEntraTenantId, peerBObjId, peerBEmail, { displayName: 'Peer Beta' }),
            buildSnapshotUser(sharedEntraTenantId, joinerObjId, joinerEmail, { displayName: 'New Joiner' }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [peerAObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [peerBObjId, joinerObjId], pages: 1 },
            },
          }
        ),
    });
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env1.tenantId,
      managedTenantId: env1.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env1.managedTenantId,
          sharedEntraTenantId,
          [
            buildSnapshotUser(sharedEntraTenantId, targetObjId, targetEmail, {
              displayName: 'Target Tech',
              accountEnabled: true,
            }),
            buildSnapshotUser(sharedEntraTenantId, peerAObjId, peerAEmail, { displayName: 'Peer Alpha' }),
            buildSnapshotUser(sharedEntraTenantId, peerBObjId, peerBEmail, { displayName: 'Peer Beta' }),
            buildSnapshotUser(sharedEntraTenantId, joinerObjId, joinerEmail, { displayName: 'New Joiner' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [targetObjId, peerAObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [peerBObjId, joinerObjId], pages: 1 },
            },
          }
        ),
    });

    // Target's revoked seat stays revoked, and NO new live seat exists for t1TargetContactId!
    const targetLiveSeats = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, contact_id: t1TargetContactId })
      .whereNot('state', 'revoked');
    expect(targetLiveSeats).toEqual([]);
    const targetRevokedUser = await db('users')
      .where({ tenant: env1.tenantId, user_id: t1TargetSeat.user_id })
      .first();
    expect(targetRevokedUser.is_inactive).toBe(true);

    // 7. Verify ALL unrelated / isolated records remain 100% untouched:
    //    a) Unrelated same-client seat (peerA)
    const peerASeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: t1PeerASeat.assignment_id })
      .first();
    expect(peerASeatAfter.state).toBe('active');
    expect(
      (
        await (await authorizeFreshRequest(env1.tenantId, t1PeerASeat.user_id)).decide(
          'ticket',
          'read',
          { id: randomUUID(), clientId: env1.clientA, boardId: env1.boardA }
        )
      ).allowed
    ).toBe(true);

    //    b) Unrelated sibling-client seat (peerB)
    const peerBSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: t1PeerBSeat.assignment_id })
      .first();
    expect(peerBSeatAfter.state).toBe('active');
    expect(
      (
        await (await authorizeFreshRequest(env1.tenantId, t1PeerBSeat.user_id)).decide(
          'ticket',
          'read',
          { id: randomUUID(), clientId: env1.clientB, boardId: env1.boardB }
        )
      ).allowed
    ).toBe(true);

    //    c) Legacy contact_id IS NULL assignment (even though its invitation carried targetEmail!)
    const legacySeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env1.tenantId, assignment_id: legacyAssignmentId })
      .first();
    expect(legacySeatAfter.state).toBe('active');
    const legacyUserAfter = await db('users')
      .where({ tenant: env1.tenantId, user_id: legacyUserId })
      .first();
    expect(legacyUserAfter.is_inactive).toBe(false);
    expect(legacyUserAfter.seat_reader).toBe(true);

    //    d) Ordinary MSP internal user
    const mspUserAfter = await db('users')
      .where({ tenant: env1.tenantId, user_id: mspUserId })
      .first();
    expect(mspUserAfter.is_inactive).toBe(false);

    //    e) Second PSA tenant with the EXACT same external Entra tenant & object IDs
    const t2SeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: env2.tenantId, assignment_id: t2TargetSeat.assignment_id })
      .first();
    expect(t2SeatAfter.state).toBe('active');
    expect(
      (
        await (await authorizeFreshRequest(env2.tenantId, t2TargetSeat.user_id)).decide(
          'ticket',
          'read',
          { id: randomUUID(), clientId: env2.clientA, boardId: env2.boardA }
        )
      ).allowed
    ).toBe(true);
  }, HOOK_TIMEOUT);

  it('S11 Repair Defect 1 (legacy repeat departure & exclusion): repeat legacy inactivation after return and new seat persists a distinct ledger row, revokes the new assignment, and never double-releases capacity on replay', async () => {
    // ------------------------------------------------------------------------
    // Part A: Repeat legacy departure (markDisabledEntraUsersInactive)
    // ------------------------------------------------------------------------
    const envDep = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
    });
    const depObjId = `obj-leg-dep-${randomUUID().slice(0, 6)}`;
    const depEmail = `leg.dep.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envDep.managedTenantId,
          envDep.entraTenantId,
          [buildSnapshotUser(envDep.entraTenantId, depObjId, depEmail, { displayName: 'Legacy Dep Repeat' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [depObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const depLink = await db('entra_contact_links')
      .where({ tenant: envDep.tenantId, entra_object_id: depObjId })
      .first();
    const depContactId = String(depLink.contact_name_id);

    // First active seat -> first legacy departure -> drain & verify revoked
    const firstDepInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envDep.tenantId,
      arrangementId: envDep.arrangementAId,
      contactId: depContactId,
    });
    const firstDepAccepted = await acceptCoManagedSeatInvitation(db, {
      token: firstDepInvite.token,
      password: 'StrongPassword!123',
    });

    expect(
      await markDisabledEntraUsersInactive(envDep.tenantId, envDep.clientA, [
        { entraTenantId: envDep.entraTenantId, entraObjectId: depObjId },
      ])
    ).toBe(1);

    const depDrain1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
    });
    expect(depDrain1).toMatchObject({ processed: 1, completed: 1, failed: 0 });
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: envDep.tenantId, assignment_id: firstDepAccepted.assignment_id })
          .first()
      ).state
    ).toBe('revoked');

    // Contact returns/reactivates -> receives a brand-new co-managed invitation (use fresh email since revoked user claimed old internal email)
    await runManagedDirectorySyncWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envDep.managedTenantId,
          envDep.entraTenantId,
          [
            buildSnapshotUser(envDep.entraTenantId, depObjId, `leg.dep.ret.${randomUUID().slice(0, 6)}@shared.test`, {
              displayName: 'Legacy Dep Repeat',
              accountEnabled: true,
            }),
          ],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [depObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const secondDepInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envDep.tenantId,
      arrangementId: envDep.arrangementAId,
      contactId: depContactId,
    });
    expect(secondDepInvite.state).toBe('invited');

    // Second legacy departure of the SAME kind on the SAME identity
    expect(
      await markDisabledEntraUsersInactive(envDep.tenantId, envDep.clientA, [
        { entraTenantId: envDep.entraTenantId, entraObjectId: depObjId },
      ])
    ).toBe(1);

    const depEffects = await db('entra_transition_pending_effects')
      .where({
        tenant: envDep.tenantId,
        entra_tenant_id: envDep.entraTenantId,
        entra_object_id: depObjId,
      })
      .orderBy('created_at', 'asc');
    expect(depEffects).toHaveLength(2);
    expect(depEffects[0].transition_id).toBeTruthy();
    expect(depEffects[1].transition_id).toBeTruthy();
    expect(depEffects[1].transition_id).not.toBe(depEffects[0].transition_id);
    expect(depEffects[1].dedupe_key).not.toBe(depEffects[0].dedupe_key);
    expect(depEffects[1].status).toBe('pending');

    const depDrain2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
    });
    expect(depDrain2).toMatchObject({ processed: 1, completed: 1, failed: 0 });

    const secondDepAssignment = await db('co_managed_seat_assignments')
      .where({ tenant: envDep.tenantId, assignment_id: secondDepInvite.assignment_id })
      .first();
    expect(secondDepAssignment.state).toBe('revoked');

    await expect(
      acceptCoManagedSeatInvitation(db, {
        token: secondDepInvite.token,
        password: 'StrongPassword!123',
      })
    ).rejects.toMatchObject({ code: 'INVITATION_REVOKED' });

    // Tight capacity=1: replacement succeeds once; replaying drain must not release capacity twice
    const depRep1 = await seedReplacementContact(
      envDep.tenantId,
      envDep.clientA,
      `rep1.legdep.${randomUUID().slice(0, 6)}@shared.test`,
      'Rep One'
    );
    const depRep2 = await seedReplacementContact(
      envDep.tenantId,
      envDep.clientA,
      `rep2.legdep.${randomUUID().slice(0, 6)}@shared.test`,
      'Rep Two'
    );
    await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envDep.tenantId,
      arrangementId: envDep.arrangementAId,
      contactId: depRep1,
    });
    const depRedrain = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: envDep.tenantId,
      managedTenantId: envDep.managedTenantId,
    });
    expect(depRedrain.processed).toBe(0);
    await expect(
      inviteCoManagedSeatTechnician(db, {
        sponsorTenant: envDep.tenantId,
        arrangementId: envDep.arrangementAId,
        contactId: depRep2,
      })
    ).rejects.toMatchObject({ code: 'SEAT_LIMIT' });

    // ------------------------------------------------------------------------
    // Part B: Repeat legacy exclusion (markExcludedEntraUsersInactive)
    // ------------------------------------------------------------------------
    const envExcl = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
      clientADeactivateExcluded: true,
    });
    const exclObjId = `obj-leg-excl-${randomUUID().slice(0, 6)}`;
    const exclEmail1 = `leg.excl.1.${randomUUID().slice(0, 6)}@shared.test`;
    const exclEmail2 = `leg.excl.2.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envExcl.managedTenantId,
          envExcl.entraTenantId,
          [buildSnapshotUser(envExcl.entraTenantId, exclObjId, exclEmail1, { displayName: 'Legacy Excl Repeat' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [exclObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const exclLink = await db('entra_contact_links')
      .where({ tenant: envExcl.tenantId, entra_object_id: exclObjId })
      .first();
    const exclContactId = String(exclLink.contact_name_id);

    const firstExclInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envExcl.tenantId,
      arrangementId: envExcl.arrangementAId,
      contactId: exclContactId,
    });
    const firstExclAccepted = await acceptCoManagedSeatInvitation(db, {
      token: firstExclInvite.token,
      password: 'StrongPassword!123',
    });

    expect(
      await markExcludedEntraUsersInactive(envExcl.tenantId, envExcl.clientA, [
        { entraTenantId: envExcl.entraTenantId, entraObjectId: exclObjId },
      ])
    ).toBe(1);
    const exclDrain1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
    });
    expect(exclDrain1).toMatchObject({ processed: 1, completed: 1, failed: 0 });
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: envExcl.tenantId, assignment_id: firstExclAccepted.assignment_id })
          .first()
      ).state
    ).toBe('revoked');

    // Contact returns/reactivates -> receives a second ACTIVE seat
    await runManagedDirectorySyncWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          envExcl.managedTenantId,
          envExcl.entraTenantId,
          [buildSnapshotUser(envExcl.entraTenantId, exclObjId, exclEmail2, { displayName: 'Legacy Excl Repeat' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [exclObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const secondExclInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: envExcl.tenantId,
      arrangementId: envExcl.arrangementAId,
      contactId: exclContactId,
    });
    const secondExclAccepted = await acceptCoManagedSeatInvitation(db, {
      token: secondExclInvite.token,
      password: 'StrongPassword!123',
    });

    // Repeat legacy exclusion -> must persist 2nd distinct ledger row and revoke 2nd active seat!
    expect(
      await markExcludedEntraUsersInactive(envExcl.tenantId, envExcl.clientA, [
        { entraTenantId: envExcl.entraTenantId, entraObjectId: exclObjId },
      ])
    ).toBe(1);

    const exclEffects = await db('entra_transition_pending_effects')
      .where({
        tenant: envExcl.tenantId,
        entra_tenant_id: envExcl.entraTenantId,
        entra_object_id: exclObjId,
      })
      .orderBy('created_at', 'asc');
    expect(exclEffects).toHaveLength(2);
    expect(exclEffects[1].transition_id).toBeTruthy();
    expect(exclEffects[1].transition_id).not.toBe(exclEffects[0].transition_id);
    expect(exclEffects[1].dedupe_key).not.toBe(exclEffects[0].dedupe_key);

    const exclDrain2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: envExcl.tenantId,
      managedTenantId: envExcl.managedTenantId,
    });
    expect(exclDrain2).toMatchObject({ processed: 1, completed: 1, failed: 0 });

    const secondExclAssignment = await db('co_managed_seat_assignments')
      .where({ tenant: envExcl.tenantId, assignment_id: secondExclAccepted.assignment_id })
      .first();
    expect(secondExclAssignment.state).toBe('revoked');

    const exclNextAuth = await authorizeFreshRequest(envExcl.tenantId, secondExclAccepted.user_id);
    const exclDenied = await exclNextAuth.decide('ticket', 'read', {
      id: randomUUID(),
      clientId: envExcl.clientA,
      boardId: envExcl.boardA,
    });
    expect(exclDenied.allowed).toBe(false);
    expect(closedBySeatResolver(exclDenied)).toBe(true);
  }, HOOK_TIMEOUT);

  it('S11 Repair Defect 2 (concurrent invite vs retained-source transfer): FOR NO KEY UPDATE on source contact serializes against invite contacts FOR SHARE so transfer observes the committed invitation without deadlock', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 1,
      clientASeats: 1,
      clientADeactivateExcluded: false, // retains source contact locally!
    });
    const raceObjId = `obj-conc-inv-${randomUUID().slice(0, 6)}`;
    const raceEmail = `conc.inv.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, raceObjId, raceEmail, { displayName: 'Concurrent Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [raceObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const linkBefore = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: raceObjId })
      .first();
    const contactAId = String(linkBefore.contact_name_id);

    const conn1 = connectTo(dbName, 2);
    const conn2 = connectTo(dbName, 2);
    try {
      let releaseInviteCommit!: () => void;
      const inviteReadyToCommit = new Promise<void>((resolve) => {
        releaseInviteCommit = resolve;
      });
      let signalContactShareLocked!: () => void;
      const contactShareLocked = new Promise<void>((resolve) => {
        signalContactShareLocked = resolve;
      });

      const assignmentId = randomUUID();
      const inviteToken = randomBytes(32).toString('hex');

      // Connection 1: mimics inviteCoManagedSeatTechnician holding stages 1–5
      // (including contacts FOR SHARE) before inserting the invited assignment & committing.
      const invitePromise = conn1.transaction(async (trx1) => {
        await trx1.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
          'internal_user_seats',
          env.tenantId,
        ]);
        await trx1('co_managed_seat_arrangements')
          .where({ tenant: env.tenantId, arrangement_id: env.arrangementAId })
          .forUpdate()
          .first('arrangement_id');
        const lockedContact = await trx1('contacts')
          .where({ tenant: env.tenantId, contact_name_id: contactAId })
          .forShare()
          .first('contact_name_id', 'client_id', 'email', 'is_inactive');
        expect(lockedContact).toMatchObject({
          contact_name_id: contactAId,
          client_id: env.clientA,
          is_inactive: false,
        });

        signalContactShareLocked();
        await inviteReadyToCommit;

        const [invitation] = await trx1('user_invitations')
          .insert({
            tenant: env.tenantId,
            email: raceEmail,
            email_normalized: raceEmail,
            invited_user_id: null,
            first_name: 'Concurrent',
            last_name: 'Tech',
            role_id: null,
            token: inviteToken,
            expires_at: trx1.raw("now() + interval '24 hours'"),
            metadata: {
              co_managed_seat_assignment_id: assignmentId,
              co_managed_seat_arrangement_id: env.arrangementAId,
            },
          })
          .returning(['invitation_id']);

        await trx1('co_managed_seat_assignments').insert({
          tenant: env.tenantId,
          assignment_id: assignmentId,
          arrangement_id: env.arrangementAId,
          invitation_id: invitation.invitation_id,
          contact_id: contactAId,
          state: 'invited',
        });
      });

      await contactShareLocked;

      // Connection 2: start retained-source transfer (deactivateSourceContact: false) while
      // Connection 1 still holds contacts FOR SHARE and has NOT committed the invite yet.
      let transferSettled = false;
      const transferPromise = executeEntraContactTransferWithDb(conn2, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientA,
        fromContactNameId: contactAId,
        fromLinkId: String(linkBefore.link_id),
        fromMappingId: env.mappingA,
        expectedFromMappingRevision: 1,
        deactivateSourceContact: false,
        toClientId: env.clientB,
        toMappingId: env.mappingB,
        expectedToMappingRevision: 1,
        expectedSiblingMappings: buildExpectedSiblingMappings([
          { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
          { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
        ]),
        user: {
          entraTenantId: env.entraTenantId,
          entraObjectId: raceObjId,
          userPrincipalName: raceEmail,
          email: raceEmail,
          displayName: 'Concurrent Tech',
          givenName: 'Concurrent',
          surname: 'Tech',
          accountEnabled: true,
          jobTitle: 'IT Technician',
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        snapshotId: 'snap-conc-1',
        snapshotRevision: 'rev-conc-1',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
      }).finally(() => {
        transferSettled = true;
      });

      // Wait deterministically until PostgreSQL confirms Connection 2 is blocked waiting on
      // Connection 1's contacts row lock (FOR NO KEY UPDATE vs FOR SHARE).
      const deadline = Date.now() + 5_000;
      let sawContactsLockWait = false;
      while (Date.now() < deadline) {
        const waiters = await db('pg_stat_activity')
          .where({ datname: dbName, state: 'active', wait_event_type: 'Lock' })
          .whereRaw('query ILIKE ?', ['%contacts%for no key update%'])
          .select('pid', 'wait_event', 'query');
        if (waiters.length > 0) {
          sawContactsLockWait = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(sawContactsLockWait).toBe(true);
      expect(transferSettled).toBe(false);

      // Now let Connection 1 insert the invitation and commit; Connection 2 must unblock cleanly
      // (zero deadlock) and observe the newly committed invited assignment in planInTrx!
      releaseInviteCommit();
      await invitePromise;
      const transferResult = await transferPromise;

      expect(transferResult.action).toBe('transferred');
      if (transferResult.action !== 'transferred') throw new Error('expected transferred');
      expect(transferResult.sourceDeactivated).toBe(false);
      expect(transferResult.linkStatus).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
      expect(transferResult.pendingEffectIds).toHaveLength(1);

      const drained = await drainPendingEntraTransitionEffectsWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
      });
      expect(drained).toMatchObject({
        processed: 1,
        completed: 1,
        failed: 0,
        linksPromoted: 1,
      });

      const assignmentAfter = await db('co_managed_seat_assignments')
        .where({ tenant: env.tenantId, assignment_id: assignmentId })
        .first();
      expect(assignmentAfter.state).toBe('revoked');

      await expect(
        acceptCoManagedSeatInvitation(db, {
          token: inviteToken,
          password: 'StrongPassword!123',
        })
      ).rejects.toMatchObject({ code: 'INVITATION_REVOKED' });

      // Source contact stayed active locally, link promoted to Client B, capacity freed once.
      const sourceContactAfter = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: contactAId })
        .first();
      expect(sourceContactAfter.is_inactive).toBe(false);

      const rep1 = await seedReplacementContact(
        env.tenantId,
        env.clientA,
        `rep1.conc.${randomUUID().slice(0, 6)}@shared.test`,
        'Conc Rep 1'
      );
      const rep2 = await seedReplacementContact(
        env.tenantId,
        env.clientA,
        `rep2.conc.${randomUUID().slice(0, 6)}@shared.test`,
        'Conc Rep 2'
      );
      const repInvite = await inviteCoManagedSeatTechnician(db, {
        sponsorTenant: env.tenantId,
        arrangementId: env.arrangementAId,
        contactId: rep1,
      });
      expect(repInvite.created).toBe(true);
      await expect(
        inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: rep2,
        })
      ).rejects.toMatchObject({ code: 'SEAT_LIMIT' });
    } finally {
      await conn1.destroy().catch(() => undefined);
      await conn2.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

  it('S11 Repair Defects 3 & 4 (transfer preview parity): suppresses outgoing/incoming revocation on ambiguous destinations, deduplicates repeated transfersOut, and reports source-client revocation on destination-scoped Client B previews with zero DB writes', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 4,
      clientASeats: 4,
      clientADeactivateExcluded: true,
    });

    const invObjId = `obj-prev-inv-${randomUUID().slice(0, 6)}`;
    const actObjId = `obj-prev-act-${randomUUID().slice(0, 6)}`;
    const ambigObjId = `obj-prev-ambig-${randomUUID().slice(0, 6)}`;
    const invEmail = `prev.inv.${randomUUID().slice(0, 6)}@shared.test`;
    const actEmail = `prev.act.${randomUUID().slice(0, 6)}@shared.test`;
    const ambigSlug = `prev.ambig.${randomUUID().slice(0, 6)}`;
    const ambigEmail = `${ambigSlug}@shared.test`;

    // 1. Join all three into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, invObjId, invEmail, { displayName: 'Preview Invited' }),
            buildSnapshotUser(env.entraTenantId, actObjId, actEmail, { displayName: 'Preview Active' }),
            buildSnapshotUser(env.entraTenantId, ambigObjId, ambigEmail, { displayName: 'Preview Ambig' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [invObjId, actObjId, ambigObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const getLinkRow = async (objId: string) =>
      db('entra_contact_links')
        .where({ tenant: env.tenantId, entra_object_id: objId })
        .first();

    const invLink = await getLinkRow(invObjId);
    const actLink = await getLinkRow(actObjId);
    const ambigLink = await getLinkRow(ambigObjId);
    const invContactA = String(invLink.contact_name_id);
    const actContactA = String(actLink.contact_name_id);
    const ambigContactA = String(ambigLink.contact_name_id);

    // 2. Grant invited seat to invContactA, active seat to actContactA, active seat to ambigContactA
    const invInvite = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: invContactA,
    });
    const actAccepted = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: actContactA,
        })
      ).token,
      password: 'StrongPassword!123',
    });
    const ambigAccepted = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: ambigContactA,
        })
      ).token,
      password: 'StrongPassword!123',
    });

    // 3. Seed TWO local email-matching contacts in Client B for ambigEmail (distinct casing to
    //    satisfy contacts_tenant_email_unique, matching T012) so destination resolution in B is ambiguous.
    await db('contacts').insert([
      {
        tenant: env.tenantId,
        contact_name_id: randomUUID(),
        client_id: env.clientB,
        full_name: 'Ambig Dest 1',
        email: `${ambigSlug.toUpperCase()}@shared.test`,
        is_inactive: false,
      },
      {
        tenant: env.tenantId,
        contact_name_id: randomUUID(),
        client_id: env.clientB,
        full_name: 'Ambig Dest 2',
        email: `${ambigSlug.slice(0, 1).toUpperCase()}${ambigSlug.slice(1)}@shared.test`,
        is_inactive: false,
      },
    ]);

    // 4. Snapshot moving all three from grp-a -> grp-b
    const moveSnapshot = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, invObjId, invEmail, { displayName: 'Preview Invited' }),
        buildSnapshotUser(env.entraTenantId, actObjId, actEmail, { displayName: 'Preview Active' }),
        buildSnapshotUser(env.entraTenantId, ambigObjId, ambigEmail, { displayName: 'Preview Ambig' }),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: [invObjId, actObjId, ambigObjId],
            pages: 1,
          },
        },
      }
    );

    const beforePreviews = await snapshotTenantState(env.tenantId);

    // 5. Defect 3: Source-scoped preflight for Client A
    //    - invObjId & actObjId -> mark_inactive + withdraw_invitation / revoke_seat
    //    - ambigObjId -> needs_decision, NOT inactivated, ZERO coManagedSeatConsequences!
    const preflightA = await runEntraPreflight({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientA,
      snapshotOverride: moveSnapshot,
    });
    expect(preflightA.counters.inactivated).toBe(2);
    expect(preflightA.counters.ambiguous).toBe(1);
    expect(preflightA.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 1,
      total: 2,
    });
    expect(
      preflightA.coManagedSeatConsequences.items.map((item) => item.entraObjectId).sort()
    ).toEqual([actObjId, invObjId].sort());
    const preflightAAmbigSample = preflightA.buckets
      .find((b) => b.bucket === 'needs_decision')
      ?.samples.find((s) => s.entraObjectId === ambigObjId);
    expect(preflightAAmbigSample).toBeDefined();
    expect('coManagedSeatConsequences' in preflightAAmbigSample!).toBe(false);

    // Also verify repeated entries in transfersOut passed directly to executeEntraSync never double-count
    const repeatedTx = {
      kind: 'transfer' as const,
      identity: { entraTenantId: env.entraTenantId, entraObjectId: invObjId },
      fromClientId: env.clientA,
      fromContactNameId: invContactA,
      fromLinkId: String(invLink.link_id),
      fromMappingId: env.mappingA,
      fromMappingRevision: 1,
      deactivateSourceContact: false,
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
        linkId: String(invLink.link_id),
        contactNameId: invContactA,
        clientId: env.clientA,
        entraTenantId: env.entraTenantId,
        entraObjectId: invObjId,
        isActive: true,
        linkStatus: 'active' as const,
      },
      user: {
        entraTenantId: env.entraTenantId,
        entraObjectId: invObjId,
        userPrincipalName: invEmail,
        email: invEmail,
        displayName: 'Preview Invited',
        givenName: 'Preview',
        surname: 'Invited',
        accountEnabled: true,
        jobTitle: 'IT Technician',
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
    };
    const dedupedOutDry = await executeEntraSync({
      tenantId: env.tenantId,
      clientId: env.clientA,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      users: [],
      transfersOut: [repeatedTx, repeatedTx],
    });
    expect(dedupedOutDry.preview).toHaveLength(1);
    expect(dedupedOutDry.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 0,
      total: 1,
    });

    // 6. Defect 4: Destination-scoped preview for Client B (via BOTH runEntraPreflight AND
    //    runManagedDirectorySyncWithDb({ targetClientId: clientB, dryRun: true })) reports
    //    source Client A's withdraw_invitation & revoke_seat consequences, omits ambiguous
    //    destination consequences, and performs ZERO DB writes!
    const preflightB = await runEntraPreflight({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientB,
      snapshotOverride: moveSnapshot,
    });
    expect(preflightB.counters.created).toBe(2);
    expect(preflightB.counters.ambiguous).toBe(1);
    expect(preflightB.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 1,
      total: 2,
    });
    expect(preflightB.coManagedSeatConsequences.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'withdraw_invitation',
          assignmentId: invInvite.assignment_id,
          arrangementId: env.arrangementAId,
          clientId: env.clientA,
          contactNameId: invContactA,
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: invObjId,
        }),
        expect.objectContaining({
          action: 'revoke_seat',
          assignmentId: actAccepted.assignment_id,
          arrangementId: env.arrangementAId,
          clientId: env.clientA,
          contactNameId: actContactA,
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: actObjId,
        }),
      ])
    );
    const preflightBCreateBucket = preflightB.buckets.find((b) => b.bucket === 'create');
    expect(
      preflightBCreateBucket?.samples.find((s) => s.entraObjectId === invObjId)
        ?.coManagedSeatConsequences
    ).toEqual(['withdraw_invitation']);
    expect(
      preflightBCreateBucket?.samples.find((s) => s.entraObjectId === actObjId)
        ?.coManagedSeatConsequences
    ).toEqual(['revoke_seat']);
    const preflightBAmbigSample = preflightB.buckets
      .find((b) => b.bucket === 'needs_decision')
      ?.samples.find((s) => s.entraObjectId === ambigObjId);
    expect(preflightBAmbigSample).toBeDefined();
    expect('coManagedSeatConsequences' in preflightBAmbigSample!).toBe(false);

    const destScopedDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      targetClientId: env.clientB,
      dryRun: true,
      collectSnapshot: async () => moveSnapshot,
    });
    const destDryResult = destScopedDry.result?.clientResultsById[env.clientB];
    expect(destDryResult?.coManagedSeatConsequences).toMatchObject({
      withdrawInvitationCount: 1,
      revokeSeatCount: 1,
      total: 2,
    });

    // Zero writes to domain tables across all previews
    expect(await snapshotTenantState(env.tenantId)).toEqual(beforePreviews);

    // 7. Apply real destination-scoped sync for Client B -> matches preview 1:1!
    //    - invInvite & actAccepted on Client A are revoked
    //    - ambigAccepted and ambigContactA on Client A remain completely untouched!
    const destApplied = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      targetClientId: env.clientB,
      dryRun: false,
      collectSnapshot: async () => moveSnapshot,
    });
    expect(destApplied.postDrainResult?.completed).toBe(2);

    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: invInvite.assignment_id })
          .first()
      ).state
    ).toBe('revoked');
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: actAccepted.assignment_id })
          .first()
      ).state
    ).toBe('revoked');

    // Ambiguous destination left Client A's contact, link, and active seat 100% untouched!
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: ambigAccepted.assignment_id })
          .first()
      ).state
    ).toBe('active');
    expect(
      (
        await db('contacts')
          .where({ tenant: env.tenantId, contact_name_id: ambigContactA })
          .first()
      ).is_inactive
    ).toBe(false);
    expect(
      (
        await db('entra_contact_links')
          .where({ tenant: env.tenantId, entra_object_id: ambigObjId })
          .first()
      ).client_id
    ).toBe(env.clientA);
  }, HOOK_TIMEOUT);

  it('Turn-2 Defect 1 (transfer-first retained-source concurrency): concurrent invite waiting on contacts FOR SHARE is refused with CONTACT_AUTHORITY_ENDED once retained-source transfer commits, while manual and returned contacts remain invitable', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 2,
      clientASeats: 2,
      clientADeactivateExcluded: false,
    });

    const txObjId = `obj-tfirst-${randomUUID().slice(0, 6)}`;
    const slug = `tfirst.${randomUUID().slice(0, 6)}`;
    const txEmail = `${slug}@shared.test`;

    // 1. Join user into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, txObjId, txEmail, { displayName: 'Transfer First Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [txObjId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const linkBefore = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: txObjId })
      .first();
    const contactAId = String(linkBefore.contact_name_id);

    // Seed an existing unlinked contact in Client B (case-varied email to satisfy tenant unique index)
    // so transfer A -> B reuses contactB WITHOUT clearing contactA's email — leaving contactA active
    // AND carrying a valid email on Client A (the exact retained-source transfer-first escape case).
    const contactBId = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: contactBId,
      client_id: env.clientB,
      full_name: 'Transfer First Dest',
      email: `${slug.toUpperCase()}@shared.test`,
      is_inactive: false,
    });

    // Also seed a manual (never-Entra-linked) contact in Client A
    const manualContactAId = await seedReplacementContact(
      env.tenantId,
      env.clientA,
      `manual.tfirst.${randomUUID().slice(0, 6)}@shared.test`,
      'Manual Tech A'
    );

    const conn1 = connectTo(dbName, 2);
    const conn2 = connectTo(dbName, 2);
    try {
      let signalTransferHoldingContactLock!: () => void;
      const transferHoldingContactLock = new Promise<void>((resolve) => {
        signalTransferHoldingContactLock = resolve;
      });
      let releaseTransferCommit!: () => void;
      const transferCanCommit = new Promise<void>((resolve) => {
        releaseTransferCommit = resolve;
      });

      // Wrapping registry pauses transfer INSIDE the transaction right after Step 5
      // (contacts FOR NO KEY UPDATE), delegating to the real S11 handler (0 live seats -> []).
      const pausedRegistry = new EntraTransitionEffectRegistry();
      pausedRegistry.register({
        effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
        plan: (ctx) => entraCoManagedSeatTransitionEffectHandler.plan(ctx),
        planInTrx: async (trx, ctx) => {
          const planned = await entraCoManagedSeatTransitionEffectHandler.planInTrx!(trx, ctx);
          signalTransferHoldingContactLock();
          await transferCanCommit;
          return planned;
        },
        execute: (effect, ctx) => entraCoManagedSeatTransitionEffectHandler.execute(effect, ctx),
      });

      const transferPromise = executeEntraContactTransferWithDb(conn1, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientA,
        fromContactNameId: contactAId,
        fromLinkId: String(linkBefore.link_id),
        fromMappingId: env.mappingA,
        expectedFromMappingRevision: 1,
        deactivateSourceContact: false,
        toClientId: env.clientB,
        toMappingId: env.mappingB,
        expectedToMappingRevision: 1,
        expectedSiblingMappings: buildExpectedSiblingMappings([
          { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
          { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
        ]),
        user: {
          entraTenantId: env.entraTenantId,
          entraObjectId: txObjId,
          userPrincipalName: txEmail,
          email: txEmail,
          displayName: 'Transfer First Tech',
          givenName: 'Transfer',
          surname: 'First',
          accountEnabled: true,
          jobTitle: 'IT Technician',
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        snapshotId: 'snap-tfirst-1',
        snapshotRevision: 'rev-tfirst-1',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
        effectRegistry: pausedRegistry,
      });

      await transferHoldingContactLock;

      // Connection 2: start REAL inviteCoManagedSeatTechnician while Connection 1 holds
      // contacts FOR NO KEY UPDATE on contactAId.
      let inviteSettled = false;
      const invitePromise = inviteCoManagedSeatTechnician(conn2, {
        sponsorTenant: env.tenantId,
        arrangementId: env.arrangementAId,
        contactId: contactAId,
      }).finally(() => {
        inviteSettled = true;
      });

      // Confirm deterministically via pg_stat_activity that invite is blocked waiting on contacts FOR SHARE
      const deadline = Date.now() + 5_000;
      let sawInviteLockWait = false;
      while (Date.now() < deadline) {
        const waiters = await db('pg_stat_activity')
          .where({ datname: dbName, state: 'active', wait_event_type: 'Lock' })
          .whereRaw('query ILIKE ?', ['%contacts%for share%'])
          .select('pid', 'wait_event', 'query');
        if (waiters.length > 0) {
          sawInviteLockWait = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(sawInviteLockWait).toBe(true);
      expect(inviteSettled).toBe(false);

      // Release transfer commit -> transfer commits with link_status='active' on Client B (zero pending effects)
      releaseTransferCommit();
      const transferResult = await transferPromise;
      expect(transferResult.action).toBe('transferred');
      if (transferResult.action !== 'transferred') throw new Error('expected transferred');
      expect(transferResult.sourceDeactivated).toBe(false);
      expect(transferResult.linkStatus).toBe('active');
      expect(transferResult.pendingEffectIds).toEqual([]);

      // Waiting invite MUST unblock cleanly (zero deadlock) and refuse admission with CONTACT_AUTHORITY_ENDED!
      await expect(invitePromise).rejects.toMatchObject({
        name: 'CoManagedSeatInvitationError',
        code: 'CONTACT_AUTHORITY_ENDED',
      });

      // Zero live seat assignments and zero live user_invitations for Client A
      const liveAssignmentsA = await db('co_managed_seat_assignments')
        .where({ tenant: env.tenantId, arrangement_id: env.arrangementAId })
        .whereNot('state', 'revoked');
      expect(liveAssignmentsA).toEqual([]);
      const liveInvitationsA = await db('user_invitations')
        .where({ tenant: env.tenantId })
        .whereNull('used_at');
      expect(liveInvitationsA).toEqual([]);

      // Retained source contact stayed active with valid email, yet subsequent direct invite is STILL refused
      const retainedContactA = await db('contacts')
        .where({ tenant: env.tenantId, contact_name_id: contactAId })
        .first();
      expect(retainedContactA.is_inactive).toBe(false);
      expect(retainedContactA.email).toBe(txEmail);
      await expect(
        inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: contactAId,
        })
      ).rejects.toMatchObject({ code: 'CONTACT_AUTHORITY_ENDED' });

      // Manual (never-Entra-linked) contact on Client A remains invitable
      const manualInvite = await inviteCoManagedSeatTechnician(db, {
        sponsorTenant: env.tenantId,
        arrangementId: env.arrangementAId,
        contactId: manualContactAId,
      });
      expect(manualInvite.created).toBe(true);

      // Once Entra authority legitimately returns to Client A (B -> A transfer), contactAId is invitable again
      const returnTx = await executeEntraContactTransferWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientB,
        fromContactNameId: contactBId,
        fromLinkId: String(linkBefore.link_id),
        fromMappingId: env.mappingB,
        expectedFromMappingRevision: 1,
        deactivateSourceContact: false,
        toClientId: env.clientA,
        toMappingId: env.mappingA,
        expectedToMappingRevision: 1,
        expectedSiblingMappings: buildExpectedSiblingMappings([
          { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
          { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
        ]),
        user: {
          entraTenantId: env.entraTenantId,
          entraObjectId: txObjId,
          userPrincipalName: txEmail,
          email: txEmail,
          displayName: 'Transfer First Tech',
          givenName: 'Transfer',
          surname: 'First',
          accountEnabled: true,
          jobTitle: 'IT Technician',
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        snapshotId: 'snap-tfirst-2',
        snapshotRevision: 'rev-tfirst-2',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
      });
      expect(returnTx.action).toBe('transferred');
      if (returnTx.action !== 'transferred') throw new Error('expected return transfer');
      expect(returnTx.toContactNameId).toBe(contactAId);

      const postReturnInvite = await inviteCoManagedSeatTechnician(db, {
        sponsorTenant: env.tenantId,
        arrangementId: env.arrangementAId,
        contactId: contactAId,
      });
      expect(postReturnInvite.created).toBe(true);
    } finally {
      await conn1.destroy().catch(() => undefined);
      await conn2.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

  it('Turn-2 Defect 2 (opposite-direction concurrent transfers): locks source and existing destination contacts in canonical contact_name_id ASC order and completes without PostgreSQL deadlock (40P01)', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 2,
      clientASeats: 1,
      clientADeactivateExcluded: false,
      clientBDeactivateExcluded: false,
    });

    // Create two contacts C1 (in Client A) and C2 (in Client B) with explicit opposite order vs UUID sort
    const idPair = [randomUUID(), randomUUID()].sort();
    const contactLow = idPair[0];
    const contactHigh = idPair[1];
    // Assign contactHigh to Client A and contactLow to Client B so Transfer 1 goes High -> Low
    // while Transfer 2 goes Low -> High (opposite directions on the exact same two contact rows!).
    const contactA = contactHigh;
    const contactB = contactLow;

    const obj1 = `obj-swap-1-${randomUUID().slice(0, 6)}`;
    const obj2 = `obj-swap-2-${randomUUID().slice(0, 6)}`;
    const email1 = `swap1.${randomUUID().slice(0, 6)}@shared.test`;
    const email2 = `swap2.${randomUUID().slice(0, 6)}@shared.test`;

    await db('contacts').insert([
      {
        tenant: env.tenantId,
        contact_name_id: contactA,
        client_id: env.clientA,
        full_name: 'Swap Contact A',
        email: email1,
        is_inactive: false,
      },
      {
        tenant: env.tenantId,
        contact_name_id: contactB,
        client_id: env.clientB,
        full_name: 'Swap Contact B',
        email: email2,
        is_inactive: false,
      },
    ]);

    const link1Id = randomUUID();
    const link2Id = randomUUID();
    await db('entra_contact_links').insert([
      {
        tenant: env.tenantId,
        link_id: link1Id,
        client_id: env.clientA,
        contact_name_id: contactA,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: obj1,
        is_active: false,
        link_status: 'inactive',
      },
      {
        tenant: env.tenantId,
        link_id: link2Id,
        client_id: env.clientB,
        contact_name_id: contactB,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: obj2,
        is_active: false,
        link_status: 'inactive',
      },
    ]);

    // Seed prior verified history so obj1 resolves existing contactB in Client B and obj2 resolves
    // existing contactA in Client A, ensuring both transfers touch BOTH contact rows.
    await db('entra_contact_link_transitions').insert([
      {
        tenant: env.tenantId,
        transition_id: randomUUID(),
        link_id: link1Id,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: obj1,
        transition_kind: 'transfer',
        reason: 'ownership_transfer',
        from_client_id: env.clientB,
        from_contact_name_id: contactB,
        to_client_id: env.clientA,
        to_contact_name_id: contactA,
      },
      {
        tenant: env.tenantId,
        transition_id: randomUUID(),
        link_id: link2Id,
        managed_tenant_id: env.managedTenantId,
        entra_tenant_id: env.entraTenantId,
        entra_object_id: obj2,
        transition_kind: 'transfer',
        reason: 'ownership_transfer',
        from_client_id: env.clientA,
        from_contact_name_id: contactA,
        to_client_id: env.clientB,
        to_contact_name_id: contactB,
      },
    ]);

    const conn1 = connectTo(dbName, 2);
    const conn2 = connectTo(dbName, 2);
    try {
      let signalTx1HoldingBothContacts!: () => void;
      const tx1HoldingBothContacts = new Promise<void>((resolve) => {
        signalTx1HoldingBothContacts = resolve;
      });
      let releaseTx1Commit!: () => void;
      const tx1CanCommit = new Promise<void>((resolve) => {
        releaseTx1Commit = resolve;
      });

      const pausedRegistry = new EntraTransitionEffectRegistry();
      pausedRegistry.register({
        effectType: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
        plan: (ctx) => entraCoManagedSeatTransitionEffectHandler.plan(ctx),
        planInTrx: async (trx, ctx) => {
          const planned = await entraCoManagedSeatTransitionEffectHandler.planInTrx!(trx, ctx);
          signalTx1HoldingBothContacts();
          await tx1CanCommit;
          return planned;
        },
        execute: (effect, ctx) => entraCoManagedSeatTransitionEffectHandler.execute(effect, ctx),
      });

      const siblings = buildExpectedSiblingMappings([
        { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
        { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
      ]);

      // Transfer 1 (High -> Low): obj1 moves contactA -> contactB
      const tx1Promise = executeEntraContactTransferWithDb(conn1, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientA,
        fromContactNameId: contactA,
        fromLinkId: link1Id,
        fromMappingId: env.mappingA,
        expectedFromMappingRevision: 1,
        deactivateSourceContact: false,
        requireActiveSourceLink: false,
        toClientId: env.clientB,
        toMappingId: env.mappingB,
        expectedToMappingRevision: 1,
        expectedSiblingMappings: siblings,
        user: {
          entraTenantId: env.entraTenantId,
          entraObjectId: obj1,
          userPrincipalName: email1,
          email: `swap1.new.${randomUUID().slice(0, 6)}@shared.test`,
          displayName: 'Swap User 1',
          givenName: 'Swap',
          surname: 'One',
          accountEnabled: true,
          jobTitle: 'Tech 1',
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        snapshotId: 'snap-swap-1',
        snapshotRevision: 'rev-swap-1',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
        effectRegistry: pausedRegistry,
      });

      await tx1HoldingBothContacts;

      // Transfer 2 (Low -> High): obj2 moves contactB -> contactA concurrently!
      // Because both lock [contactLow, contactHigh] in ascending contact_name_id ASC order,
      // Transfer 2 waits cleanly on contactLow instead of acquiring contactLow and deadlocking on contactHigh.
      let tx2Settled = false;
      const tx2Promise = executeEntraContactTransferWithDb(conn2, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientB,
        fromContactNameId: contactB,
        fromLinkId: link2Id,
        fromMappingId: env.mappingB,
        expectedFromMappingRevision: 1,
        deactivateSourceContact: false,
        requireActiveSourceLink: false,
        toClientId: env.clientA,
        toMappingId: env.mappingA,
        expectedToMappingRevision: 1,
        expectedSiblingMappings: siblings,
        user: {
          entraTenantId: env.entraTenantId,
          entraObjectId: obj2,
          userPrincipalName: email2,
          email: `swap2.new.${randomUUID().slice(0, 6)}@shared.test`,
          displayName: 'Swap User 2',
          givenName: 'Swap',
          surname: 'Two',
          accountEnabled: true,
          jobTitle: 'Tech 2',
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        snapshotId: 'snap-swap-2',
        snapshotRevision: 'rev-swap-2',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
      }).finally(() => {
        tx2Settled = true;
      });

      const deadline = Date.now() + 5_000;
      let sawTx2LockWait = false;
      while (Date.now() < deadline) {
        const waiters = await db('pg_stat_activity')
          .where({ datname: dbName, state: 'active', wait_event_type: 'Lock' })
          .whereRaw('query ILIKE ?', ['%contacts%for no key update%'])
          .select('pid', 'wait_event', 'query');
        if (waiters.length > 0) {
          sawTx2LockWait = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(sawTx2LockWait).toBe(true);
      expect(tx2Settled).toBe(false);

      releaseTx1Commit();
      const [res1, res2] = await Promise.all([tx1Promise, tx2Promise]);

      expect(res1.action).toBe('transferred');
      expect(res2.action).toBe('transferred');
      if (res1.action !== 'transferred' || res2.action !== 'transferred') {
        throw new Error('expected both transfers to complete cleanly without deadlock');
      }
      expect(res1.toContactNameId).toBe(contactB);
      expect(res2.toContactNameId).toBe(contactA);

      const finalLink1 = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: link1Id })
        .first();
      const finalLink2 = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: link2Id })
        .first();
      expect(finalLink1).toMatchObject({
        client_id: env.clientB,
        contact_name_id: contactB,
        is_active: true,
      });
      expect(finalLink2).toMatchObject({
        client_id: env.clientA,
        contact_name_id: contactA,
        is_active: true,
      });
    } finally {
      await conn1.destroy().catch(() => undefined);
      await conn2.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

  it('Turn-2 Defect 3 (legacy syncRunId replay idempotency): delayed replay of legacy departure/exclusion with the same syncRunId after return is a strict no-op, while a fresh syncRunId revokes the new seat', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 4,
      clientASeats: 4,
      clientADeactivateExcluded: true,
    });

    const keepObjId = `obj-rep-keep-${randomUUID().slice(0, 6)}`;
    const depObjId = `obj-rep-dep-${randomUUID().slice(0, 6)}`;
    const exclObjId = `obj-rep-excl-${randomUUID().slice(0, 6)}`;
    const keepEmail = `rep.keep.${randomUUID().slice(0, 6)}@shared.test`;
    const depEmail1 = `rep.dep1.${randomUUID().slice(0, 6)}@shared.test`;
    const exclEmail1 = `rep.excl1.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Join users into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, depObjId, depEmail1, { displayName: 'Replay Dep' }),
            buildSnapshotUser(env.entraTenantId, exclObjId, exclEmail1, { displayName: 'Replay Excl' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [keepObjId, depObjId, exclObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const depContactId = String(
      (await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: depObjId }).first())
        .contact_name_id
    );
    const exclContactId = String(
      (await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: exclObjId }).first())
        .contact_name_id
    );

    // 2. Grant Seat 1 (active) to both contacts
    const depSeat1 = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: depContactId,
        })
      ).token,
      password: 'StrongPassword!123',
    });
    const exclSeat1 = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: exclContactId,
        })
      ).token,
      password: 'StrongPassword!123',
    });

    // 3. Apply legacy departure & exclusion with syncRunId = R1 -> revokes Seat 1
    const runR1Dep = randomUUID();
    const runR1Excl = randomUUID();
    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: depObjId }],
        { syncRunId: runR1Dep }
      )
    ).toBe(1);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclObjId }],
        { syncRunId: runR1Excl }
      )
    ).toBe(1);

    const drain1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain1).toMatchObject({ processed: 2, completed: 2, failed: 0 });
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: depSeat1.assignment_id })
          .first()
      ).state
    ).toBe('revoked');
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: exclSeat1.assignment_id })
          .first()
      ).state
    ).toBe('revoked');

    // 4. Both contacts return via real directory sync (with fresh emails since revoked users claim old internal emails)
    const depEmail2 = `rep.dep2.${randomUUID().slice(0, 6)}@shared.test`;
    const exclEmail2 = `rep.excl2.${randomUUID().slice(0, 6)}@shared.test`;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, depObjId, depEmail2, { displayName: 'Replay Dep' }),
            buildSnapshotUser(env.entraTenantId, exclObjId, exclEmail2, { displayName: 'Replay Excl' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [keepObjId, depObjId, exclObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // Grant Seat 2 (active) to both returned contacts
    const depSeat2 = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: depContactId,
        })
      ).token,
      password: 'StrongPassword!123',
    });
    const exclSeat2 = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: exclContactId,
        })
      ).token,
      password: 'StrongPassword!123',
    });

    // 5. Delayed replay with the EXACT SAME syncRunId (R1) MUST be a strict no-op!
    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: depObjId }],
        { syncRunId: runR1Dep }
      )
    ).toBe(0);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclObjId }],
        { syncRunId: runR1Excl }
      )
    ).toBe(0);

    // Contacts remain active, links remain active, Seat 2 stays live, ZERO new pending effects
    for (const [contactId, objId, assignmentId] of [
      [depContactId, depObjId, depSeat2.assignment_id],
      [exclContactId, exclObjId, exclSeat2.assignment_id],
    ] as const) {
      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: contactId }).first())
          .is_inactive
      ).toBe(false);
      expect(
        (await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: objId }).first())
          .is_active
      ).toBe(true);
      expect(
        (
          await db('co_managed_seat_assignments')
            .where({ tenant: env.tenantId, assignment_id: assignmentId })
            .first()
        ).state
      ).toBe('active');
      const effects = await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: objId,
      });
      expect(effects).toHaveLength(1);
    }

    // 6. Fresh legacy requests with NEW syncRunId (R2) deactivate contacts and revoke Seat 2!
    const runR2Dep = randomUUID();
    const runR2Excl = randomUUID();
    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: depObjId }],
        { syncRunId: runR2Dep }
      )
    ).toBe(1);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclObjId }],
        { syncRunId: runR2Excl }
      )
    ).toBe(1);

    const drain2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain2).toMatchObject({ processed: 2, completed: 2, failed: 0 });
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: depSeat2.assignment_id })
          .first()
      ).state
    ).toBe('revoked');
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: exclSeat2.assignment_id })
          .first()
      ).state
    ).toBe('revoked');
  }, HOOK_TIMEOUT);

  it('Turn-2 Defects 4 & 5 (directory dry-run ambiguous deduplication + FOREIGN_OWNER preview parity): directory dry-run ambiguous count matches real run without double-counting, and FOREIGN_OWNER single email match previews as blocked with zero predicted revocations', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 4,
      clientASeats: 4,
      clientADeactivateExcluded: true,
    });

    const ambigObjId = `obj-d4-ambig-${randomUUID().slice(0, 6)}`;
    const foreignSrcObjId = `obj-d5-src-${randomUUID().slice(0, 6)}`;
    const foreignHolderObjId = `obj-d5-holder-${randomUUID().slice(0, 6)}`;
    const ambigSlug = `d4.ambig.${randomUUID().slice(0, 6)}`;
    const foreignSlug = `d5.foreign.${randomUUID().slice(0, 6)}`;
    const ambigEmail = `${ambigSlug}@shared.test`;
    const foreignSrcEmail = `${foreignSlug}@shared.test`;
    const foreignHolderEmail = `${foreignSlug.toUpperCase()}@shared.test`;

    // 1. Join ambigObjId & foreignSrcObjId into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, ambigObjId, ambigEmail, { displayName: 'D4 Ambig' }),
            buildSnapshotUser(env.entraTenantId, foreignSrcObjId, foreignSrcEmail, {
              displayName: 'D5 Foreign Src',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [ambigObjId, foreignSrcObjId],
                pages: 1,
              },
              'grp-b': {
                status: 'known',
                groupId: 'grp-b',
                memberObjectIds: [],
                pages: 1,
              },
            },
          }
        ),
    });

    // Seed a single local email-matching contact in Client B (case-varied to satisfy
    // contacts_tenant_email_unique) actively linked to a DIFFERENT Entra identity
    // (foreignHolderObjId), so transferring foreignSrcObjId into Client B hits FOREIGN_OWNER.
    const foreignHolderContactB = randomUUID();
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: foreignHolderContactB,
      client_id: env.clientB,
      full_name: 'D5 Foreign Holder',
      email: foreignHolderEmail,
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: randomUUID(),
      client_id: env.clientB,
      contact_name_id: foreignHolderContactB,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: foreignHolderObjId,
      is_active: true,
      link_status: 'active',
    });

    const ambigLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: ambigObjId })
      .first();
    const foreignSrcLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: foreignSrcObjId })
      .first();
    const ambigContactA = String(ambigLink.contact_name_id);
    const foreignSrcContactA = String(foreignSrcLink.contact_name_id);

    // Grant active seats on Client A for both users
    const ambigSeat = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: ambigContactA,
        })
      ).token,
      password: 'StrongPassword!123',
    });
    const foreignSrcSeat = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: foreignSrcContactA,
        })
      ).token,
      password: 'StrongPassword!123',
    });

    // Seed TWO email-matching contacts in Client B for ambigObjId (ambiguous destination)
    await db('contacts').insert([
      {
        tenant: env.tenantId,
        contact_name_id: randomUUID(),
        client_id: env.clientB,
        full_name: 'D4 Ambig B1',
        email: `${ambigSlug.toUpperCase()}@shared.test`,
        is_inactive: false,
      },
      {
        tenant: env.tenantId,
        contact_name_id: randomUUID(),
        client_id: env.clientB,
        full_name: 'D4 Ambig B2',
        email: `${ambigSlug.slice(0, 1).toUpperCase()}${ambigSlug.slice(1)}@shared.test`,
        is_inactive: false,
      },
    ]);

    // Direct helper check: previewEntraContactTransferDestinationWithDb reports FOREIGN_OWNER blocked
    const directForeignPreview = await previewEntraContactTransferDestinationWithDb(db, {
      tenantId: env.tenantId,
      toClientId: env.clientB,
      actualLinkId: String(foreignSrcLink.link_id),
      user: {
        entraTenantId: env.entraTenantId,
        entraObjectId: foreignSrcObjId,
        userPrincipalName: foreignSrcEmail,
        email: foreignSrcEmail,
        displayName: 'D5 Foreign Src',
        givenName: 'D5',
        surname: 'Src',
        accountEnabled: true,
        jobTitle: 'Tech',
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
    });
    expect(directForeignPreview).toMatchObject({
      bucket: 'no_change',
      willReactivate: false,
      blocked: true,
      blockedCode: 'FOREIGN_OWNER',
    });

    // Snapshot moving BOTH ambigObjId (ambiguous in B) and foreignSrcObjId (single email match in B
    // actively owned by foreignHolderObjId -> FOREIGN_OWNER) from grp-a -> grp-b.
    const moveSnap = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, ambigObjId, ambigEmail, { displayName: 'D4 Ambig' }),
        buildSnapshotUser(env.entraTenantId, foreignSrcObjId, foreignSrcEmail, {
          displayName: 'D5 Foreign Src',
        }),
        buildSnapshotUser(env.entraTenantId, foreignHolderObjId, foreignHolderEmail, {
          displayName: 'D5 Foreign Holder',
        }),
      ],
      {
        groupMemberships: {
          'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [], pages: 1 },
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: [ambigObjId, foreignSrcObjId, foreignHolderObjId],
            pages: 1,
          },
        },
      }
    );

    const beforePreviews = await snapshotTenantState(env.tenantId);

    // 2. Full directory dry run: ambiguous total === 1 (owned by Client B, NOT double-counted as 2),
    //    and FOREIGN_OWNER emits ZERO linked/created/inactivated/ambiguous and ZERO seat revocations!
    const dirDry = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      dryRun: true,
      collectSnapshot: async () => moveSnap,
    });
    const dryClientA = dirDry.result?.clientResultsById[env.clientA];
    const dryClientB = dirDry.result?.clientResultsById[env.clientB];
    expect(dryClientA?.counters.ambiguous).toBe(0);
    expect(dryClientB?.counters.ambiguous).toBe(1);
    expect((dryClientA?.counters.ambiguous ?? 0) + (dryClientB?.counters.ambiguous ?? 0)).toBe(1);
    expect(dryClientA?.counters.inactivated).toBe(0);
    // Client B has foreignHolderObjId (already linked same_owner -> 1 linked, no_change preview),
    // while foreignSrcObjId is blocked by FOREIGN_OWNER (no_change, NOT in link/create/ambiguous, zero seat revocations).
    expect(dryClientB?.counters.linked).toBe(1);
    expect(dryClientB?.preview?.filter((p) => p.bucket === 'link')).toEqual([]);
    const dryForeignInB = dryClientB?.preview?.find((p) => p.entraObjectId === foreignSrcObjId);
    expect(dryForeignInB?.bucket).toBe('no_change');
    expect('coManagedSeatConsequences' in (dryForeignInB ?? {})).toBe(false);
    expect(dryClientB?.counters.created).toBe(0);
    expect(dryClientB?.counters.updated).toBe(0);
    expect(dryClientA?.coManagedSeatConsequences?.total).toBe(0);
    expect(dryClientB?.coManagedSeatConsequences?.total).toBe(0);
    expect(dryClientB?.warnings?.some((w) => w.includes('FOREIGN_OWNER'))).toBe(true);
    expect(dryClientA?.warnings?.some((w) => w.includes('FOREIGN_OWNER'))).toBe(true);

    // 3. Single-client preflights (Client B destination-scoped & Client A source-scoped):
    //    - Client A preflight still surfaces ambiguous=1 for the ambiguous transfer, 0 inactivated, 0 revocations
    //    - Client B preflight reports FOREIGN_OWNER blocked with 0 link-bucket entries and 0 revocations
    const preflightA = await runEntraPreflight({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientA,
      snapshotOverride: moveSnap,
    });
    expect(preflightA.counters.ambiguous).toBe(1);
    expect(preflightA.counters.inactivated).toBe(0);
    expect(preflightA.coManagedSeatConsequences.total).toBe(0);
    expect(preflightA.warnings.some((w) => w.includes('FOREIGN_OWNER'))).toBe(true);

    const preflightB = await runEntraPreflight({
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      clientId: env.clientB,
      snapshotOverride: moveSnap,
    });
    expect(preflightB.counters.ambiguous).toBe(1);
    expect(preflightB.counters.linked).toBe(1);
    expect(preflightB.buckets.find((b) => b.bucket === 'link')?.samples).toEqual([]);
    expect(
      preflightB.buckets.find((b) => b.bucket === 'no_change')?.samples.some(
        (s) => s.entraObjectId === foreignSrcObjId && !('coManagedSeatConsequences' in s)
      )
    ).toBe(true);
    expect(preflightB.counters.created).toBe(0);
    expect(preflightB.coManagedSeatConsequences.total).toBe(0);
    expect(preflightB.warnings.some((w) => w.includes('FOREIGN_OWNER'))).toBe(true);

    expect(await snapshotTenantState(env.tenantId)).toEqual(beforePreviews);

    // 4. Real execution parity:
    //    - Real transfer of foreignSrcObjId rejects with FOREIGN_OWNER and leaves Client A untouched!
    await expect(
      executeEntraContactTransferWithDb(db, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        fromClientId: env.clientA,
        fromContactNameId: foreignSrcContactA,
        fromLinkId: String(foreignSrcLink.link_id),
        fromMappingId: env.mappingA,
        expectedFromMappingRevision: 1,
        toClientId: env.clientB,
        toMappingId: env.mappingB,
        expectedToMappingRevision: 1,
        expectedSiblingMappings: buildExpectedSiblingMappings([
          { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
          { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
        ]),
        user: {
          entraTenantId: env.entraTenantId,
          entraObjectId: foreignSrcObjId,
          userPrincipalName: foreignSrcEmail,
          email: foreignSrcEmail,
          displayName: 'D5 Foreign Src',
          givenName: 'D5',
          surname: 'Src',
          accountEnabled: true,
          jobTitle: 'Tech',
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        snapshotId: 'snap-d5-real',
        snapshotRevision: 'rev-d5-real',
        snapshotCollectedAt: nextMonotonicSnapshotIso(),
        snapshotComplete: true,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    // Real directory sync for ambigObjId alone matches dry-run ambiguous total === 1 (A=0, B=1)
    const ambigOnlySnap = buildSnapshot(
      env.managedTenantId,
      env.entraTenantId,
      [
        buildSnapshotUser(env.entraTenantId, ambigObjId, ambigEmail, { displayName: 'D4 Ambig' }),
        buildSnapshotUser(env.entraTenantId, foreignSrcObjId, foreignSrcEmail, {
          displayName: 'D5 Foreign Src',
        }),
        buildSnapshotUser(env.entraTenantId, foreignHolderObjId, foreignHolderEmail, {
          displayName: 'D5 Foreign Holder',
        }),
      ],
      {
        groupMemberships: {
          'grp-a': {
            status: 'known',
            groupId: 'grp-a',
            memberObjectIds: [foreignSrcObjId],
            pages: 1,
          },
          'grp-b': {
            status: 'known',
            groupId: 'grp-b',
            memberObjectIds: [ambigObjId, foreignHolderObjId],
            pages: 1,
          },
        },
      }
    );
    const dirReal = await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      dryRun: false,
      collectSnapshot: async () => ambigOnlySnap,
    });
    const realAmbigA =
      (dirReal.result?.transferContributionsByClientId[env.clientA]?.ambiguous ?? 0) +
      (dirReal.result?.clientResultsById[env.clientA]?.counters.ambiguous ?? 0);
    const realAmbigB =
      (dirReal.result?.transferContributionsByClientId[env.clientB]?.ambiguous ?? 0) +
      (dirReal.result?.clientResultsById[env.clientB]?.counters.ambiguous ?? 0);
    expect(realAmbigA).toBe(0);
    expect(realAmbigB).toBe(1);
    expect(realAmbigA + realAmbigB).toBe(
      (dryClientA?.counters.ambiguous ?? 0) + (dryClientB?.counters.ambiguous ?? 0)
    );

    // Both active seats on Client A remain completely untouched!
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: ambigSeat.assignment_id })
          .first()
      ).state
    ).toBe('active');
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: foreignSrcSeat.assignment_id })
          .first()
      ).state
    ).toBe('active');
  }, HOOK_TIMEOUT);

  it('Turn-3 Gap 1(a) (monotonic transition applied_at): earlier-started transfer applying after later-started return sorts strictly after return and refuses old-client seat invitation, and future-timestamp clock skew stays strictly monotonic', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 2,
      clientASeats: 2,
      clientADeactivateExcluded: false, // retain source contact locally so admission relies on authority guard
    });

    const objId = `obj-mono-${randomUUID().slice(0, 6)}`;
    const slug = `mono.${randomUUID().slice(0, 6)}`;
    const email = `${slug}@shared.test`;

    // 1. Initial join into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [buildSnapshotUser(env.entraTenantId, objId, email, { displayName: 'Monotonic Tech' })],
          {
            groupMemberships: {
              'grp-a': { status: 'known', groupId: 'grp-a', memberObjectIds: [objId], pages: 1 },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const initialLink = await db('entra_contact_links')
      .where({ tenant: env.tenantId, entra_object_id: objId })
      .first();
    const contactAId = String(initialLink.contact_name_id);

    // Seed an existing unlinked contact in Client B (case-varied email to satisfy
    // contacts_tenant_email_unique) so transfer A -> B reuses it without clearing
    // contactA's email — leaving contactA active with a valid email so seat admission
    // must be rejected specifically by hasEntraCoManagedContactAuthorityInTrx.
    await db('contacts').insert({
      tenant: env.tenantId,
      contact_name_id: randomUUID(),
      client_id: env.clientB,
      full_name: 'Monotonic Dest B',
      email: `${slug.toUpperCase()}@shared.test`,
      is_inactive: false,
    });

    // 2. Depart user so the canonical link is inactive and eligible for a real `return` transition
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, objId, email, {
              displayName: 'Monotonic Tech',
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

    const siblings = buildExpectedSiblingMappings([
      { mappingId: env.mappingA, clientId: env.clientA, revision: 1 },
      { mappingId: env.mappingB, clientId: env.clientB, revision: 1 },
    ]);
    const syncUser = {
      entraTenantId: env.entraTenantId,
      entraObjectId: objId,
      userPrincipalName: email,
      email,
      displayName: 'Monotonic Tech',
      givenName: 'Monotonic',
      surname: 'Tech',
      accountEnabled: true,
      jobTitle: 'IT Technician',
      mobilePhone: null,
      businessPhones: [],
      raw: {},
    };

    const conn1 = connectTo(dbName, 2);
    const conn2 = connectTo(dbName, 2);
    try {
      // 3. Begin trx1 on conn1 FIRST and capture its PostgreSQL transaction-start `now()`
      const trx1 = await conn1.transaction();
      try {
        const tx1NowResult = await trx1.raw('SELECT now()::text AS tx_now');
        const tx1NowText = String(tx1NowResult.rows[0].tx_now);

        // Advance wall clock past trx1's BEGIN timestamp
        await new Promise((resolve) => setTimeout(resolve, 25));

        // 4. Execute a real `return` transition on conn2 that starts AFTER trx1 and commits
        const returnSnapshotAt = nextMonotonicSnapshotIso();
        const returnResult = await applyEntraContactReturnWithDb(conn2, {
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          clientId: env.clientA,
          mappingId: env.mappingA,
          expectedMappingRevision: 1,
          expectedSiblingMappings: siblings,
          priorLink: {
            linkId: String(initialLink.link_id),
            contactNameId: contactAId,
            clientId: env.clientA,
            entraTenantId: env.entraTenantId,
            entraObjectId: objId,
            isActive: false,
            linkStatus: 'inactive',
          },
          user: syncUser,
          snapshotId: 'snap-mono-return',
          snapshotRevision: 'rev-mono-return',
          snapshotCollectedAt: returnSnapshotAt,
          snapshotComplete: true,
        });
        expect(returnResult.action).toBe('returned');
        const returnTransitionId = returnResult.transitionId;

        const returnVsTx1 = await db.raw(
          `SELECT (applied_at > ?::timestamptz) AS return_after_tx1_now, applied_at::text AS applied_at_text
           FROM entra_contact_link_transitions
           WHERE tenant = ? AND transition_id = ?`,
          [tx1NowText, env.tenantId, returnTransitionId]
        );
        expect(returnVsTx1.rows[0].return_after_tx1_now).toBe(true);

        // 5. Execute the transfer inside the earlier-started trx1 (reused via withTransaction)
        //    with deactivateSourceContact: false, then commit trx1.
        const transferSnapshotAt = nextMonotonicSnapshotIso();
        const transferResult = await executeEntraContactTransferWithDb(trx1, {
          tenantId: env.tenantId,
          managedTenantId: env.managedTenantId,
          fromClientId: env.clientA,
          fromContactNameId: contactAId,
          fromLinkId: String(initialLink.link_id),
          fromMappingId: env.mappingA,
          expectedFromMappingRevision: 1,
          deactivateSourceContact: false,
          toClientId: env.clientB,
          toMappingId: env.mappingB,
          expectedToMappingRevision: 1,
          expectedSiblingMappings: siblings,
          user: syncUser,
          snapshotId: 'snap-mono-transfer',
          snapshotRevision: 'rev-mono-transfer',
          snapshotCollectedAt: transferSnapshotAt,
          snapshotComplete: true,
        });
        await trx1.commit();

        expect(transferResult.action).toBe('transferred');
        if (transferResult.action !== 'transferred') {
          throw new Error('expected transferred');
        }
        expect(transferResult.sourceDeactivated).toBe(false);

        // 6. Assert transferRow.applied_at > returnRow.applied_at strictly in PostgreSQL
        const orderingCheck = await db.raw(
          `SELECT (t_tx.applied_at > t_ret.applied_at) AS transfer_strictly_after_return,
                  (t_tx.applied_at > ?::timestamptz) AS transfer_after_tx1_now
           FROM entra_contact_link_transitions t_tx
           JOIN entra_contact_link_transitions t_ret
             ON t_ret.tenant = t_tx.tenant
           WHERE t_tx.tenant = ?
             AND t_tx.transition_id = ?
             AND t_ret.transition_id = ?`,
          [tx1NowText, env.tenantId, transferResult.transitionId, returnTransitionId]
        );
        expect(orderingCheck.rows[0].transfer_strictly_after_return).toBe(true);
        expect(orderingCheck.rows[0].transfer_after_tx1_now).toBe(true);

        // Source contact stayed active locally with valid email, yet old-client invitation MUST reject with CONTACT_AUTHORITY_ENDED
        const sourceContactAfter = await db('contacts')
          .where({ tenant: env.tenantId, contact_name_id: contactAId })
          .first();
        expect(sourceContactAfter.is_inactive).toBe(false);
        expect(sourceContactAfter.email).toBe(email);

        await expect(
          inviteCoManagedSeatTechnician(db, {
            sponsorTenant: env.tenantId,
            arrangementId: env.arrangementAId,
            contactId: contactAId,
          })
        ).rejects.toMatchObject({
          name: 'CoManagedSeatInvitationError',
          code: 'CONTACT_AUTHORITY_ENDED',
        });

        // 7. Clock-skew / same-microsecond protection: seed an existing transition with a future applied_at
        //    and assert the next recorded transition still advances strictly beyond it.
        const futureTransitionId = randomUUID();
        await db('entra_contact_link_transitions').insert({
          tenant: env.tenantId,
          transition_id: futureTransitionId,
          link_id: String(initialLink.link_id),
          managed_tenant_id: env.managedTenantId,
          entra_tenant_id: env.entraTenantId,
          entra_object_id: objId,
          transition_kind: 'return',
          reason: 'clock_skew_fixture',
          to_client_id: env.clientA,
          to_contact_name_id: contactAId,
          applied_at: db.raw(`clock_timestamp() + interval '1 hour'`),
          created_at: db.raw(`clock_timestamp() + interval '1 hour'`),
        });

        const monotonicAfterFuture = await db.transaction(async (trx) =>
          recordEntraContactLinkTransition(trx, {
            tenantId: env.tenantId,
            linkId: String(initialLink.link_id),
            managedTenantId: env.managedTenantId,
            entraTenantId: env.entraTenantId,
            entraObjectId: objId,
            transitionKind: 'transfer',
            reason: 'ownership_transfer',
            fromClientId: env.clientA,
            fromContactNameId: contactAId,
            toClientId: env.clientB,
            toContactNameId: transferResult.toContactNameId,
            sourceDeactivated: false,
          })
        );

        const futureCompare = await db.raw(
          `SELECT (t_new.applied_at > t_fut.applied_at) AS strictly_greater,
                  (t_new.applied_at::text <> t_fut.applied_at::text) AS distinct_microseconds
           FROM entra_contact_link_transitions t_new
           JOIN entra_contact_link_transitions t_fut
             ON t_fut.tenant = t_new.tenant
           WHERE t_new.tenant = ?
             AND t_new.transition_id = ?
             AND t_fut.transition_id = ?`,
          [env.tenantId, monotonicAfterFuture.transitionId, futureTransitionId]
        );
        expect(futureCompare.rows[0].strictly_greater).toBe(true);
        expect(futureCompare.rows[0].distinct_microseconds).toBe(true);

        // Guard still observes the newer transfer as latest despite the future-dated return row!
        await expect(
          inviteCoManagedSeatTechnician(db, {
            sponsorTenant: env.tenantId,
            arrangementId: env.arrangementAId,
            contactId: contactAId,
          })
        ).rejects.toMatchObject({
          name: 'CoManagedSeatInvitationError',
          code: 'CONTACT_AUTHORITY_ENDED',
        });
      } catch (err) {
        await trx1.rollback().catch(() => undefined);
        throw err;
      }
    } finally {
      await conn1.destroy().catch(() => undefined);
      await conn2.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

  it('Turn-3 Gap 2 (durable legacy syncRunId replay beyond 25 JSON metadata markers): replaying R1 after >25 newer markers evict R1 from link metadata is a strict no-op for both seated and non-seat contacts across departure and exclusion, while a fresh syncRunId revokes Seat 2', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 6,
      clientASeats: 6,
      clientADeactivateExcluded: true,
    });

    const keepObjId = `obj-evict-keep-${randomUUID().slice(0, 6)}`;
    const depSeatObjId = `obj-evict-dep-seat-${randomUUID().slice(0, 6)}`;
    const depNoSeatObjId = `obj-evict-dep-noseat-${randomUUID().slice(0, 6)}`;
    const exclSeatObjId = `obj-evict-excl-seat-${randomUUID().slice(0, 6)}`;
    const exclNoSeatObjId = `obj-evict-excl-noseat-${randomUUID().slice(0, 6)}`;

    const keepEmail = `evict.keep.${randomUUID().slice(0, 6)}@shared.test`;
    const depSeatEmail1 = `evict.dep.seat1.${randomUUID().slice(0, 6)}@shared.test`;
    const depNoSeatEmail = `evict.dep.noseat.${randomUUID().slice(0, 6)}@shared.test`;
    const exclSeatEmail1 = `evict.excl.seat1.${randomUUID().slice(0, 6)}@shared.test`;
    const exclNoSeatEmail = `evict.excl.noseat.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Join all 5 users into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, depSeatObjId, depSeatEmail1, { displayName: 'Dep Seated' }),
            buildSnapshotUser(env.entraTenantId, depNoSeatObjId, depNoSeatEmail, { displayName: 'Dep Unseated' }),
            buildSnapshotUser(env.entraTenantId, exclSeatObjId, exclSeatEmail1, { displayName: 'Excl Seated' }),
            buildSnapshotUser(env.entraTenantId, exclNoSeatObjId, exclNoSeatEmail, { displayName: 'Excl Unseated' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [keepObjId, depSeatObjId, depNoSeatObjId, exclSeatObjId, exclNoSeatObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const getContactId = async (objId: string) =>
      String(
        (await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: objId }).first())
          .contact_name_id
      );

    const depSeatContactId = await getContactId(depSeatObjId);
    const depNoSeatContactId = await getContactId(depNoSeatObjId);
    const exclSeatContactId = await getContactId(exclSeatObjId);
    const exclNoSeatContactId = await getContactId(exclNoSeatObjId);

    // 2. Grant Seat 1 ONLY to depSeat and exclSeat; depNoSeat and exclNoSeat hold ZERO seats at R1
    const depSeat1 = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: depSeatContactId,
        })
      ).token,
      password: 'StrongPassword!123',
    });
    const exclSeat1 = await acceptCoManagedSeatInvitation(db, {
      token: (
        await inviteCoManagedSeatTechnician(db, {
          sponsorTenant: env.tenantId,
          arrangementId: env.arrangementAId,
          contactId: exclSeatContactId,
        })
      ).token,
      password: 'StrongPassword!123',
    });

    // 3. Run legacy departure (R1Dep) & exclusion (R1Excl) — also exercise a non-UUID syncRunId on unseated exclusion
    const runR1Dep = randomUUID();
    const runR1ExclSeated = randomUUID();
    const runR1ExclUnseatedNonUuid = `non-uuid-legacy-run-${randomUUID().slice(0, 8)}`;

    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [
          { entraTenantId: env.entraTenantId, entraObjectId: depSeatObjId },
          { entraTenantId: env.entraTenantId, entraObjectId: depNoSeatObjId },
        ],
        { syncRunId: runR1Dep }
      )
    ).toBe(2);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclSeatObjId }],
        { syncRunId: runR1ExclSeated }
      )
    ).toBe(1);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclNoSeatObjId }],
        { syncRunId: runR1ExclUnseatedNonUuid }
      )
    ).toBe(1);

    // Drain Seat 1 revocations (only the 2 seated contacts have ledger rows; unseated contacts have 0 ledger rows)
    const drain1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain1).toMatchObject({ processed: 2, completed: 2, failed: 0 });
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: depSeat1.assignment_id })
          .first()
      ).state
    ).toBe('revoked');
    expect(
      (
        await db('co_managed_seat_assignments')
          .where({ tenant: env.tenantId, assignment_id: exclSeat1.assignment_id })
          .first()
      ).state
    ).toBe('revoked');
    expect(
      await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: depNoSeatObjId,
      })
    ).toHaveLength(0);
    expect(
      await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: exclNoSeatObjId,
      })
    ).toHaveLength(0);

    // 4. Return all 4 contacts via real directory sync
    const depSeatEmail2 = `evict.dep.seat2.${randomUUID().slice(0, 6)}@shared.test`;
    const exclSeatEmail2 = `evict.excl.seat2.${randomUUID().slice(0, 6)}@shared.test`;
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, depSeatObjId, depSeatEmail2, { displayName: 'Dep Seated' }),
            buildSnapshotUser(env.entraTenantId, depNoSeatObjId, depNoSeatEmail, { displayName: 'Dep Unseated' }),
            buildSnapshotUser(env.entraTenantId, exclSeatObjId, exclSeatEmail2, { displayName: 'Excl Seated' }),
            buildSnapshotUser(env.entraTenantId, exclNoSeatObjId, exclNoSeatEmail, { displayName: 'Excl Unseated' }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [keepObjId, depSeatObjId, depNoSeatObjId, exclSeatObjId, exclNoSeatObjId],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    // 5. Grant active Seat 2 to ALL 4 returned contacts
    const grantSeat = async (contactId: string) =>
      acceptCoManagedSeatInvitation(db, {
        token: (
          await inviteCoManagedSeatTechnician(db, {
            sponsorTenant: env.tenantId,
            arrangementId: env.arrangementAId,
            contactId,
          })
        ).token,
        password: 'StrongPassword!123',
      });

    const depSeat2 = await grantSeat(depSeatContactId);
    const depNoSeat2 = await grantSeat(depNoSeatContactId);
    const exclSeat2 = await grantSeat(exclSeatContactId);
    const exclNoSeat2 = await grantSeat(exclNoSeatContactId);

    // 6. Evict R1 from entra_contact_links.metadata.legacyInactivationReplayKeys using 30 newer markers
    //    (exceeding the 25-entry cap) and explicitly assert R1 is absent from link metadata on all 4 links.
    const newerMarkers = Array.from({ length: 30 }, (_, i) => `newer-evicting-marker-${i + 1}`).slice(-25);
    const subjects = [
      { objId: depSeatObjId, contactId: depSeatContactId, seat2Id: depSeat2.assignment_id, runId: runR1Dep, kind: 'departure' as const },
      { objId: depNoSeatObjId, contactId: depNoSeatContactId, seat2Id: depNoSeat2.assignment_id, runId: runR1Dep, kind: 'departure' as const },
      { objId: exclSeatObjId, contactId: exclSeatContactId, seat2Id: exclSeat2.assignment_id, runId: runR1ExclSeated, kind: 'exclusion' as const },
      { objId: exclNoSeatObjId, contactId: exclNoSeatContactId, seat2Id: exclNoSeat2.assignment_id, runId: runR1ExclUnseatedNonUuid, kind: 'exclusion' as const },
    ];

    const beforeReplayCounts = new Map<string, { effects: number; transitions: number }>();
    for (const item of subjects) {
      const linkRow = await db('entra_contact_links')
        .where({ tenant: env.tenantId, entra_object_id: item.objId })
        .first();
      const existingMeta =
        linkRow.metadata && typeof linkRow.metadata === 'object' ? linkRow.metadata : {};
      await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: linkRow.link_id })
        .update({
          metadata: db.raw('?::jsonb', [
            JSON.stringify({
              ...existingMeta,
              legacyInactivationReplayKeys: newerMarkers,
            }),
          ]),
        });

      const updatedLink = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: linkRow.link_id })
        .first();
      const keys = updatedLink.metadata?.legacyInactivationReplayKeys as string[];
      expect(keys).toHaveLength(25);
      expect(keys.some((k) => k.includes(item.runId))).toBe(false);

      const effectsBefore = await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: item.objId,
      });
      const transitionsBefore = await db('entra_contact_link_transitions').where({
        tenant: env.tenantId,
        entra_object_id: item.objId,
      });
      beforeReplayCounts.set(item.objId, {
        effects: effectsBefore.length,
        transitions: transitionsBefore.length,
      });
    }

    // 7. Replay original R1 syncRunIds AFTER eviction -> MUST be a strict no-op (return 0) across all 4!
    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [
          { entraTenantId: env.entraTenantId, entraObjectId: depSeatObjId },
          { entraTenantId: env.entraTenantId, entraObjectId: depNoSeatObjId },
        ],
        { syncRunId: runR1Dep }
      )
    ).toBe(0);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclSeatObjId }],
        { syncRunId: runR1ExclSeated }
      )
    ).toBe(0);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclNoSeatObjId }],
        { syncRunId: runR1ExclUnseatedNonUuid }
      )
    ).toBe(0);

    for (const item of subjects) {
      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: item.contactId }).first())
          .is_inactive
      ).toBe(false);
      expect(
        (await db('entra_contact_links').where({ tenant: env.tenantId, entra_object_id: item.objId }).first())
          .is_active
      ).toBe(true);
      expect(
        (
          await db('co_managed_seat_assignments')
            .where({ tenant: env.tenantId, assignment_id: item.seat2Id })
            .first()
        ).state
      ).toBe('active');
      const expected = beforeReplayCounts.get(item.objId)!;
      expect(
        await db('entra_transition_pending_effects').where({
          tenant: env.tenantId,
          entra_object_id: item.objId,
        })
      ).toHaveLength(expected.effects);
      expect(
        await db('entra_contact_link_transitions').where({
          tenant: env.tenantId,
          entra_object_id: item.objId,
        })
      ).toHaveLength(expected.transitions);
    }

    // 8. Genuinely fresh syncRunIds (R_new) MUST return 1 per identity, deactivate contacts, and revoke Seat 2!
    const runNewDep = randomUUID();
    const runNewExcl = randomUUID();
    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [
          { entraTenantId: env.entraTenantId, entraObjectId: depSeatObjId },
          { entraTenantId: env.entraTenantId, entraObjectId: depNoSeatObjId },
        ],
        { syncRunId: runNewDep }
      )
    ).toBe(2);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [
          { entraTenantId: env.entraTenantId, entraObjectId: exclSeatObjId },
          { entraTenantId: env.entraTenantId, entraObjectId: exclNoSeatObjId },
        ],
        { syncRunId: runNewExcl }
      )
    ).toBe(2);

    const drain2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain2).toMatchObject({ processed: 4, completed: 4, failed: 0 });

    for (const item of subjects) {
      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: item.contactId }).first())
          .is_inactive
      ).toBe(true);
      expect(
        (
          await db('co_managed_seat_assignments')
            .where({ tenant: env.tenantId, assignment_id: item.seat2Id })
            .first()
        ).state
      ).toBe('revoked');
    }
  }, HOOK_TIMEOUT);

  it('Turn-4 Audit Fix (session DateStyle/TimeZone-independent monotonic transition timestamps): recordEntraContactLinkTransition under SQL, DMY and Europe/Dublin preserves exact +1 microsecond UTC monotonicity on summer IST instants and keeps transferred-away Client A invitation admission blocked', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 2,
      clientASeats: 2,
      clientADeactivateExcluded: false,
    });

    const objId = `obj-tz-dublin-${randomUUID().slice(0, 6)}`;
    const email = `tz.dublin.${randomUUID().slice(0, 6)}@shared.test`;
    const contactAId = await seedReplacementContact(
      env.tenantId,
      env.clientA,
      email,
      'Dublin Summer Contact'
    );
    const contactBId = await seedReplacementContact(
      env.tenantId,
      env.clientB,
      `dest.${email}`,
      'Dublin Dest Contact'
    );

    // Active link is now on Client B while Client A source contact remains locally active.
    const linkId = randomUUID();
    await db('entra_contact_links').insert({
      tenant: env.tenantId,
      link_id: linkId,
      client_id: env.clientB,
      contact_name_id: contactBId,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: objId,
      is_active: true,
      link_status: 'active',
    });

    // Future northern-hemisphere summer instant (July 5, day != month so DMY is exercised)
    // guaranteed > clock_timestamp() so MAX(applied_at) + interval '1 microsecond' wins
    // GREATEST(...) and would render with the ambiguous "IST" abbreviation under
    // DateStyle = 'SQL, DMY' + TimeZone = 'Europe/Dublin'.
    const futureSummerYear = new Date().getUTCFullYear() + 1;
    const futureSummerUtcIso = `${futureSummerYear}-07-05T12:00:00.000000Z`;
    const returnTransitionId = randomUUID();
    await db('entra_contact_link_transitions').insert({
      tenant: env.tenantId,
      transition_id: returnTransitionId,
      link_id: linkId,
      managed_tenant_id: env.managedTenantId,
      entra_tenant_id: env.entraTenantId,
      entra_object_id: objId,
      transition_kind: 'return',
      reason: 'summer_ist_fixture',
      to_client_id: env.clientA,
      to_contact_name_id: contactAId,
      applied_at: db.raw('?::timestamptz', [futureSummerUtcIso]),
      created_at: db.raw('?::timestamptz', [futureSummerUtcIso]),
    });

    // Record a subsequent transfer away from Client A -> Client B under SQL, DMY + Europe/Dublin.
    const { transferTransitionId, dublinRenderedText } = await db.transaction(async (trx) => {
      await trx.raw(`SET LOCAL DateStyle = 'SQL, DMY'`);
      await trx.raw(`SET LOCAL TimeZone = 'Europe/Dublin'`);

      const rendered = await trx.raw(
        `SELECT applied_at::text AS rendered
         FROM entra_contact_link_transitions
         WHERE tenant = ? AND transition_id = ?`,
        [env.tenantId, returnTransitionId]
      );

      const transfer = await recordEntraContactLinkTransition(trx, {
        tenantId: env.tenantId,
        linkId,
        managedTenantId: env.managedTenantId,
        entraTenantId: env.entraTenantId,
        entraObjectId: objId,
        transitionKind: 'transfer',
        reason: 'ownership_transfer',
        fromClientId: env.clientA,
        fromContactNameId: contactAId,
        toClientId: env.clientB,
        toContactNameId: contactBId,
        sourceDeactivated: false,
      });

      return {
        transferTransitionId: transfer.transitionId,
        dublinRenderedText: String(rendered.rows[0]?.rendered ?? ''),
      };
    });

    // Confirm the fixture genuinely exercised DMY (05/07/...) and Europe/Dublin summer IST.
    expect(dublinRenderedText).toBe(`05/07/${futureSummerYear} 13:00:00 IST`);

    // Assert exact +1 microsecond monotonicity and created_at = applied_at in PostgreSQL.
    const transferCompare = await db.raw(
      `SELECT (t_tx.applied_at > t_ret.applied_at) AS strictly_greater,
              (t_tx.applied_at = t_ret.applied_at + interval '1 microsecond') AS exact_plus_1us,
              (t_tx.created_at = t_tx.applied_at) AS created_equals_applied
       FROM entra_contact_link_transitions t_ret
       JOIN entra_contact_link_transitions t_tx
         ON t_tx.tenant = t_ret.tenant
       WHERE t_ret.tenant = ?
         AND t_ret.transition_id = ?
         AND t_tx.transition_id = ?`,
      [env.tenantId, returnTransitionId, transferTransitionId]
    );
    expect(transferCompare.rows[0]).toMatchObject({
      strictly_greater: true,
      exact_plus_1us: true,
      created_equals_applied: true,
    });

    // Source contact stayed active locally, yet Client A invitation MUST reject with
    // CoManagedSeatInvitationError(code: 'CONTACT_AUTHORITY_ENDED') because
    // ORDER BY applied_at DESC sees the transfer as latest.
    const sourceContact = await db('contacts')
      .where({ tenant: env.tenantId, contact_name_id: contactAId })
      .first();
    expect(sourceContact.is_inactive).toBe(false);

    const inviteError = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: contactAId,
    }).catch((err: unknown) => err);
    expect(inviteError).toBeInstanceOf(CoManagedSeatInvitationError);
    expect(inviteError).toMatchObject({
      name: 'CoManagedSeatInvitationError',
      code: 'CONTACT_AUTHORITY_ENDED',
    });

    // Record another consecutive transition under the same SQL, DMY + Europe/Dublin settings
    // and verify strict +1 microsecond advancement again.
    const consecutive = await db.transaction(async (trx) => {
      await trx.raw(`SET LOCAL DateStyle = 'SQL, DMY'`);
      await trx.raw(`SET LOCAL TimeZone = 'Europe/Dublin'`);

      return recordEntraContactLinkTransition(trx, {
        tenantId: env.tenantId,
        linkId,
        managedTenantId: env.managedTenantId,
        entraTenantId: env.entraTenantId,
        entraObjectId: objId,
        transitionKind: 'transfer',
        reason: 'consecutive_monotonic_check',
        fromClientId: env.clientA,
        fromContactNameId: contactAId,
        toClientId: env.clientB,
        toContactNameId: contactBId,
        sourceDeactivated: false,
      });
    });

    const consecutiveCompare = await db.raw(
      `SELECT (t_tx2.applied_at > t_tx.applied_at) AS strictly_greater,
              (t_tx2.applied_at = t_tx.applied_at + interval '1 microsecond') AS exact_plus_1us,
              (t_tx2.created_at = t_tx2.applied_at) AS created_equals_applied
       FROM entra_contact_link_transitions t_tx
       JOIN entra_contact_link_transitions t_tx2
         ON t_tx2.tenant = t_tx.tenant
       WHERE t_tx.tenant = ?
         AND t_tx.transition_id = ?
         AND t_tx2.transition_id = ?`,
      [env.tenantId, transferTransitionId, consecutive.transitionId]
    );
    expect(consecutiveCompare.rows[0]).toMatchObject({
      strictly_greater: true,
      exact_plus_1us: true,
      created_equals_applied: true,
    });

    // Verify current-clock (non-future) round-trip stability under SQL, DMY + Europe/Dublin
    // for an independent contact identity with no prior transitions.
    const currentClockObjId = `obj-tz-now-${randomUUID().slice(0, 6)}`;
    const currentClockContactAId = await seedReplacementContact(
      env.tenantId,
      env.clientA,
      `tz.now.a.${randomUUID().slice(0, 6)}@shared.test`,
      'Dublin Now Contact A'
    );
    const currentClockContactBId = await seedReplacementContact(
      env.tenantId,
      env.clientB,
      `tz.now.b.${randomUUID().slice(0, 6)}@shared.test`,
      'Dublin Now Contact B'
    );
    const currentClockResult = await db.transaction(async (trx) => {
      await trx.raw(`SET LOCAL DateStyle = 'SQL, DMY'`);
      await trx.raw(`SET LOCAL TimeZone = 'Europe/Dublin'`);

      const beforeClock = await trx.raw(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts`
      );
      const first = await recordEntraContactLinkTransition(trx, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        entraTenantId: env.entraTenantId,
        entraObjectId: currentClockObjId,
        transitionKind: 'return',
        reason: 'current_clock_check',
        toClientId: env.clientA,
        toContactNameId: currentClockContactAId,
      });
      const second = await recordEntraContactLinkTransition(trx, {
        tenantId: env.tenantId,
        managedTenantId: env.managedTenantId,
        entraTenantId: env.entraTenantId,
        entraObjectId: currentClockObjId,
        transitionKind: 'transfer',
        reason: 'current_clock_transfer',
        fromClientId: env.clientA,
        fromContactNameId: currentClockContactAId,
        toClientId: env.clientB,
        toContactNameId: currentClockContactBId,
        sourceDeactivated: false,
      });
      const afterClock = await trx.raw(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts`
      );
      return {
        beforeTs: String(beforeClock.rows[0].ts),
        afterTs: String(afterClock.rows[0].ts),
        firstId: first.transitionId,
        secondId: second.transitionId,
      };
    });

    const currentClockCompare = await db.raw(
      `SELECT (t1.applied_at >= ?::timestamptz AND t1.applied_at <= ?::timestamptz) AS t1_within_clock_window,
              (t2.applied_at > t1.applied_at) AS t2_strictly_after_t1,
              (t2.applied_at <= ?::timestamptz + interval '1 millisecond') AS t2_within_clock_window,
              (t1.created_at = t1.applied_at) AS t1_created_equals_applied,
              (t2.created_at = t2.applied_at) AS t2_created_equals_applied
       FROM entra_contact_link_transitions t1
       JOIN entra_contact_link_transitions t2
         ON t2.tenant = t1.tenant
       WHERE t1.tenant = ?
         AND t1.transition_id = ?
         AND t2.transition_id = ?`,
      [
        currentClockResult.beforeTs,
        currentClockResult.afterTs,
        currentClockResult.afterTs,
        env.tenantId,
        currentClockResult.firstId,
        currentClockResult.secondId,
      ]
    );
    expect(currentClockCompare.rows[0]).toMatchObject({
      t1_within_clock_window: true,
      t2_strictly_after_t1: true,
      t2_within_clock_window: true,
      t1_created_equals_applied: true,
      t2_created_equals_applied: true,
    });
  }, HOOK_TIMEOUT);

  it('S11 Repair (non-UUID syncRunId on seated contacts): markDisabledEntraUsersInactive and markExcludedEntraUsersInactive persist sync_run_id = NULL with deterministic dedupe_key without 22P02, drain active seats and pending invitations, ignore evicted-marker replays, and revoke Seat 2 on fresh non-UUID runs', async () => {
    const env = await seedSharedDirectoryWithSeats({
      poolCapacity: 6,
      clientASeats: 6,
      clientADeactivateExcluded: true,
    });

    const keepObjId = `obj-nonuuid-keep-${randomUUID().slice(0, 6)}`;
    const depActiveObjId = `obj-nonuuid-dep-active-${randomUUID().slice(0, 6)}`;
    const depInvitedObjId = `obj-nonuuid-dep-invited-${randomUUID().slice(0, 6)}`;
    const exclActiveObjId = `obj-nonuuid-excl-active-${randomUUID().slice(0, 6)}`;
    const exclInvitedObjId = `obj-nonuuid-excl-invited-${randomUUID().slice(0, 6)}`;

    const keepEmail = `nonuuid.keep.${randomUUID().slice(0, 6)}@shared.test`;
    const depActiveEmail1 = `nonuuid.dep.active1.${randomUUID().slice(0, 6)}@shared.test`;
    const depInvitedEmail1 = `nonuuid.dep.invited1.${randomUUID().slice(0, 6)}@shared.test`;
    const exclActiveEmail1 = `nonuuid.excl.active1.${randomUUID().slice(0, 6)}@shared.test`;
    const exclInvitedEmail1 = `nonuuid.excl.invited1.${randomUUID().slice(0, 6)}@shared.test`;

    // 1. Join all 5 users into Client A
    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, depActiveObjId, depActiveEmail1, {
              displayName: 'Dep Active NonUuid',
            }),
            buildSnapshotUser(env.entraTenantId, depInvitedObjId, depInvitedEmail1, {
              displayName: 'Dep Invited NonUuid',
            }),
            buildSnapshotUser(env.entraTenantId, exclActiveObjId, exclActiveEmail1, {
              displayName: 'Excl Active NonUuid',
            }),
            buildSnapshotUser(env.entraTenantId, exclInvitedObjId, exclInvitedEmail1, {
              displayName: 'Excl Invited NonUuid',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [
                  keepObjId,
                  depActiveObjId,
                  depInvitedObjId,
                  exclActiveObjId,
                  exclInvitedObjId,
                ],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const getContactId = async (objId: string) =>
      String(
        (
          await db('entra_contact_links')
            .where({ tenant: env.tenantId, entra_object_id: objId })
            .first()
        ).contact_name_id
      );

    const depActiveContactId = await getContactId(depActiveObjId);
    const depInvitedContactId = await getContactId(depInvitedObjId);
    const exclActiveContactId = await getContactId(exclActiveObjId);
    const exclInvitedContactId = await getContactId(exclInvitedObjId);

    // 2. Grant Seat 1: active seats (with live sessions) + pending invitations
    const depActiveInvite1 = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: depActiveContactId,
    });
    const depActiveSeat1 = await acceptCoManagedSeatInvitation(db, {
      token: depActiveInvite1.token,
      password: 'StrongPassword!123',
    });
    await seedActiveSession(env.tenantId, depActiveSeat1.user_id);

    const depPendingInvite1 = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: depInvitedContactId,
    });

    const exclActiveInvite1 = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: exclActiveContactId,
    });
    const exclActiveSeat1 = await acceptCoManagedSeatInvitation(db, {
      token: exclActiveInvite1.token,
      password: 'StrongPassword!123',
    });
    await seedActiveSession(env.tenantId, exclActiveSeat1.user_id);

    const exclPendingInvite1 = await inviteCoManagedSeatTechnician(db, {
      sponsorTenant: env.tenantId,
      arrangementId: env.arrangementAId,
      contactId: exclInvitedContactId,
    });

    // Confirm active seats authorize ticket reads BEFORE inactivation
    for (const userId of [depActiveSeat1.user_id, exclActiveSeat1.user_id]) {
      const beforeAuth = await authorizeFreshRequest(env.tenantId, userId);
      expect(isCoManagedSeatSubject(beforeAuth.subject)).toBe(true);
      const allowed = await beforeAuth.decide('ticket', 'read', {
        id: randomUUID(),
        clientId: env.clientA,
        boardId: env.boardA,
      });
      expect(allowed.allowed).toBe(true);
    }

    // 3. Call both legacy handlers with non-UUID syncRunId values on seated contacts (must NOT throw 22P02)
    const runDepActive1 = `legacy-nonuuid-dep-active-${randomUUID().slice(0, 8)}`;
    const runDepInvited1 = `legacy-nonuuid-dep-invited-${randomUUID().slice(0, 8)}`;
    const runExclActive1 = `legacy-nonuuid-excl-active-${randomUUID().slice(0, 8)}`;
    const runExclInvited1 = `legacy-nonuuid-excl-invited-${randomUUID().slice(0, 8)}`;

    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: depActiveObjId }],
        { syncRunId: runDepActive1 }
      )
    ).toBe(1);
    expect(
      await markDisabledEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: depInvitedObjId }],
        { syncRunId: runDepInvited1 }
      )
    ).toBe(1);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclActiveObjId }],
        { syncRunId: runExclActive1 }
      )
    ).toBe(1);
    expect(
      await markExcludedEntraUsersInactive(
        env.tenantId,
        env.clientA,
        [{ entraTenantId: env.entraTenantId, entraObjectId: exclInvitedObjId }],
        { syncRunId: runExclInvited1 }
      )
    ).toBe(1);

    const run1Subjects = [
      {
        objId: depActiveObjId,
        contactId: depActiveContactId,
        runId: runDepActive1,
        transitionKind: 'departure' as const,
        handler: markDisabledEntraUsersInactive,
      },
      {
        objId: depInvitedObjId,
        contactId: depInvitedContactId,
        runId: runDepInvited1,
        transitionKind: 'departure' as const,
        handler: markDisabledEntraUsersInactive,
      },
      {
        objId: exclActiveObjId,
        contactId: exclActiveContactId,
        runId: runExclActive1,
        transitionKind: 'exclusion' as const,
        handler: markExcludedEntraUsersInactive,
      },
      {
        objId: exclInvitedObjId,
        contactId: exclInvitedContactId,
        runId: runExclInvited1,
        transitionKind: 'exclusion' as const,
        handler: markExcludedEntraUsersInactive,
      },
    ];

    // Verify block-phase pending effects persisted with sync_run_id === null and deterministic dedupe_key
    for (const item of run1Subjects) {
      const effects = await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: item.objId,
      });
      expect(effects).toHaveLength(1);
      expect(effects[0].phase).toBe('block');
      expect(effects[0].effect_type).toBe(ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE);
      expect(effects[0].sync_run_id).toBeNull();
      expect(effects[0].dedupe_key).toBe(
        `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:legacy_sync_run:${item.runId}:${item.transitionKind}:${env.entraTenantId.toLowerCase()}:${item.objId.toLowerCase()}:${env.clientA}:${item.contactId}`
      );
    }

    // 4. Drain persisted block-phase effects -> revokes active seats, withdraws invitations, denies auth
    const drain1 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain1).toMatchObject({ processed: 4, completed: 4, failed: 0 });

    for (const activeSeat of [depActiveSeat1, exclActiveSeat1]) {
      const assignmentRow = await db('co_managed_seat_assignments')
        .where({ tenant: env.tenantId, assignment_id: activeSeat.assignment_id })
        .first();
      expect(assignmentRow.state).toBe('revoked');

      const sessionsAfter = await db('sessions').where({
        tenant: env.tenantId,
        user_id: activeSeat.user_id,
      });
      expect(sessionsAfter).toHaveLength(1);
      expect(sessionsAfter[0].revoked_at).not.toBeNull();

      const authAfter = await authorizeFreshRequest(env.tenantId, activeSeat.user_id);
      expect(coManagedSeatAuthority(authAfter.subject)).toEqual({ scope: null });
      const decision = await authAfter.decide('ticket', 'read', {
        id: randomUUID(),
        clientId: env.clientA,
        boardId: env.boardA,
      });
      expect(decision.allowed).toBe(false);
      expect(closedBySeatResolver(decision)).toBe(true);
    }

    for (const pendingInvite of [depPendingInvite1, exclPendingInvite1]) {
      const assignmentRow = await db('co_managed_seat_assignments')
        .where({ tenant: env.tenantId, assignment_id: pendingInvite.assignment_id })
        .first();
      expect(assignmentRow.state).toBe('revoked');

      await expect(
        acceptCoManagedSeatInvitation(db, {
          token: pendingInvite.token,
          password: 'StrongPassword!123',
        })
      ).rejects.toMatchObject({ code: 'INVITATION_REVOKED' });
    }

    // 5. Return all 4 contacts via directory sync and grant new live active seats (Seat 2)
    const depActiveEmail2 = `nonuuid.dep.active2.${randomUUID().slice(0, 6)}@shared.test`;
    const depInvitedEmail2 = `nonuuid.dep.invited2.${randomUUID().slice(0, 6)}@shared.test`;
    const exclActiveEmail2 = `nonuuid.excl.active2.${randomUUID().slice(0, 6)}@shared.test`;
    const exclInvitedEmail2 = `nonuuid.excl.invited2.${randomUUID().slice(0, 6)}@shared.test`;

    await runManagedDirectorySyncWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
      collectSnapshot: async () =>
        buildSnapshot(
          env.managedTenantId,
          env.entraTenantId,
          [
            buildSnapshotUser(env.entraTenantId, keepObjId, keepEmail),
            buildSnapshotUser(env.entraTenantId, depActiveObjId, depActiveEmail2, {
              displayName: 'Dep Active NonUuid',
            }),
            buildSnapshotUser(env.entraTenantId, depInvitedObjId, depInvitedEmail2, {
              displayName: 'Dep Invited NonUuid',
            }),
            buildSnapshotUser(env.entraTenantId, exclActiveObjId, exclActiveEmail2, {
              displayName: 'Excl Active NonUuid',
            }),
            buildSnapshotUser(env.entraTenantId, exclInvitedObjId, exclInvitedEmail2, {
              displayName: 'Excl Invited NonUuid',
            }),
          ],
          {
            groupMemberships: {
              'grp-a': {
                status: 'known',
                groupId: 'grp-a',
                memberObjectIds: [
                  keepObjId,
                  depActiveObjId,
                  depInvitedObjId,
                  exclActiveObjId,
                  exclInvitedObjId,
                ],
                pages: 1,
              },
              'grp-b': { status: 'known', groupId: 'grp-b', memberObjectIds: [], pages: 1 },
            },
          }
        ),
    });

    const grantActiveSeat = async (contactId: string) =>
      acceptCoManagedSeatInvitation(db, {
        token: (
          await inviteCoManagedSeatTechnician(db, {
            sponsorTenant: env.tenantId,
            arrangementId: env.arrangementAId,
            contactId,
          })
        ).token,
        password: 'StrongPassword!123',
      });

    const seat2ByObjId = new Map<string, Awaited<ReturnType<typeof grantActiveSeat>>>();
    for (const item of run1Subjects) {
      seat2ByObjId.set(item.objId, await grantActiveSeat(item.contactId));
    }

    // 6. Overwrite legacyInactivationReplayKeys with 25 newer markers, evicting the R1 non-UUID marker
    const evictingMarkers = Array.from({ length: 25 }, (_, i) => `evicting-nonuuid-marker-${i + 1}`);
    const countsBeforeReplay = new Map<string, { effects: number; transitions: number }>();

    for (const item of run1Subjects) {
      const linkRow = await db('entra_contact_links')
        .where({ tenant: env.tenantId, entra_object_id: item.objId })
        .first();
      const existingMeta =
        linkRow.metadata && typeof linkRow.metadata === 'object' ? linkRow.metadata : {};
      await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: linkRow.link_id })
        .update({
          metadata: db.raw('?::jsonb', [
            JSON.stringify({
              ...existingMeta,
              legacyInactivationReplayKeys: evictingMarkers,
            }),
          ]),
        });

      const updatedLink = await db('entra_contact_links')
        .where({ tenant: env.tenantId, link_id: linkRow.link_id })
        .first();
      const keys = updatedLink.metadata?.legacyInactivationReplayKeys as string[];
      expect(keys).toHaveLength(25);
      expect(keys.some((k) => k.includes(item.runId))).toBe(false);

      const effectsBefore = await db('entra_transition_pending_effects').where({
        tenant: env.tenantId,
        entra_object_id: item.objId,
      });
      const transitionsBefore = await db('entra_contact_link_transitions').where({
        tenant: env.tenantId,
        entra_object_id: item.objId,
      });
      countsBeforeReplay.set(item.objId, {
        effects: effectsBefore.length,
        transitions: transitionsBefore.length,
      });
    }

    // 7. Replaying exact same non-UUID syncRunIds after marker eviction MUST return 0 and change nothing
    for (const item of run1Subjects) {
      expect(
        await item.handler(
          env.tenantId,
          env.clientA,
          [{ entraTenantId: env.entraTenantId, entraObjectId: item.objId }],
          { syncRunId: item.runId }
        )
      ).toBe(0);

      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: item.contactId }).first())
          .is_inactive
      ).toBe(false);
      expect(
        (
          await db('entra_contact_links')
            .where({ tenant: env.tenantId, entra_object_id: item.objId })
            .first()
        ).is_active
      ).toBe(true);
      expect(
        (
          await db('co_managed_seat_assignments')
            .where({
              tenant: env.tenantId,
              assignment_id: seat2ByObjId.get(item.objId)!.assignment_id,
            })
            .first()
        ).state
      ).toBe('active');

      const expectedCounts = countsBeforeReplay.get(item.objId)!;
      expect(
        await db('entra_transition_pending_effects').where({
          tenant: env.tenantId,
          entra_object_id: item.objId,
        })
      ).toHaveLength(expectedCounts.effects);
      expect(
        await db('entra_contact_link_transitions').where({
          tenant: env.tenantId,
          entra_object_id: item.objId,
        })
      ).toHaveLength(expectedCounts.transitions);
    }

    // 8. Calling handlers with fresh non-UUID syncRunIds MUST succeed (1), persist sync_run_id: null,
    //    and revoke Seat 2 upon drain.
    const freshRuns = new Map<string, string>();
    for (const item of run1Subjects) {
      const freshRunId = `legacy-nonuuid-fresh-${item.transitionKind}-${randomUUID().slice(0, 8)}`;
      freshRuns.set(item.objId, freshRunId);
      expect(
        await item.handler(
          env.tenantId,
          env.clientA,
          [{ entraTenantId: env.entraTenantId, entraObjectId: item.objId }],
          { syncRunId: freshRunId }
        )
      ).toBe(1);

      const expectedFreshDedupeKey = `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:legacy_sync_run:${freshRunId}:${item.transitionKind}:${env.entraTenantId.toLowerCase()}:${item.objId.toLowerCase()}:${env.clientA}:${item.contactId}`;
      const freshEffect = await db('entra_transition_pending_effects')
        .where({ tenant: env.tenantId, dedupe_key: expectedFreshDedupeKey })
        .first();
      expect(freshEffect).toBeDefined();
      expect(freshEffect.phase).toBe('block');
      expect(freshEffect.sync_run_id).toBeNull();
      expect(freshEffect.status).toBe('pending');
    }

    const drain2 = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: env.tenantId,
      managedTenantId: env.managedTenantId,
    });
    expect(drain2).toMatchObject({ processed: 4, completed: 4, failed: 0 });

    for (const item of run1Subjects) {
      const seat2 = seat2ByObjId.get(item.objId)!;
      expect(
        (await db('contacts').where({ tenant: env.tenantId, contact_name_id: item.contactId }).first())
          .is_inactive
      ).toBe(true);
      expect(
        (
          await db('co_managed_seat_assignments')
            .where({ tenant: env.tenantId, assignment_id: seat2.assignment_id })
            .first()
        ).state
      ).toBe('revoked');

      const authAfterSeat2 = await authorizeFreshRequest(env.tenantId, seat2.user_id);
      expect(coManagedSeatAuthority(authAfterSeat2.subject)).toEqual({ scope: null });
      const deniedSeat2 = await authAfterSeat2.decide('ticket', 'read', {
        id: randomUUID(),
        clientId: env.clientA,
        boardId: env.boardA,
      });
      expect(deniedSeat2.allowed).toBe(false);
      expect(closedBySeatResolver(deniedSeat2)).toBe(true);
    }
  }, HOOK_TIMEOUT);
});
