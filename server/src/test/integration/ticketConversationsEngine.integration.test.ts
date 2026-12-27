/**
 * T002, T006 and the create/list/read portion of T008 against migrated PostgreSQL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { insertBoundStripeCustomer } from '../../../test-utils/stripeCustomerFixtures';
import { registerFeatureFlagChecker } from '@alga-psa/core';
import { evaluateCapability, invalidateCapability } from '@alga-psa/core/capability';
import { withTransaction } from '@alga-psa/db';
import {
  assertConversationPostable, createConversation, getConversation, isTicketConversationsOpen, listConversations,
  registerSharedConversationAccessProvider, requireTicketConversations, resolveConversationAccess,
  ticketConversationParticipants, unregisterConversationAccessProvider, unregisterSharedConversationAccessProvider,
  type ConversationActor, type ConversationOwnerRef, type CreateConversationInput,
} from '@alga-psa/conversations/server';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { resetMutationAdmissionGate } from '@alga-psa/authorization/kernel/mutationAdmission';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { registerTicketConversationAccess } from '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import { isTicketSharedAcrossTenants } from '@alga-psa/tickets/lib/conversations/sharedTicket';
import { loadCoManagedGrantFacts } from '@alga-psa/co-managed/sharedWork';
import { effectiveCoManagedGrant, type CoManagedVisibilityMode } from '@alga-psa/co-managed/policy';
import {
  createTicketConversation, getTicketConversation, getTicketConversationCreationAudiences, listTicketConversations,
  type CreateTicketConversationInput,
} from '@alga-psa/tickets/actions/ticketConversationActions';

vi.mock('../../../../ee/server/src/lib/conversations/registerEmailConversationKind', () => {
  throw new Error('Community boot loaded the Enterprise email registration');
});
vi.mock('@alga-psa/ee-email-conversations', () => {
  throw new Error('Community boot loaded the Enterprise email engine');
});

const harness = vi.hoisted(() => ({
  admin: undefined as unknown, app: undefined as unknown, session: null as { tenant: string; user_id: string } | null,
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => harness.admin }));
vi.mock('@alga-psa/db', async (load) => ({
  ...await load<typeof import('@alga-psa/db')>(),
  getConnection: async () => harness.app,
}));
vi.mock('@alga-psa/auth', () => import('@alga-psa/auth/withAuth'));
vi.mock('../../../../packages/auth/src/lib/getCurrentUser', () => ({
  getCurrentUserWithRevocationCheck: async () => harness.session,
}));

let appDb: Knex;
let db: Knex;
let flagOn = true;
const queries: string[] = [];

const insert = (table: string, row: Record<string, unknown>) => db(table).insert(row);

async function createTenant(): Promise<string> {
  const tenant = randomUUID();
  const columns = await db('tenants').columnInfo();
  const name = `Tenant ${tenant.slice(0, 8)}`;
  await insert('tenants', {
    tenant, email: `${tenant}@example.com`,
    ...('company_name' in columns ? { company_name: name } : { client_name: name }),
  });
  return tenant;
}

async function createClient(tenant: string): Promise<string> {
  const clientId = randomUUID();
  await insert('clients', { tenant, client_id: clientId, client_name: `Client ${clientId.slice(0, 8)}` });
  return clientId;
}

async function createUser(tenant: string, permissions: string[] = ['read', 'update'], userType = 'internal'): Promise<ConversationActor> {
  const userId = randomUUID();
  await insert('users', {
    tenant, user_id: userId, username: `u-${userId}`, email: `${userId}@example.com`, hashed_password: 'x', user_type: userType,
  });
  if (permissions.length) {
    const roleId = randomUUID();
    const portal = userType === 'client';
    await insert('roles', { tenant, role_id: roleId, role_name: `r-${roleId.slice(0, 8)}`, msp: !portal, client: portal });
    for (const action of permissions) {
      let permission = await db('permissions').where({ tenant, resource: 'ticket', action, msp: !portal }).first('permission_id');
      if (!permission) {
        permission = { permission_id: randomUUID() };
        await insert('permissions', {
          tenant, permission_id: permission.permission_id, resource: 'ticket', action, msp: !portal, client: portal,
        });
      }
      await insert('role_permissions', { tenant, role_id: roleId, permission_id: permission.permission_id });
    }
    await insert('user_roles', { tenant, user_id: userId, role_id: roleId });
  }
  return { tenant, userId };
}

async function createTicket(tenant: string, clientId: string, boardId?: string): Promise<ConversationOwnerRef> {
  const ticketId = randomUUID();
  await insert('tickets', {
    tenant, ticket_id: ticketId, client_id: clientId, ticket_number: ticketId.slice(0, 12), title: 'T006',
    ...(boardId ? { board_id: boardId } : {}),
  });
  return { tenant, ownerType: 'ticket', ownerId: ticketId };
}

/** A tenant with a client, a ticket and a technician who may read and update it. */
async function world() {
  const tenant = await createTenant();
  const clientId = await createClient(tenant);
  const owner = await createTicket(tenant, clientId);
  const tech = await createUser(tenant);
  return { tenant, clientId, owner, tech };
}

const input = (overrides: Partial<CreateConversationInput> = {}): CreateConversationInput => ({
  name: 'Escalation notes', kind: 'internal', audience: 'organization_private', creationOperationId: randomUUID(), ...overrides,
});

const rows = (tenant: string) => db('conversations').where({ tenant }).orderBy('conversation_id');

/** A stored row written by some other edition or process. */
async function storeRow(owner: ConversationOwnerRef, overrides: Record<string, unknown> = {}): Promise<string> {
  const conversationId = randomUUID();
  await insert('conversations', {
    tenant: owner.tenant, conversation_id: conversationId, owner_type: owner.ownerType, owner_id: owner.ownerId,
    name: 'Vendor: case 4471', kind: 'internal', audience: 'organization_private', created_by: randomUUID(),
    creation_operation_id: randomUUID(), ...overrides,
  });
  invalidateCapability('ticket-conversations', owner.tenant);
  return conversationId;
}

/** A seat technician of `clientId` on `boardId`, with the rows accepting an invitation would leave. */
async function makeSeat(tenant: string, clientId: string, boardId: string): Promise<ConversationActor> {
  const seat = await createUser(tenant);
  const arrangementId = randomUUID();
  await insert('co_managed_seat_arrangements', {
    tenant, arrangement_id: arrangementId, client_id: clientId, allocation_id: randomUUID(), state: 'active',
  });
  await insert('co_managed_seat_board_scopes', { tenant, arrangement_id: arrangementId, board_id: boardId, can_create: true });
  await db.transaction(async (trx) => {
    await retainBuiltinResolverSubject(trx, { tenant, userId: seat.userId }, CO_MANAGED_SEAT_RESOLVER_ID);
    await trx('co_managed_seat_assignments').insert({
      tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: seat.userId, state: 'active',
    });
  });
  return seat;
}

async function shareTicket(customer: ConversationOwnerRef, sponsorTenant: string, options: {
  mode?: CoManagedVisibilityMode; state?: 'active' | 'terminated'; boardId?: string; escalation?: 'live' | 'revoked';
}) {
  const relationshipId = randomUUID();
  const terminated = options.state === 'terminated';
  const acceptedBy = randomUUID();
  await insert('co_management_relationships', {
    tenant: customer.tenant, relationship_id: relationshipId, sponsor_tenant: sponsorTenant, sponsor_client_id: randomUUID(),
    state: options.state ?? 'active', visibility_mode: options.mode ?? 'board_scope', accepted_by: acceptedBy,
    accepted_at: new Date(), ended_at: terminated ? new Date() : null,
  });
  if (options.boardId) {
    await insert('co_management_board_scopes', { tenant: customer.tenant, relationship_id: relationshipId, board_id: options.boardId });
  }
  if (options.escalation) {
    await insert('co_management_ticket_work', {
      tenant: customer.tenant, relationship_id: relationshipId, ticket_id: customer.ownerId, work_id: randomUUID(),
      revision: 1, responsibility: 'msp', first_escalated_at: new Date(), last_transition_at: new Date(),
      grant_revoked_at: options.escalation === 'revoked' ? new Date() : null,
    });
  }
  return relationshipId;
}

async function createBoard(tenant: string): Promise<string> {
  const boardId = randomUUID();
  await insert('boards', { tenant, board_id: boardId, board_name: `Board ${boardId.slice(0, 8)}` });
  return boardId;
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  appDb = await createTestDbConnection({ runSeeds: false });
  harness.app = appDb;
  db = knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER_ADMIN,
      password: process.env.DB_PASSWORD_ADMIN, database: process.env.DB_NAME_SERVER,
    },
    pool: { min: 0, max: 8 },
  });
  db.on('query', (query: { sql: string }) => queries.push(query.sql));
  harness.admin = db;
}, 600000);

afterAll(async () => {
  await db?.destroy();
  await appDb?.destroy();
});

beforeEach(() => {
  harness.session = null;
  flagOn = true;
  delete process.env.FORCE_CAPABILITIES;
  registerFeatureFlagChecker(async (flag) => flag === 'ticket-conversations' && flagOn);
  registerTicketConversationAccess();
  invalidateCapability('ticket-conversations');
});
afterEach(() => {
  delete process.env.FORCE_CAPABILITIES;
  unregisterSharedConversationAccessProvider('ticket');
});

/** Flip the flag and drop the cached admission, as the cache expiring would. */
function setFlag(on: boolean) {
  flagOn = on;
  invalidateCapability('ticket-conversations');
}

describe('T002: capability guard', () => {
  const state = async (tenant: string) => ({
    start: await isTicketConversationsOpen(tenant, 'start'),
    serve: await isTicketConversationsOpen(tenant, 'serve'),
  });

  it('follows the guard table, and the kill switch leaves the data untouched', async () => {
    const withRow = await world();
    const empty = await world();
    const stored = await createConversation(db, withRow.tech, withRow.owner, input());
    const before = await rows(withRow.tenant);

    expect(await state(withRow.tenant)).toEqual({ start: true, serve: true });
    expect(await state(empty.tenant)).toEqual({ start: true, serve: false });
    expect(await listConversations(db, empty.tech, empty.owner)).toEqual([]);

    setFlag(false);
    expect(await state(withRow.tenant)).toEqual({ start: false, serve: true });
    expect(await state(empty.tenant)).toEqual({ start: false, serve: false });
    expect(await listConversations(db, withRow.tech, withRow.owner)).toEqual([stored]);
    expect(await getConversation(db, withRow.tech, withRow.owner, stored.conversationId)).toEqual(stored);
    await expect(assertConversationPostable(db, withRow.tech, withRow.owner, stored.conversationId)).resolves.toBeTruthy();
    await expect(createConversation(db, withRow.tech, withRow.owner, input()))
      .rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });

    for (const flag of [true, false]) {
      setFlag(flag);
      process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
      expect(await state(withRow.tenant)).toEqual({ start: false, serve: false });
      expect(await listConversations(db, withRow.tech, withRow.owner)).toEqual([]);
      expect(await getConversation(db, withRow.tech, withRow.owner, stored.conversationId)).toBeNull();
      for (const use of ['start', 'serve'] as const) {
        await expect(requireTicketConversations(withRow.tenant, use)).rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });
      }
      await expect(assertConversationPostable(db, withRow.tech, withRow.owner, stored.conversationId))
        .rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });
      await expect(createConversation(db, withRow.tech, withRow.owner, input()))
        .rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });
      delete process.env.FORCE_CAPABILITIES;
    }

    expect(await rows(withRow.tenant)).toEqual(before);
    expect(await listConversations(db, withRow.tech, withRow.owner)).toEqual([stored]);
  });

  it('serves a first create immediately despite a cached "not served"', async () => {
    const { tenant, owner, tech } = await world();
    expect((await evaluateCapability('ticket-conversations', tenant)).served).toBe(false);
    await createConversation(db, tech, owner, input());
    expect((await evaluateCapability('ticket-conversations', tenant)).served).toBe(true);
  });

  it('does not mark a tenant served when the create rolls back', async () => {
    const { tenant, owner, tech } = await world();
    expect(await isTicketConversationsOpen(tenant, 'serve')).toBe(false);
    await expect(withTransaction(db, async (trx) => {
      await createConversation(trx, tech, owner, input());
      // Another reader during the open transaction must not learn of the row.
      expect(await isTicketConversationsOpen(tenant, 'serve')).toBe(false);
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    expect(await isTicketConversationsOpen(tenant, 'serve')).toBe(false);
    expect(await rows(tenant)).toEqual([]);
  });

  it('serves at commit, not at insert, inside a caller\'s transaction', async () => {
    const { tenant, owner, tech } = await world();
    await withTransaction(db, async (trx) => {
      await createConversation(trx, tech, owner, input());
      expect(await isTicketConversationsOpen(tenant, 'serve')).toBe(false);
    });
    expect(await isTicketConversationsOpen(tenant, 'serve')).toBe(true);
  });

  it('asks for many tenants in one statement', async () => {
    const a = await world(), b = await world(), c = await world();
    await storeRow(a.owner);
    await storeRow(a.owner);
    await storeRow(b.owner);
    queries.length = 0;
    expect(await ticketConversationParticipants([a.tenant, b.tenant, c.tenant, 'not-a-uuid'], db))
      .toEqual(new Set([a.tenant, b.tenant]));
    expect(queries).toHaveLength(1);
  });
});

describe('create', () => {
  it('replays the same request and refuses a different one under the same operation id', async () => {
    const { tenant, owner, tech, clientId } = await world();
    const request = input();
    const first = await createConversation(db, tech, owner, request);
    expect(first).toMatchObject({ name: request.name, status: 'open', revision: 1, kindRegistered: true, canPost: true });
    expect(await createConversation(db, tech, owner, request)).toEqual(first);

    const otherTicket = await createTicket(tenant, clientId);
    const otherTech = await createUser(tenant);
    for (const attempt of [
      () => createConversation(db, tech, owner, { ...request, name: 'Other' }),
      () => createConversation(db, tech, owner, { ...request, audience: 'shared_it' }),
      () => createConversation(db, tech, otherTicket, request),
      () => createConversation(db, otherTech, owner, request),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });
    }
    expect(await rows(tenant)).toHaveLength(1);
  });

  it('holds under concurrent calls', async () => {
    const { tenant, owner, tech } = await world();
    const same = input();
    const results = await Promise.all(Array.from({ length: 5 }, () => createConversation(db, tech, owner, same)));
    expect(new Set(results.map((row) => row.conversationId)).size).toBe(1);

    const operation = randomUUID();
    const mixed = await Promise.allSettled(['one', 'two', 'three'].map((name) =>
      createConversation(db, tech, owner, input({ name, creationOperationId: operation }))));
    expect(mixed.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of mixed) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });
    }
    expect(await rows(tenant)).toHaveLength(2);
  });

  it.each([
    ['a blank name', { name: '   ' }],
    ['a 161-character name', { name: 'x'.repeat(161) }],
    ['the requester audience', { audience: 'requester' as never }],
    ['a malformed operation id', { creationOperationId: 'nope' }],
  ])('rejects %s', async (_label, overrides) => {
    const { owner, tech } = await world();
    await expect(createConversation(db, tech, owner, input(overrides))).rejects.toMatchObject({ code: 'INVALID_CONVERSATION' });
  });
});

describe('who may reach a conversation', () => {
  it('keeps tenants apart', async () => {
    const mine = await world(), other = await world();
    const stored = await createConversation(db, mine.tech, mine.owner, input());
    await createConversation(db, other.tech, other.owner, input());

    // Another tenant's user, the owner named honestly or with their own tenant substituted.
    for (const owner of [mine.owner, { ...mine.owner, tenant: other.tenant }]) {
      expect(await listConversations(db, other.tech, owner)).toEqual([]);
      expect(await getConversation(db, other.tech, owner, stored.conversationId)).toBeNull();
      await expect(createConversation(db, other.tech, owner, input())).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    }
    // Their own ticket does not open another tenant's row.
    expect(await getConversation(db, other.tech, other.owner, stored.conversationId)).toBeNull();
  });

  it('hides private conversations from a seat technician, including names and counts', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const secret = await createConversation(db, tech, owner, input({ name: 'Private' }));
    const shared = await createConversation(db, tech, owner, input({ name: 'With client IT', audience: 'shared_it' }));
    const seat = await makeSeat(tenant, clientId, boardId);

    expect((await listConversations(db, seat, owner)).map((row) => row.conversationId)).toEqual([shared.conversationId]);
    expect(await getConversation(db, seat, owner, secret.conversationId)).toBeNull();
    expect(await getConversation(db, seat, owner, randomUUID())).toBeNull();
    await expect(assertConversationPostable(db, seat, owner, secret.conversationId))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    await expect(createConversation(db, seat, owner, input())).rejects.toMatchObject({ code: 'CONVERSATION_AUDIENCE_NOT_ALLOWED' });

    const otherClient = await createTicket(tenant, await createClient(tenant), boardId);
    await createConversation(db, tech, otherClient, input({ audience: 'shared_it' }));
    expect(await listConversations(db, seat, otherClient)).toEqual([]);
  });

  it('refuses users without ticket permission, portal users and inactive users', async () => {
    const { tenant, owner, tech } = await world();
    const stored = await createConversation(db, tech, owner, input());
    const nobody = await createUser(tenant, []);
    const portal = await createUser(tenant, ['read', 'update'], 'client');
    const inactive = await createUser(tenant);
    await db('users').where({ tenant, user_id: inactive.userId }).update({ is_inactive: true });

    for (const actor of [nobody, portal, inactive, { tenant, userId: randomUUID() }]) {
      expect(await listConversations(db, actor, owner)).toEqual([]);
      expect(await getConversation(db, actor, owner, stored.conversationId)).toBeNull();
      await expect(createConversation(db, actor, owner, input())).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    }

    const reader = await createUser(tenant, ['read']);
    expect(await listConversations(db, reader, owner)).toEqual([{ ...stored, canPost: false }]);
    await expect(createConversation(db, reader, owner, input())).rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
    await expect(assertConversationPostable(db, reader, owner, stored.conversationId))
      .rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
  });

  it('refuses a user whose record access excludes the ticket', async () => {
    const { tenant, clientId, tech } = await world();
    const allowedBoard = await createBoard(tenant), hiddenBoard = await createBoard(tenant);
    const visible = await createTicket(tenant, clientId, allowedBoard);
    const hidden = await createTicket(tenant, clientId, hiddenBoard);
    await createConversation(db, tech, hidden, input());
    const limited = await createUser(tenant);

    // A bundle that narrows this user's ticket access to one board.
    const bundleId = randomUUID(), revisionId = randomUUID();
    await insert('authorization_bundles', { tenant, bundle_id: bundleId, name: 'One board' });
    await insert('authorization_bundle_revisions', {
      tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published',
    });
    await db('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
    for (const action of ['read', 'update']) {
      await insert('authorization_bundle_rules', {
        tenant, rule_id: randomUUID(), bundle_id: bundleId, revision_id: revisionId, resource_type: 'ticket', action,
        template_key: 'selected_boards', config: JSON.stringify({ selectedBoardIds: [allowedBoard] }),
      });
    }
    await insert('authorization_bundle_assignments', {
      tenant, assignment_id: randomUUID(), bundle_id: bundleId, target_type: 'user', target_id: limited.userId, status: 'active',
    });

    await expect(createConversation(db, limited, visible, input())).resolves.toBeTruthy();
    expect(await listConversations(db, limited, hidden)).toEqual([]);
    await expect(createConversation(db, limited, hidden, input())).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
  });

  it('fails closed for an unknown owner type, a missing ticket and a missing provider', async () => {
    const { owner, tech } = await world();
    const stored = await createConversation(db, tech, owner, input());
    for (const target of [{ ...owner, ownerType: 'opportunity' }, { ...owner, ownerId: randomUUID() }, { ...owner, ownerId: 'x' }]) {
      expect(await resolveConversationAccess(target, tech, { db })).toEqual({ status: 'denied' });
    }
    unregisterConversationAccessProvider('ticket');
    expect(await resolveConversationAccess(owner, tech, { db })).toEqual({ status: 'denied' });
    expect(await listConversations(db, tech, owner)).toEqual([]);
    expect(await getConversation(db, tech, owner, stored.conversationId)).toBeNull();
    await expect(createConversation(db, tech, owner, input())).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
  });
});

describe('Community conversation composition', () => {
  it('loads the Community registration and keeps internal creation available', async () => {
    const { registerEmailConversationKindAtBoot } = await import('../../lib/conversations/emailConversationBoot');
    await registerEmailConversationKindAtBoot();

    const { owner, tech, tenant } = await world();
    await expect(createConversation(db, tech, owner, input({ kind: 'email' })))
      .rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    await expect(createConversation(db, tech, owner, input())).resolves.toMatchObject({ kind: 'internal' });
    expect(await rows(tenant)).toMatchObject([{ kind: 'internal' }]);
  });
});

describe('T006: unregistered kinds', () => {
  it('reads as read-only and cannot be created or posted to', async () => {
    const { owner, tech } = await world();
    const conversationId = await storeRow(owner, { kind: 'email' });
    setFlag(false);

    const [listed] = await listConversations(db, tech, owner);
    expect(listed).toMatchObject({ conversationId, kind: 'email', kindRegistered: false, canPost: false });
    expect(await getConversation(db, tech, owner, conversationId)).toEqual(listed);
    await expect(assertConversationPostable(db, tech, owner, conversationId))
      .rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    setFlag(true);
    await expect(createConversation(db, tech, owner, input({ kind: 'email' })))
      .rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
  });
});

describe('T006: tickets shared between tenants', () => {
  async function shared(options: Parameters<typeof shareTicket>[2]) {
    const customer = await world();
    const sponsor = await world();
    await storeRow(customer.owner, { name: 'Customer secret', audience: 'shared_it' });
    await shareTicket(customer.owner, sponsor.tenant, options);
    return { customer, sponsor };
  }

  it('is not supported, and the partner tenant sees no named content', async () => {
    const { customer, sponsor } = await shared({ escalation: 'live', mode: 'escalation_only' });
    const [stored] = await rows(customer.tenant);

    expect(await resolveConversationAccess(customer.owner, customer.tech, { db })).toEqual({ status: 'unsupported' });
    expect(await resolveConversationAccess(customer.owner, sponsor.tech, { db })).toEqual({ status: 'unsupported' });
    await expect(createConversation(db, customer.tech, customer.owner, input()))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_SUPPORTED' });
    await expect(createConversation(db, sponsor.tech, customer.owner, input()))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_SUPPORTED' });
    for (const actor of [sponsor.tech, customer.tech]) {
      expect(await listConversations(db, actor, customer.owner)).toEqual([]);
      expect(await getConversation(db, actor, customer.owner, stored.conversation_id)).toBeNull();
    }
    // A tenant the ticket is not shared with learns nothing, not even that it is shared.
    const stranger = await world();
    expect(await resolveConversationAccess(customer.owner, stranger.tech, { db })).toEqual({ status: 'denied' });
    // Neither does a colleague without ticket permission.
    expect(await resolveConversationAccess(customer.owner, await createUser(customer.tenant, []), { db }))
      .toEqual({ status: 'denied' });
    expect(await rows(customer.tenant)).toHaveLength(1);
  });

  it('lets a later provider take over shared tickets only', async () => {
    const { customer, sponsor } = await shared({ escalation: 'live' });
    const seen: string[] = [];
    registerSharedConversationAccessProvider('ticket', async (_db, owner, actor) => {
      seen.push(owner.ownerId);
      return { status: 'allowed', reader: { kind: 'staff', tenant: actor.tenant }, ownerClientId: null, canWrite: false };
    });
    // Another tenant's staff read shared_it only, by the one audience predicate.
    await storeRow(customer.owner, { name: 'Private' });
    expect((await listConversations(db, sponsor.tech, customer.owner)).map((row) => row.name)).toEqual(['Customer secret']);
    const native = await world();
    expect(await resolveConversationAccess(native.owner, sponsor.tech, { db })).toEqual({ status: 'denied' });
    expect(seen).not.toContain(native.owner.ownerId);
  });

  const cases: Array<[string, { mode: CoManagedVisibilityMode; scoped?: boolean; escalation?: 'live' | 'revoked' }]> = [
    ['board scope', { mode: 'board_scope', scoped: true }],
    ['dormant board scope', { mode: 'escalation_only', scoped: true }],
    ['live escalation', { mode: 'escalation_only', escalation: 'live' }],
    ['revoked escalation', { mode: 'escalation_only', escalation: 'revoked' }],
    ['revoked escalation on a scoped board', { mode: 'board_scope', scoped: true, escalation: 'revoked' }],
    ['no grant', { mode: 'board_scope' }],
  ];
  it.each(cases)('agrees with co-managed about a %s', async (_label, options) => {
    const tenant = await createTenant(), sponsor = await createTenant();
    const clientId = await createClient(tenant);
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const relationshipId = await shareTicket(owner, sponsor,
      { mode: options.mode, escalation: options.escalation, boardId: options.scoped ? boardId : undefined });
    const facts = await db.transaction((trx) => loadCoManagedGrantFacts(trx,
      { tenant, relationshipId, kind: 'ticket', id: owner.ownerId }, options.mode));
    expect(await isTicketSharedAcrossTenants(db, { tenant, ticketId: owner.ownerId, boardId }))
      .toBe(effectiveCoManagedGrant(facts!) !== null);
  });

  it('ignores an ended relationship', async () => {
    const { customer } = await shared({ escalation: 'live', state: 'terminated' });
    expect(await resolveConversationAccess(customer.owner, customer.tech, { db })).toMatchObject({ status: 'allowed' });
  });

  it('treats "could not tell" as not supported', async () => {
    const { owner, tech } = await world();
    const broken = new Proxy(db, {
      apply(target, self, args) {
        if (String(args[0]).startsWith('co_management_')) throw new Error('unavailable');
        return Reflect.apply(target, self, args);
      },
    });
    expect(await resolveConversationAccess(owner, tech, { db: broken })).toEqual({ status: 'unsupported' });
  });
});

function signIn(actor: ConversationActor) {
  harness.session = { tenant: actor.tenant, user_id: actor.userId };
}

const actionInput = (overrides: Partial<CreateTicketConversationInput> = {}): CreateTicketConversationInput => ({
  name: 'Escalation notes', creationOperationId: randomUUID(), ...overrides,
});

async function createViaAction(ticketId: string, request = actionInput()) {
  const result = await createTicketConversation(ticketId, request);
  if (!result.ok) throw new Error(result.code);
  return result.conversation;
}

async function seedConversationThread(
  owner: ConversationOwnerRef, conversationId: string | null,
  audience: 'organization_private' | 'shared_it' | null, label: string, threadId = randomUUID(),
) {
  const root = randomUUID(), reply = randomUUID();
  await db.transaction(async (trx) => {
    await trx('comment_threads').insert({
      tenant: owner.tenant, ticket_id: owner.ownerId, thread_id: threadId, root_comment_id: root,
      conversation_id: conversationId, collaboration_audience: audience, is_internal: Boolean(audience),
      reply_count: 734, // Named reads must derive their results from the authorized messages.
    });
    await trx('comments').insert([
      { comment_id: root, parent_comment_id: null, note: label, created_at: new Date('2026-12-26T00:00:00Z') },
      { comment_id: reply, parent_comment_id: root, note: `${label} reply`, created_at: new Date('2026-12-26T00:00:01Z') },
    ].map((comment) => ({
      tenant: owner.tenant, ticket_id: owner.ownerId, thread_id: threadId,
      is_resolution: false, is_internal: Boolean(audience), ...comment,
    })));
  });
  return { threadId, root, reply };
}

describe('T008: ticket actions', () => {
  it('checks the conversation audience before querying its message threads', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    signIn(tech);
    const conversation = await createViaAction(owner.ownerId);
    await seedConversationThread(owner, conversation.conversationId, 'organization_private', 'Staff notes');

    const messageReads: string[] = [];
    const captureMessageRead = ({ sql }: { sql: string }) => {
      if (sql.includes('"comment_threads"')) messageReads.push(sql);
    };
    appDb.on('query', captureMessageRead);
    try {
      signIn(seat);
      expect(await getTicketConversation(owner.ownerId, conversation.conversationId)).toBeNull();
      expect(messageReads).toHaveLength(0);

      signIn(tech);
      const detail = await getTicketConversation(owner.ownerId, conversation.conversationId);
      expect(detail?.messages.map((message) => message.note)).toEqual(['Staff notes', 'Staff notes reply']);
      expect(messageReads).toHaveLength(1);
    } finally {
      appDb.removeListener('query', captureMessageRead);
    }
  });

  it('keeps shared conversations readable after a paid seat lapses past grace', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    const { allocation_id } = await db('co_managed_seat_arrangements').where({ tenant, client_id: clientId }).first();
    const day = 86_400_000;
    const now = Date.now();
    await insert('co_managed_entitlements', {
      tenant, source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 1,
      verified_at: new Date(now - 40 * day), valid_until: new Date(now + day),
    });
    await insert('co_managed_allocations', {
      tenant, allocation_id, sponsor_client_id: clientId, operation_id: randomUUID(), request_fingerprint: 'a'.repeat(64),
      allocation_kind: 'seat', funding_source: 'paid', state: 'active', seats: 1,
    });

    const { registerCoManagedSeatWriteAdmission } = await import('@alga-psa/co-managed/seatWriteAdmission');
    registerCoManagedSeatWriteAdmission();
    try {
      const ticketId = owner.ownerId;
      signIn(tech);
      const shared = await createViaAction(ticketId, actionInput({ name: 'Shared discussion', audience: 'shared_it' }));
      const secret = await createViaAction(ticketId, actionInput({ name: 'Private discussion' }));
      await seedConversationThread(owner, shared.conversationId, 'shared_it', 'Shared seat note');
      await seedConversationThread(owner, secret.conversationId, 'organization_private', 'Private seat note');

      signIn(seat);
      expect(await getTicketConversationCreationAudiences(ticketId)).toEqual(['shared_it']);
      await db('co_managed_entitlements').where({ tenant }).update({
        valid_until: new Date(now - 31 * day),
        lapse_started_at: new Date(now - 31 * day),
        read_only_after: new Date(now - day),
      });

      const readable = { ...shared, canPost: false };
      expect(await listTicketConversations(ticketId)).toEqual([readable]);
      expect(await getTicketConversation(ticketId, shared.conversationId)).toMatchObject({
        conversation: readable,
        messages: [{ note: 'Shared seat note' }, { note: 'Shared seat note reply' }],
      });
      expect(await getTicketConversation(ticketId, secret.conversationId)).toBeNull();
      expect(await getTicketConversationCreationAudiences(ticketId)).toEqual([]);
      expect(await createTicketConversation(ticketId, actionInput({ audience: 'shared_it' })))
        .toEqual({ ok: false, code: 'CONVERSATION_FORBIDDEN' });
      expect(await rows(tenant)).toHaveLength(2);
    } finally {
      resetMutationAdmissionGate();
    }
  });

  it('limits create, list and read to the actor matrix and hides private names, bodies, IDs and counts', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const ticketId = owner.ownerId;
    const seat = await makeSeat(tenant, clientId, boardId);
    const otherSeat = await makeSeat(tenant, await createClient(tenant), boardId);
    const revoked = await createUser(tenant);
    await db('users').where({ tenant, user_id: revoked.userId }).update({ is_inactive: true });
    const reader = await createUser(tenant, ['read']);
    const portal = await createUser(tenant, ['read', 'update'], 'client');
    const stranger = await world();

    signIn(tech);
    expect(await getTicketConversationCreationAudiences(ticketId)).toEqual(['organization_private', 'shared_it']);
    const shared = await createViaAction(ticketId, actionInput({ name: 'Shared discussion', audience: 'shared_it' }));
    expect(shared).toMatchObject({ kind: 'internal', kindRegistered: true, canPost: true });
    const sharedThread = await seedConversationThread(owner, shared.conversationId, 'shared_it', 'Shared root');

    signIn(seat);
    expect(await getTicketConversationCreationAudiences(ticketId)).toEqual(['shared_it']);
    const seatConversation = await createViaAction(ticketId, actionInput({ name: 'Seat discussion', audience: 'shared_it' }));
    for (const audience of [undefined, 'organization_private'] as const) {
      expect(await createTicketConversation(ticketId, actionInput({ audience })))
        .toEqual({ ok: false, code: 'CONVERSATION_AUDIENCE_NOT_ALLOWED' });
    }
    const visibleList = await listTicketConversations(ticketId);
    const visibleDetail = await getTicketConversation(ticketId, shared.conversationId);
    expect(visibleList.map((row) => row.conversationId)).toEqual(expect.arrayContaining([shared.conversationId, seatConversation.conversationId]));
    expect(visibleList).toHaveLength(2);
    expect(visibleDetail?.messages).toMatchObject([
      { comment_id: sharedThread.root, thread_id: sharedThread.threadId, parent_comment_id: null, note: 'Shared root' },
      { comment_id: sharedThread.reply, thread_id: sharedThread.threadId, parent_comment_id: sharedThread.root, note: 'Shared root reply' },
    ]);

    signIn(tech);
    const secret = await createViaAction(ticketId, actionInput({ name: '  Confidential name  ' }));
    expect(secret).toMatchObject({ audience: 'organization_private', name: 'Confidential name' });
    const privateThread = await seedConversationThread(owner, secret.conversationId, 'organization_private', 'Confidential body');
    await seedConversationThread(owner, null, null, 'Main stream');
    await seedConversationThread(owner, seatConversation.conversationId, 'shared_it', 'Neighboring conversation');
    await seedConversationThread(stranger.owner, null, null, 'Other tenant', sharedThread.threadId);
    const otherTicket = await createTicket(tenant, clientId, boardId);
    const otherConversation = await createViaAction(otherTicket.ownerId, actionInput({ audience: 'shared_it' }));
    await seedConversationThread(otherTicket, otherConversation.conversationId, 'shared_it', 'Other ticket');
    // The thread FK alone does not tie a message's ticket to its thread's ticket.
    const foreignCommentId = randomUUID();
    await insert('comments', {
      tenant, comment_id: foreignCommentId, ticket_id: otherTicket.ownerId, thread_id: sharedThread.threadId,
      is_internal: true, is_resolution: false, note: 'Wrong ticket on a shared thread',
    });
    const parentProbeId = randomUUID();
    await insert('comments', {
      tenant, comment_id: parentProbeId, ticket_id: ticketId, thread_id: sharedThread.threadId,
      parent_comment_id: privateThread.root, is_internal: true, is_resolution: false, note: 'Corrupt parent probe',
      created_at: new Date('2026-12-26T00:00:02Z'),
    });

    const allIds = [shared.conversationId, seatConversation.conversationId, secret.conversationId];
    for (const actor of [tech, reader]) {
      signIn(actor);
      const list = await listTicketConversations(ticketId);
      expect(list.map((row) => row.conversationId).sort()).toEqual([...allIds].sort());
      expect(list.every((row) => row.canPost === (actor === tech))).toBe(true);
      expect((await getTicketConversation(ticketId, secret.conversationId))?.messages.map((message) => message.note))
        .toEqual(['Confidential body', 'Confidential body reply']);
      const detail = await getTicketConversation(ticketId, shared.conversationId);
      expect(detail?.messages.map((message) => message.comment_id)).toEqual([sharedThread.root, sharedThread.reply, parentProbeId]);
      expect(detail?.messages[2].parent_comment_id).toBeNull();
      expect((await getTicketConversation(ticketId, seatConversation.conversationId))?.messages).toHaveLength(2);
      expect(await getTicketConversation(ticketId, otherConversation.conversationId)).toBeNull();
    }
    await db('comments').where({ tenant, comment_id: parentProbeId }).delete();

    signIn(seat);
    expect(await listTicketConversations(ticketId)).toEqual(visibleList);
    expect(await getTicketConversation(ticketId, shared.conversationId)).toEqual(visibleDetail);
    expect((await getTicketConversation(ticketId, seatConversation.conversationId))?.messages).toHaveLength(2);
    expect(await getTicketConversation(ticketId, secret.conversationId))
      .toEqual(await getTicketConversation(ticketId, randomUUID()));
    const serialized = JSON.stringify([await listTicketConversations(ticketId), await getTicketConversation(ticketId, shared.conversationId)]);
    for (const privateValue of [secret.name, secret.conversationId, privateThread.threadId, privateThread.root, 'Confidential body']) {
      expect(serialized).not.toContain(privateValue);
    }

    signIn(reader);
    expect(await getTicketConversationCreationAudiences(ticketId)).toEqual([]);
    for (const audience of ['shared_it', 'organization_private'] as const) {
      expect(await createTicketConversation(ticketId, actionInput({ audience })))
        .toEqual({ ok: false, code: 'CONVERSATION_FORBIDDEN' });
    }
    for (const actor of [otherSeat, stranger.tech, revoked, portal]) {
      signIn(actor);
      expect(await getTicketConversationCreationAudiences(ticketId)).toEqual([]);
      expect(await listTicketConversations(ticketId)).toEqual([]);
      for (const id of [...allIds, randomUUID()]) expect(await getTicketConversation(ticketId, id)).toBeNull();
      for (const audience of ['shared_it', 'organization_private'] as const) {
        expect(await createTicketConversation(ticketId, actionInput({ audience }))).toMatchObject({ ok: false });
      }
    }
    harness.session = null;
    await expect(getTicketConversationCreationAudiences(ticketId)).rejects.toThrow('User not authenticated');
    await expect(createTicketConversation(ticketId, actionInput())).rejects.toThrow('User not authenticated');
    await expect(listTicketConversations(ticketId)).rejects.toThrow('User not authenticated');
    await expect(getTicketConversation(ticketId, shared.conversationId)).rejects.toThrow('User not authenticated');
  });

  it('checks the actual ticket client again during creation, including ended and expired arrangements', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    await makeSeat(tenant, await createClient(tenant), boardId);
    const request = actionInput({ audience: 'shared_it' });
    signIn(tech);
    const expectIneligible = async () => {
      expect(await getTicketConversationCreationAudiences(owner.ownerId)).toEqual(['organization_private']);
      expect(await createTicketConversation(owner.ownerId, request)).toEqual({ ok: false, code: 'CONVERSATION_AUDIENCE_NOT_ALLOWED' });
    };
    await expectIneligible();

    const seat = await makeSeat(tenant, clientId, boardId);
    expect(await getTicketConversationCreationAudiences(owner.ownerId)).toContain('shared_it');
    const arrangement = db('co_managed_seat_arrangements').where({ tenant, client_id: clientId });
    const { arrangement_id, allocation_id } = await arrangement.clone().first();
    await arrangement.clone().update({ state: 'ended', ended_at: new Date() });
    await expectIneligible();

    await arrangement.clone().update({ state: 'active', ended_at: null });
    await insert('co_managed_allocations', {
      tenant, allocation_id, sponsor_client_id: clientId, operation_id: randomUUID(), request_fingerprint: 'a'.repeat(64),
      allocation_kind: 'seat', funding_source: 'seat_trial', state: 'active', seats: 1,
    });

    // CE deliberately has no hosted trial access. Exercise the live deadline
    // transition as well when the hosted views are in the migration overlay.
    if (await db.schema.hasTable('co_managed_seat_trials')) {
      await db('tenants').where({ tenant }).update({ billing_source: 'stripe', product_code: 'psa', plan: 'pro' });
      const customer = await insertBoundStripeCustomer(db, {
        tenant, stripe_customer_external_id: 'cus_' + tenant, email: 'staff@example.test',
      });
      const [product] = await db('stripe_products').insert({
        tenant, stripe_product_external_id: 'prod_' + tenant, name: 'Pro', product_type: 'license',
      }).returning('stripe_product_id');
      const [price] = await db('stripe_prices').insert({
        tenant, stripe_price_external_id: 'price_' + tenant, stripe_product_id: product.stripe_product_id, unit_amount: 2900,
      }).returning('stripe_price_id');
      await insert('stripe_subscriptions', {
        tenant, stripe_subscription_external_id: 'sub_' + tenant, stripe_customer_id: customer.stripe_customer_id,
        stripe_price_id: price.stripe_price_id, status: 'active', current_period_end: new Date(Date.now() + 86400_000),
      });
      const { assignment_id } = await db('co_managed_seat_assignments').where({ tenant, user_id: seat.userId }).first();
      const trialId = randomUUID();
      const activatedAt = new Date();
      const duration = 360 * 3600_000;
      await insert('co_managed_seat_trials', {
        tenant, trial_id: trialId, client_id: clientId, arrangement_id, allocation_id, assignment_id,
        state: 'active', activated_at: activatedAt, deadline_at: new Date(activatedAt.getTime() + duration),
      });
      expect(await getTicketConversationCreationAudiences(owner.ownerId)).toContain('shared_it');
      const deadline = new Date(Date.now() - 1000);
      await db('co_managed_seat_trials').where({ tenant, trial_id: trialId }).update({
        activated_at: new Date(deadline.getTime() - duration), deadline_at: deadline,
      });
    }
    await expectIneligible();
    signIn(seat);
    expect(await getTicketConversationCreationAudiences(owner.ownerId)).toEqual([]);
    expect(await createTicketConversation(owner.ownerId, request)).toMatchObject({ ok: false });
    expect(await rows(tenant)).toHaveLength(0);
  });

  it('validates input and preserves replay and conflict semantics at the action boundary', async () => {
    const { owner, tech, tenant, clientId } = await world();
    signIn(tech);
    for (const overrides of [
      { name: '   ' }, { name: 'x'.repeat(161) }, { name: 'foo\0bar' }, { name: '\uD800' },
      { audience: 'requester' as never }, { audience: null as never }, { audience: 'bogus' as never },
      { creationOperationId: 'bad id' },
    ]) {
      expect(await createTicketConversation(owner.ownerId, actionInput(overrides)))
        .toEqual({ ok: false, code: 'INVALID_CONVERSATION' });
    }
    const name = '🦎'.repeat(160);
    const request = actionInput({ name: ` ${name} ` });
    const attempts = await Promise.all([createViaAction(owner.ownerId, request), createViaAction(owner.ownerId, request)]);
    expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[0].name).toBe(name);
    expect(await createViaAction(owner.ownerId, { ...request, name, audience: 'organization_private' })).toEqual(attempts[0]);

    const otherTicket = await createTicket(tenant, clientId);
    for (const result of [
      await createTicketConversation(owner.ownerId, { ...request, name: 'Different name' }),
      await createTicketConversation(otherTicket.ownerId, request),
    ]) {
      expect(result).toEqual({ ok: false, code: 'CONVERSATION_OPERATION_CONFLICT' });
    }
    expect(await rows(tenant)).toHaveLength(1);
  });

  it('honors rollout and kill-switch state and reads stored unregistered kinds as read-only', async () => {
    const { owner, tech, tenant } = await world();
    signIn(tech);
    const stored = await createViaAction(owner.ownerId);
    const unknownKindId = await storeRow(owner, { kind: 'email' });
    await seedConversationThread(owner, unknownKindId, 'organization_private', 'Stored email text');
    const before = await rows(tenant);

    setFlag(false);
    expect(await getTicketConversationCreationAudiences(owner.ownerId)).toEqual([]);
    expect(await createTicketConversation(owner.ownerId, actionInput())).toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    expect(await listTicketConversations(owner.ownerId)).toHaveLength(2);
    expect(await getTicketConversation(owner.ownerId, stored.conversationId)).toMatchObject({ conversation: stored, messages: [] });
    expect(await getTicketConversation(owner.ownerId, unknownKindId)).toMatchObject({
      conversation: { kind: 'email', kindRegistered: false, canPost: false },
      messages: [{ note: 'Stored email text' }, { note: 'Stored email text reply' }],
    });

    setFlag(true);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    expect(await getTicketConversationCreationAudiences(owner.ownerId)).toEqual([]);
    expect(await createTicketConversation(owner.ownerId, actionInput())).toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    expect(await listTicketConversations(owner.ownerId)).toEqual([]);
    expect(await getTicketConversation(owner.ownerId, stored.conversationId)).toBeNull();
    expect(await rows(tenant)).toEqual(before);
  });

  it('keeps cross-tenant shared tickets unsupported for both parties', async () => {
    const customer = await world();
    const sponsor = await world();
    signIn(customer.tech);
    const stored = await createViaAction(customer.owner.ownerId);
    await shareTicket(customer.owner, sponsor.tenant, { escalation: 'live', mode: 'escalation_only' });
    for (const actor of [customer.tech, sponsor.tech]) {
      signIn(actor);
      expect(await getTicketConversationCreationAudiences(customer.owner.ownerId)).toEqual([]);
      expect(await listTicketConversations(customer.owner.ownerId)).toEqual([]);
      expect(await getTicketConversation(customer.owner.ownerId, stored.conversationId)).toBeNull();
      expect(await createTicketConversation(customer.owner.ownerId, actionInput())).toEqual({
        ok: false, code: actor === customer.tech ? 'CONVERSATION_NOT_SUPPORTED' : 'CONVERSATION_NOT_FOUND',
      });
    }
  });

  it('creates only a container and reads without native comment, notification, email or SLA writes', async () => {
    const { owner, tech, tenant } = await world();
    signIn(tech);
    const sideEffectTables = [
      'tickets', 'comments', 'comment_threads', 'internal_notifications', 'notification_logs',
      'ticket_comment_email_deliveries', 'email_sending_logs', 'email_reply_tokens', 'sla_audit_log', 'sla_notifications_sent',
    ];
    const snapshot = () => Promise.all(sideEffectTables.map((table) => db(table).where({ tenant }).select('*')));
    const before = await snapshot();
    const writes: string[] = [];
    const recordWrite = (query: { method: string; sql: string }) => {
      if (['insert', 'update', 'del'].includes(query.method)) writes.push(query.sql);
    };
    appDb.on('query', recordWrite);
    try {
      const opened = await createViaAction(owner.ownerId);
      expect(await getTicketConversation(owner.ownerId, opened.conversationId)).toEqual({ conversation: opened, messages: [] });
    } finally {
      appDb.removeListener('query', recordWrite);
    }
    expect(writes).toEqual([expect.stringMatching(/^insert into "conversations"/)]);
    expect(await snapshot()).toEqual(before);
  });
});
