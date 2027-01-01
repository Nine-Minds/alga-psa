/**
 * Boards a live co-management relationship depends on, on real Postgres, through the real
 * counters, capability gate and board actions.
 *
 * A customer board shared with the MSP, and the MSP board a customer workspace escalates to,
 * cannot be deactivated or deleted, whatever the `co-managed` capability answers: the rows
 * that make them dependencies outlive the rollout state.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { coManagedParticipants } from '@alga-psa/co-managed/capability';
import { registerCapabilityParticipation, serves } from '@alga-psa/core/capability';
import { snapshotCapabilityRegistry } from '../../../../packages/core/src/capability/testing';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
}));

const userRef = vi.hoisted(() => ({
  user: null as any,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action(userRef.user, { tenant: dbRef.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { deleteBoard, updateBoard } from '../../../../packages/tickets/src/actions/board-actions/boardActions';

const HOOK_TIMEOUT = 240_000;

let db: Knex;
let restoreRegistry: () => void;
let savedEnv: Record<string, string | undefined>;

interface Workspace {
  tenantId: string;
  userId: string;
  /** The board the relationship depends on: shared (customer) or escalation queue (sponsor). */
  dependedOn: string;
  /** A board of the same tenant nothing depends on. */
  independent: string;
}

interface Relationship {
  customer: Workspace;
  sponsor: Workspace;
  relationshipId: string;
  allocationId: string;
}

async function createWorkspace(): Promise<Workspace> {
  const workspace = { tenantId: randomUUID(), userId: randomUUID(), dependedOn: randomUUID(), independent: randomUUID() };
  const { tenantId, userId } = workspace;
  await db('tenants').insert({ tenant: tenantId, client_name: `Guard ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com` });
  await db('users').insert({ tenant: tenantId, user_id: userId, username: `guard-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used', email: `user-${tenantId.slice(0, 8)}@example.com` });
  // Neither board under test is the default or holds tickets, so nothing else can refuse the mutation.
  await db('boards').insert(
    [[randomUUID(), 'General'], [workspace.dependedOn, 'Depended on'], [workspace.independent, 'Independent']]
      .map(([boardId, name], index) => ({ tenant: tenantId, board_id: boardId, board_name: name,
        display_order: (index + 1) * 10, is_default: index === 0, is_inactive: false,
        category_type: 'custom', priority_type: 'custom' })));
  return workspace;
}

/** A customer sharing one board with its sponsor, whose escalation queue holds a live allocation. */
async function createRelationship(): Promise<Relationship> {
  const customer = await createWorkspace();
  const sponsor = await createWorkspace();
  const [relationshipId, allocationId, operationId] = [randomUUID(), randomUUID(), randomUUID()];
  const fingerprint = 'a'.repeat(64);

  await db('co_management_relationships').insert({ tenant: customer.tenantId, relationship_id: relationshipId,
    sponsor_tenant: sponsor.tenantId, sponsor_client_id: randomUUID(), state: 'active',
    escalation_board_id: sponsor.dependedOn, accepted_by: customer.userId, accepted_at: new Date() });
  await db('co_management_board_scopes').insert({ tenant: customer.tenantId, relationship_id: relationshipId,
    board_id: customer.dependedOn });
  await db('co_managed_allocations').insert({ tenant: sponsor.tenantId, allocation_id: allocationId,
    operation_id: operationId, request_fingerprint: fingerprint, customer_tenant: customer.tenantId,
    relationship_id: relationshipId, seats: 1, state: 'active' });
  await db('co_managed_provisioning_operations').insert({ tenant: sponsor.tenantId, operation_id: operationId,
    allocation_id: allocationId, customer_tenant: customer.tenantId, relationship_id: relationshipId,
    requested_by: sponsor.userId, escalation_board_id: sponsor.dependedOn, customer_board_id: customer.dependedOn,
    customer_client_id: randomUUID(), administrator_invitation_id: randomUUID(),
    request_fingerprint: fingerprint, request: JSON.stringify({}), state: 'pending_acceptance' });

  return { customer, sponsor, relationshipId, allocationId };
}

function actAs(workspace: Workspace): void {
  dbRef.tenant = workspace.tenantId;
  userRef.user = { user_id: workspace.userId, user_type: 'internal', tenant: workspace.tenantId };
}

const boardRow = (workspace: Workspace, boardId: string) =>
  db('boards').where({ tenant: workspace.tenantId, board_id: boardId }).first();

interface Posture {
  name: string;
  apply: () => void;
  served: boolean;
  reason: string;
}

const SERVED: Posture = {
  name: 'the capability served',
  apply: () => registerCapabilityParticipation('co-managed', ({ tenantIds }) => coManagedParticipants(tenantIds, db)),
  served: true,
  reason: 'open',
};

const CLOSED: Posture[] = [
  {
    name: 'the capability forced off',
    apply: () => {
      SERVED.apply();
      process.env.FORCE_CAPABILITIES = 'co-managed:off';
    },
    served: false,
    reason: 'forced-off',
  },
  {
    name: 'the participation resolver failing',
    apply: () => registerCapabilityParticipation('co-managed', async () => {
      throw new Error('participation resolver unavailable');
    }),
    served: false,
    reason: 'participation-error',
  },
];

/** Put the gate in the posture, and prove it is there so no case passes on an open gate. */
async function enter(posture: Posture, tenantId: string): Promise<void> {
  posture.apply();
  const decision = await serves('co-managed', tenantId);
  expect(decision.served).toBe(posture.served);
  expect(decision.reasons.served).toBe(posture.reason);
}

const deactivate = (boardId: string) => updateBoard(boardId, { is_inactive: true });

interface Guarded {
  name: string;
  side: 'customer' | 'sponsor';
  deactivationRefusal: string;
  deletionRefusal: string;
  /** Ends what makes the board a dependency. */
  release: (relationship: Relationship) => Promise<unknown>;
  /** Points a live row of another tenant at `boardId`. */
  referenceFromElsewhere: (boardId: string) => Promise<unknown>;
  /** The column the counter reads, renamed to make its query fail. */
  column: [table: string, column: string];
}

const GUARDED: Guarded[] = [
  {
    name: 'the customer board shared with the MSP',
    side: 'customer',
    deactivationRefusal: 'shared with your MSP',
    deletionRefusal: 'shared with your MSP',
    release: ({ customer, relationshipId }) => db('co_management_relationships')
      .where({ tenant: customer.tenantId, relationship_id: relationshipId })
      .update({ state: 'terminated', ended_at: new Date() }),
    referenceFromElsewhere: async (boardId) => {
      const other = await createRelationship();
      await db('co_management_board_scopes').insert({ tenant: other.customer.tenantId,
        relationship_id: other.relationshipId, board_id: boardId });
    },
    column: ['co_management_board_scopes', 'board_id'],
  },
  {
    name: 'the sponsor escalation board',
    side: 'sponsor',
    deactivationRefusal: 'receives escalated tickets',
    deletionRefusal: 'receives escalated tickets',
    release: ({ sponsor, allocationId }) => db('co_managed_allocations')
      .where({ tenant: sponsor.tenantId, allocation_id: allocationId })
      .update({ state: 'released', released_at: new Date() }),
    referenceFromElsewhere: async (boardId) => {
      const other = await createRelationship();
      await db('co_managed_provisioning_operations').where({ tenant: other.sponsor.tenantId })
        .update({ escalation_board_id: boardId });
    },
    column: ['co_managed_provisioning_operations', 'escalation_board_id'],
  },
];

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({
    databaseName: process.env.TEST_DB_NAME || 'co_managed_board_guards_test',
    runSeeds: false,
  });
  dbRef.knex = db;
}, HOOK_TIMEOUT);

beforeEach(() => {
  savedEnv = {
    FORCE_CAPABILITIES: process.env.FORCE_CAPABILITIES,
    CAPABILITY_CACHE_TTL_MS: process.env.CAPABILITY_CACHE_TTL_MS,
  };
  restoreRegistry = snapshotCapabilityRegistry();
  delete process.env.FORCE_CAPABILITIES;
  process.env.CAPABILITY_CACHE_TTL_MS = '0';
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  restoreRegistry();
});

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
}, HOOK_TIMEOUT);

describe.each(GUARDED)('$name', (guarded) => {
  describe.each([SERVED, ...CLOSED])('with $name', (posture) => {
    it('cannot be deactivated', async () => {
      const workspace = (await createRelationship())[guarded.side];
      actAs(workspace);
      await enter(posture, workspace.tenantId);

      const result = await deactivate(workspace.dependedOn);

      // Read the board back first: a failure should say what happened to it.
      expect(await boardRow(workspace, workspace.dependedOn)).toMatchObject({ is_inactive: false });
      expect(result).toMatchObject({ actionError: expect.stringContaining(guarded.deactivationRefusal) });
    }, HOOK_TIMEOUT);

    it.each([true, false])('cannot be deleted (force=%s)', async (force) => {
      const workspace = (await createRelationship())[guarded.side];
      actAs(workspace);
      await enter(posture, workspace.tenantId);

      const result = await deleteBoard(workspace.dependedOn, force);

      expect(await boardRow(workspace, workspace.dependedOn)).toMatchObject({ is_inactive: false });
      expect(result).toMatchObject({
        success: false,
        code: 'BOARD_IN_CO_MANAGEMENT',
        message: expect.stringContaining(guarded.deletionRefusal),
      });
    }, HOOK_TIMEOUT);
  });

  describe.each(CLOSED)('negative controls, with $name', (posture) => {
    const CONTROLS: Array<[string, (relationship: Relationship) => Promise<string>]> = [
      ['the board once the relationship no longer depends on it', async (relationship) => {
        await guarded.release(relationship);
        return relationship[guarded.side].dependedOn;
      }],
      ['a board of the same tenant nothing depends on', async (relationship) =>
        relationship[guarded.side].independent],
      ['a board whose id only another tenant references', async (relationship) => {
        const boardId = relationship[guarded.side].independent;
        await guarded.referenceFromElsewhere(boardId);
        return boardId;
      }],
    ];

    describe.each(CONTROLS)('%s', (_control, arrange) => {
      const setUp = async () => {
        const relationship = await createRelationship();
        const boardId = await arrange(relationship);
        const workspace = relationship[guarded.side];
        actAs(workspace);
        await enter(posture, workspace.tenantId);
        return { workspace, boardId };
      };

      it('can be deactivated', async () => {
        const { workspace, boardId } = await setUp();

        const result = await deactivate(boardId);

        expect(result).not.toHaveProperty('actionError');
        expect(await boardRow(workspace, boardId)).toMatchObject({ is_inactive: true });
      }, HOOK_TIMEOUT);

      it('can be deleted', async () => {
        const { workspace, boardId } = await setUp();

        const result = await deleteBoard(boardId, true);

        expect(result).toMatchObject({ success: true });
        expect(await boardRow(workspace, boardId)).toBeUndefined();
      }, HOOK_TIMEOUT);
    });
  });

  // With the gate closed: an open gate rejects on a failing query with or without the fix.
  describe.each(CLOSED)('when the dependency query fails, with $name', (posture) => {
    const MUTATIONS: Array<[string, (boardId: string) => Promise<unknown>]> = [
      ['deactivation', deactivate],
      ['forced deletion', (boardId) => deleteBoard(boardId, true)],
      ['unforced deletion', (boardId) => deleteBoard(boardId, false)],
    ];

    it.each(MUTATIONS)('rejects %s and leaves the board unchanged', async (_name, mutate) => {
      const workspace = (await createRelationship())[guarded.side];
      actAs(workspace);
      await enter(posture, workspace.tenantId);
      const before = await boardRow(workspace, workspace.dependedOn);
      const [table, column] = guarded.column;

      await db.raw('ALTER TABLE ?? RENAME COLUMN ?? TO ??', [table, column, `${column}_hidden`]);
      try {
        const outcome = await mutate(workspace.dependedOn).then(
          (result) => ({ result }),
          (error) => ({ error }),
        );

        expect(await boardRow(workspace, workspace.dependedOn)).toEqual(before);
        // 42703: undefined_column, raised by the counter's own query.
        expect(outcome).toMatchObject({ error: { code: '42703', message: expect.stringContaining(column) } });
      } finally {
        await db.raw('ALTER TABLE ?? RENAME COLUMN ?? TO ??', [table, `${column}_hidden`, column]);
      }
    }, HOOK_TIMEOUT);
  });
});
