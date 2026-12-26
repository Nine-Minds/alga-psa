/**
 * T002 and T006 (ticket conversations): the conversation engine, the native ticket access provider
 * and the capability guard against a really migrated Postgres (FAILS when the database is
 * unreachable). No action, route, job or inbound handler exists yet, so "closed everywhere" is
 * proven at the guard and the primitives those will call.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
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
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { registerTicketConversationAccess } from '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import { isTicketSharedAcrossTenants } from '@alga-psa/tickets/lib/conversations/sharedTicket';
import { loadCoManagedGrantFacts } from '@alga-psa/co-managed/sharedWork';
import { effectiveCoManagedGrant, type CoManagedVisibilityMode } from '@alga-psa/co-managed/policy';

const harness = vi.hoisted(() => ({ admin: undefined as unknown }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => harness.admin }));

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
