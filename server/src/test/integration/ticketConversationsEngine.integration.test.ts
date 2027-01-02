/**
 * T002, T006, T008, T009, T010, T011, T012, T016 and the attention clauses of T014
 * against migrated PostgreSQL.
 */
import { GET as getOpenEmailConversationCount } from '../../app/api/tickets/[id]/open-email-conversations/route';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';
import Handlebars from 'handlebars';
import { principalApiKeyPrefix } from '@alga-psa/types';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { insertBoundStripeCustomer } from '../../../test-utils/stripeCustomerFixtures';
import { registerFeatureFlagChecker } from '@alga-psa/core';
import { evaluateCapability, invalidateCapability } from '@alga-psa/core/capability';
import { withTransaction } from '@alga-psa/db';
import { TenantEmailService, type EmailSendResult } from '@alga-psa/email';
import { dispatchConversationNotification, reconcileConversationNotifications } from '../../lib/notifications/conversationNotificationDelivery';
import {
  convertToWorkflowEvent, EventSchemas, getWorkflowEventSchemaRef, workflowEventPayloadSchemas,
  type Event,
} from '@alga-psa/event-schemas';
import {
  filterVisibleWorkflowEvents, filterVisibleWorkflowSchemaRefs, getHiddenWorkflowEventTypes,
  isWorkflowEventVisibleForTenant,
} from '../../../../ee/packages/workflows/src/lib/featureGatedEvents';
import {
  acknowledgeConversationMessages, listConversationAttention, recordConversationMessageAttention, setConversationFollowing,
  setConversationStatus, type ConversationMessageOrigin,
  consumePreparedConversationDraft, discardConversationDraft, getConversationDraft, publishConversationDraft,
  registerConversationDraftExtensionField, saveConversationDraft,
  assertConversationPostable, INTERNAL_CONVERSATION_KIND, createConversation, getConversation, isTicketConversationsOpen, listConversations, publishConversationMessage, registerConversationKind, unregisterConversationKind,
  registerSharedConversationAccessProvider, reconcileConversationMessageEvents, requireTicketConversations, resolveConversationAccess,
  ticketConversationParticipants, unregisterConversationAccessProvider, unregisterSharedConversationAccessProvider,
  prepareConversationMessageFiles, prepareConversationShare, getConversationShareOrigin, savePreparedConversationDraft,
  registerConversationNotificationDispatcher, cleanupConversationFiles,
  type SaveConversationDraftInput, type ConversationActor, type ConversationOwnerRef, type CreateConversationInput,
} from '@alga-psa/conversations/server';
import {
  CONVERSATION_FILE_RETENTION_DAYS, prepareConversationFilePublication, readConversationFile,
  registerConversationFileRetention, unregisterConversationFileRetention, uploadConversationFile, type ConversationFileStorage,
} from '@alga-psa/conversations/files';
import { deleteConversationFileRows, removeDeletedConversationFiles } from '@alga-psa/conversations/files/ownerDeletion';
import { createConversationFileDownloadHandler } from '@alga-psa/conversations/files/download';
import { updateComment, deleteComment, findCommentById, findCommentsByTicketId } from '@alga-psa/tickets/actions/comment-actions/commentActions';
import { getCommentsReactionsBatch, toggleCommentReaction } from '@alga-psa/tickets/actions/comment-actions/commentReactionActions';
import Comment from '@alga-psa/tickets/models/comment';
import { deleteTicket } from '@alga-psa/tickets/actions/ticketActions';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { resetMutationAdmissionGate } from '@alga-psa/authorization/kernel/mutationAdmission';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { registerTicketConversationAccess } from '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import { isTicketSharedAcrossTenants } from '@alga-psa/tickets/lib/conversations/sharedTicket';
import { loadCoManagedGrantFacts } from '@alga-psa/co-managed/sharedWork';
import { effectiveCoManagedGrant, type CoManagedVisibilityMode } from '@alga-psa/co-managed/policy';
import {
  canReadTicketConversationAnchor, createTicketConversation, getTicketConversation, getTicketConversationActivity, getTicketConversationCreationAudiences, listTicketConversations,
  postTicketConversationMessage, replyToTicketConversationMessage,
  acknowledgeTicketConversationMessages, getTicketConversationAttention, setTicketConversationFollowing,
  setTicketConversationStatus, countOpenTicketEmailConversations,
  type CreateTicketConversationInput, type TicketConversationPublicationResult,
} from '@alga-psa/tickets/actions/ticketConversationActions';

import {
  consumePreparedTicketConversationDraft, discardTicketConversationDraft, getTicketConversationDraft,
  publishTicketConversationDraft, saveTicketConversationDraft,
  listTicketConversationShareFiles, listTicketConversationShareDetails, prepareTicketConversationShare,
} from '@alga-psa/tickets/actions/ticketConversationDraftActions';
import {
  describeTicketConversationFiles, searchTicketConversationMentions, uploadTicketConversationFile,
} from '@alga-psa/tickets/actions/ticketConversationComposerActions';
import { GET as downloadConversationFile } from '../../app/api/conversation-files/[fileId]/route';
import { GET as downloadDocumentRoute } from '../../app/api/documents/download/[fileId]/route';
import { registerCoManagedSeatPeopleProjector } from '@alga-psa/co-managed/seatPeopleProjection';
import { runMaintenanceJob } from '@alga-psa/jobs/fanout';
import { registerServerMaintenanceJobs } from '../../lib/jobs/registerServerMaintenanceJobs';

vi.mock('../../../../ee/server/src/lib/conversations/registerEmailConversationKind', () => {
  throw new Error('Community boot loaded the Enterprise email registration');
});
vi.mock('../../../../ee/server/src/components/tickets/conversationComposerModes', () => {
  throw new Error('Community boot loaded the Enterprise composer modes');
});
vi.mock('@alga-psa/ee-email-conversations', () => {
  throw new Error('Community boot loaded the Enterprise email engine');
});

const effects = vi.hoisted(() => ({
  publishEvent: vi.fn(),
  publishStoredWorkflowEvent: vi.fn(),
  sendEventEmail: vi.fn(),
  enqueue: vi.fn(),
  liveUpdate: vi.fn(),
  commentEvent: vi.fn(),
}));
vi.mock('@alga-psa/tickets/lib/liveUpdates', async (load) => ({
  ...await load<typeof import('@alga-psa/tickets/lib/liveUpdates')>(),
  publishTicketUpdate: effects.liveUpdate,
}));
vi.mock('@alga-psa/db/commentEventRegistry', async (load) => ({
  ...await load<typeof import('@alga-psa/db/commentEventRegistry')>(),
  publishCommentEvent: vi.fn(async (_trx, _entity, _payload, publish) => {
    effects.commentEvent();
    await publish();
  }),
}));
vi.mock('@alga-psa/event-bus/publishers', async (load) => ({
  ...await load<typeof import('@alga-psa/event-bus/publishers')>(),
  publishEvent: effects.publishEvent,
  publishStoredWorkflowEvent: effects.publishStoredWorkflowEvent,
}));
vi.mock('../../lib/notifications/EventEmailRetryQueue', async (load) => ({
  ...await load<typeof import('../../lib/notifications/EventEmailRetryQueue')>(),
  EventEmailRetryQueue: { getInstance: () => ({ isReady: () => true, enqueue: effects.enqueue }) },
}));
vi.mock('../../lib/notifications/sendEventEmail', async (load) => ({
  ...await load<typeof import('../../lib/notifications/sendEventEmail')>(),
  sendEventEmail: effects.sendEventEmail,
}));

const harness = vi.hoisted(() => ({
  admin: undefined as unknown, app: undefined as unknown, session: null as { tenant: string; user_id: string; user_type: string } | null,
  apiKeyOverride: undefined as unknown,
}));
const objects = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock('@alga-psa/conversations/files/storage', () => ({
  createConversationFileStorage: () => ({
    upload: async (path: string, content: Uint8Array) => { objects.set(path, new Uint8Array(content)); },
    download: async (path: string) => objects.get(path)!,
    delete: async (path: string) => { objects.delete(path); },
  }),
}));
// Deleted files are removed through the upload recovery, which uses the storage provider directly.
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ({
    delete: async (path: string) => { objects.delete(path); },
    download: async (path: string) => objects.get(path)!,
  }) },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => harness.admin }));
vi.mock('@alga-psa/db', async (load) => ({
  ...await load<typeof import('@alga-psa/db')>(),
  getConnection: async () => harness.app,
  createTenantKnex: async () => ({ knex: harness.app, tenant: harness.session?.tenant }),
}));
vi.mock('@alga-psa/auth', async (load) => ({
  ...await load<typeof import('@alga-psa/auth')>(),
  ...await import('@alga-psa/auth/withAuth'),
  ...await import('@alga-psa/authorization/rbac'),
  getSession: async () => harness.session && {
    user: { id: harness.session.user_id, tenant: harness.session.tenant, user_type: harness.session.user_type },
  },
  getApiKeyUserOverride: () => harness.apiKeyOverride,
  getCurrentUser: async () => harness.session,
}));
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
async function makeSeat(
  tenant: string, clientId: string, boardId: string, existingUser?: ConversationActor,
): Promise<ConversationActor> {
  const seat = existingUser ?? await createUser(tenant);
  const arrangementId = randomUUID();
  await insert('co_managed_seat_arrangements', {
    tenant, arrangement_id: arrangementId, client_id: clientId, allocation_id: randomUUID(), state: 'active',
  });
  await insert('co_managed_seat_board_scopes', { tenant, arrangement_id: arrangementId, board_id: boardId, can_create: true });
  await db.transaction(async (trx) => {
    // The seat invitation sets the marker before inserting the assignment on Citus.
    await trx('users').where({ tenant, user_id: seat.userId }).update({ seat_reader: true });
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
  effects.publishStoredWorkflowEvent.mockReset();
  flagOn = true;
  delete process.env.FORCE_CAPABILITIES;
  for (const effect of Object.values(effects)) effect.mockClear();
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

it('T029 serves the flag-on Community conversation journey without a paid composer mode', async () => {
  const { registerEmailConversationKindAtBoot } = await import('../../lib/conversations/emailConversationBoot');
  const { conversationComposerMode } = await import('@alga-psa/tickets/components/ticket/conversation/conversationComposers');
  await registerEmailConversationKindAtBoot();
  setFlag(true);
  const { owner, tech } = await world();
  const ticketId = owner.ownerId;
  signIn(tech);
  expect(await listTicketConversations(ticketId)).toEqual([]);
  const { conversationId } = await createViaAction(ticketId, actionInput({ name: 'Community triage' }));
  expect(await listTicketConversations(ticketId)).toMatchObject([{ conversationId, kind: 'internal' }]);
  expect(await getTicketConversation(ticketId, conversationId)).toMatchObject({ composer: 'internal', messages: [] });
  expect(conversationComposerMode('internal')).toBeNull();
  const draft = draftInput(0, 'Saved notes');
  expect(await saveTicketConversationDraft(ticketId, conversationId, draft)).toEqual({ ok: true, result: 1 });
  expect(await getTicketConversationDraft(ticketId, conversationId))
    .toEqual({ ok: true, result: { revision: 1, payload: draft.payload } });
  const post = await publishTicketConversationDraft(ticketId, conversationId, { revision: 1, operationId: randomUUID() });
  if (!post.ok) throw new Error(post.code);
  expect(await saveTicketConversationDraft(ticketId, conversationId, draftInput(2, 'A reply', post.result.commentId)))
    .toEqual({ ok: true, result: 3 });
  const reply = await publishTicketConversationDraft(ticketId, conversationId, { revision: 3, operationId: randomUUID() });
  if (!reply.ok) throw new Error(reply.code);
  expect(await getTicketConversation(ticketId, conversationId)).toMatchObject({
    messages: expect.arrayContaining([
      expect.objectContaining({ comment_id: post.result.commentId, author_type: 'internal' }),
      expect.objectContaining({ comment_id: reply.result.commentId, parent_comment_id: post.result.commentId }),
    ]),
  });
  expect(await getTicketConversationActivity(ticketId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ conversationId, commentId: reply.result.commentId }),
  ]));
  expect(await setTicketConversationFollowing(ticketId, conversationId, false)).toEqual({ ok: true });
  expect(await getTicketConversationAttention(ticketId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ conversationId, follow: 'off' }),
  ]));
  expect(await prepareConversationShare(appDb, tech, owner, {
    sourceCommentId: reply.result.commentId, destinationConversationId: null, expectedRevision: 0,
  })).toBe(1);
  expect(await getConversationDraft(appDb, tech, owner, null)).toMatchObject({
    revision: 1, payload: { content: expect.stringContaining('A reply') },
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

function signIn(actor: ConversationActor, userType = 'internal') {
  harness.session = { tenant: actor.tenant, user_id: actor.userId, user_type: userType };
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

describe('S17: authorized ticket activity and message anchors', () => {
  it('checks native shared-ticket anchors independently of named admission', async () => {
    const { tenant, clientId, tech } = await world();
    const sponsor = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const id = owner.ownerId;
    const seat = await makeSeat(tenant, clientId, boardId);
    const otherSeat = await makeSeat(tenant, await createClient(tenant), boardId);
    const main = await seedConversationThread(owner, null, null, 'Original report');
    const hidden = await seedConversationThread(owner, null, 'organization_private', 'Staff note');
    const other = await seedConversationThread(await createTicket(tenant, clientId), null, null, 'Other ticket');
    const foreign = await seedConversationThread(sponsor.owner, null, null, 'Other tenant');
    const deleted = await seedConversationThread(owner, null, null, 'Deleted report');
    const scheduled = await seedConversationThread(owner, null, null, 'Scheduled update');
    const token = await seedConversationThread(owner, null, null, '[ALGA-REPLY-TOKEN fixture]');
    await db('comments').where({ tenant, comment_id: deleted.reply }).update({ deleted_at: new Date() });
    await db('comments').where({ tenant, comment_id: scheduled.reply }).update({ publish_state: 'scheduled' });

    await shareTicket(owner, sponsor.tenant, { escalation: 'live', mode: 'escalation_only' });
    expect(await resolveConversationAccess(owner, tech, { db })).toEqual({ status: 'unsupported' });
    signIn(tech);
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(true);
    expect(await getTicketConversationCreationAudiences(id)).toEqual([]);

    // A named thread may already exist when a ticket becomes shared.
    const namedId = await storeRow(owner, { name: 'Private investigation' });
    const named = await seedConversationThread(owner, namedId, 'organization_private', 'Private findings');
    for (const flag of [true, false]) {
      setFlag(flag);
      expect(await listTicketConversations(id)).toEqual([]);
      expect(await getTicketConversation(id, namedId, named.reply)).toBeNull();
      expect(await getTicketConversationActivity(id)).toBeNull();
      expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(true);
      expect(await canReadTicketConversationAnchor(id, hidden.reply)).toBe(true);
      for (const denied of [randomUUID(), other.reply, foreign.reply, deleted.reply, scheduled.reply, token.root, named.reply]) {
        expect(await canReadTicketConversationAnchor(id, denied)).toBe(false);
      }
    }

    signIn(seat);
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(true);
    expect(await canReadTicketConversationAnchor(id, hidden.reply)).toBe(false);
    for (const denied of [otherSeat, sponsor.tech, await createUser(tenant, [])]) {
      signIn(denied);
      expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(false);
    }

    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    invalidateCapability('ticket-conversations');
    signIn(tech);
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(false);
  });

  it('revokes both private destinations when the same staff reader becomes a seat technician', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const id = owner.ownerId;
    const first = await storeRow(owner, { name: 'Private investigation' });
    const second = await storeRow(owner, { name: 'Private handoff' });
    const shared = await storeRow(owner, { name: 'Shared follow-up', audience: 'shared_it' });
    await seedConversationThread(owner, first, 'organization_private', 'Private findings');
    await seedConversationThread(owner, second, 'organization_private', 'Private notes');
    const sharedThread = await seedConversationThread(owner, shared, 'shared_it', 'Shared findings');

    signIn(tech);
    expect((await listTicketConversations(id)).map(({ conversationId }) => conversationId).sort()).toEqual(
      [first, second, shared].sort(),
    );
    await makeSeat(tenant, clientId, boardId, tech);
    expect(await getTicketConversation(id, first)).toBeNull();
    expect(await getTicketConversation(id, second)).toBeNull();
    expect(await getTicketConversation(id, randomUUID())).toBeNull();
    expect((await listTicketConversations(id)).map(({ conversationId }) => conversationId)).toEqual([shared]);
    expect((await getTicketConversationActivity(id))?.map(({ commentId }) => commentId)).toEqual(
      [sharedThread.root, sharedThread.reply],
    );
  });

  it('includes every published reply in deterministic order and filters each audience, ticket and tenant', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const id = owner.ownerId;
    const seat = await makeSeat(tenant, clientId, boardId);
    const otherSeat = await makeSeat(tenant, await createClient(tenant), boardId);
    const foreign = await world();
    const other = await createTicket(tenant, clientId, boardId);
    const plain = await createTicket(tenant, clientId, boardId);
    const main = await seedConversationThread(owner, null, null, 'Main');
    const privateMain = await seedConversationThread(owner, null, 'organization_private', 'Private main');

    signIn(tech);
    expect(await getTicketConversationActivity(id)).toBeNull();
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(true);

    const shared = await createViaAction(id, actionInput({ name: 'Shared', audience: 'shared_it' }));
    const secret = await createViaAction(id, actionInput({ name: 'Secret' }));
    const sharedThread = await seedConversationThread(owner, shared.conversationId, 'shared_it', 'Shared');
    const privateThread = await seedConversationThread(owner, secret.conversationId, 'organization_private', 'Secret');
    const longThread = Array.from({ length: 125 }, () => randomUUID()).sort();
    await db('comments').insert(longThread.map((commentId) => ({
      tenant, ticket_id: id, thread_id: main.threadId, comment_id: commentId, parent_comment_id: main.root,
      is_internal: false, is_resolution: false, note: 'Additional reply', created_at: new Date('2026-12-27T00:00:00Z'),
    })));
    const otherMain = await seedConversationThread(other, null, null, 'Another ticket');
    await seedConversationThread(other, await storeRow(other), 'organization_private', 'Another conversation');
    await seedConversationThread(foreign.owner, await storeRow(foreign.owner), 'organization_private', 'Foreign');
    await db('comments').where({ tenant, comment_id: privateThread.reply }).update({ deleted_at: new Date() });

    const staff = (await getTicketConversationActivity(id))!;
    expect(staff.map(({ commentId }) => commentId)).toEqual([
      ...[main.root, privateMain.root, sharedThread.root, privateThread.root].sort(),
      ...[main.reply, privateMain.reply, sharedThread.reply].sort(), ...longThread,
    ]);
    expect(staff.find(({ commentId }) => commentId === main.reply)).toMatchObject({
      note: 'Main reply', conversationId: null, conversationName: null,
    });
    expect(staff.find(({ commentId }) => commentId === sharedThread.reply)).toMatchObject({
      note: 'Shared reply', conversationId: shared.conversationId, conversationName: 'Shared',
    });
    expect(await getTicketConversationActivity(plain.ownerId)).toBeNull();
    expect(await canReadTicketConversationAnchor(id, otherMain.reply)).toBe(false);
    expect(await canReadTicketConversationAnchor(id, sharedThread.reply)).toBe(false);
    expect(await canReadTicketConversationAnchor(id, 'malformed')).toBe(false);

    setFlag(false);
    signIn(seat);
    const visible = (await getTicketConversationActivity(id))!;
    expect(visible.map(({ commentId }) => commentId)).toEqual([
      ...[main.root, sharedThread.root].sort(), ...[main.reply, sharedThread.reply].sort(), ...longThread,
    ]);
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(true);
    expect(await canReadTicketConversationAnchor(id, privateMain.reply)).toBe(false);
    expect(await getTicketConversation(id, secret.conversationId)).toBeNull();
    expect(await getTicketConversation(id, randomUUID())).toBeNull();
    expect(await getTicketConversation(id, shared.conversationId, sharedThread.reply)).not.toBeNull();
    expect(await getTicketConversation(id, shared.conversationId, privateThread.root)).toBeNull();
    expect(await getTicketConversation(id, shared.conversationId, 'malformed')).toBeNull();
    expect(await getTicketConversationActivity(id, main.reply)).toEqual(visible);
    expect(await getTicketConversationActivity(id, privateMain.reply)).toBeNull();

    for (const actor of [otherSeat, foreign.tech]) {
      signIn(actor);
      expect(await getTicketConversationActivity(id)).toBeNull();
      expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(false);
    }
    await db('users').where({ tenant, user_id: seat.userId }).update({ is_inactive: true });
    signIn(seat);
    expect(await getTicketConversationActivity(id)).toBeNull();
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(false);

    signIn(tech);
    expect(await getTicketConversationActivity(id)).toEqual(staff);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    invalidateCapability('ticket-conversations');
    expect(await getTicketConversationActivity(id)).toBeNull();
    expect(await canReadTicketConversationAnchor(id, main.reply)).toBe(false);
  });
});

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
      const before = await publicationState(tenant);
      const [parent] = (await getTicketConversation(ticketId, shared.conversationId))!.messages;
      expect(await postTicketConversationMessage(ticketId, shared.conversationId, messageInput()))
        .toEqual({ ok: false, code: 'CONVERSATION_FORBIDDEN' });
      expect(await replyToTicketConversationMessage(ticketId, shared.conversationId, {
        ...messageInput(), parentCommentId: parent.comment_id,
      })).toEqual({ ok: false, code: 'CONVERSATION_FORBIDDEN' });
      expect(await publicationState(tenant)).toEqual(before);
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
    expect(await listTicketConversations(ticketId)).toEqual([]);
    expect(await getTicketConversation(ticketId, shared.conversationId)).toBeNull();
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
      expect(await getTicketConversation(owner.ownerId, opened.conversationId)).toEqual({
        conversation: opened, messages: [], composer: 'internal', messagesEditable: true, maxFileBytes: expect.any(Number), userNames: {},
      });
    } finally {
      appDb.removeListener('query', recordWrite);
    }
    expect(writes).toEqual([
      expect.stringMatching(/^insert into "conversations"/), expect.stringMatching(/^insert into "conversation_participants"/),
    ]);
    expect(await snapshot()).toEqual(before);
  });
});

const messageInput = (content = 'Named note') => ({ operationId: randomUUID(), content });

function published(result: TicketConversationPublicationResult) {
  if (!result.ok) throw new Error(result.code);
  return result.publication;
}

function publicationState(tenant: string, connection: Knex | Knex.Transaction = db) {
  return Promise.all([
    connection('conversation_message_publications').where({ tenant }).orderBy('operation_id'),
    connection('comment_threads').where({ tenant }).orderBy('thread_id'),
    connection('comments').where({ tenant }).orderBy('comment_id'),
  ]);
}

function mention(...userIds: string[]) {
  return JSON.stringify([{ type: 'paragraph', content: userIds.map((userId) => ({
    type: 'mention', props: { userId },
  })) }]);
}

describe('T008: post and reply through the ticket actions', () => {
  it('admits staff and eligible seats, enforces mention visibility and keeps denied destinations private', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const { ownerId } = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    const otherSeat = await makeSeat(tenant, await createClient(tenant), boardId);
    const reader = await createUser(tenant, ['read']);
    const unreadable = await createUser(tenant, []);
    const revoked = await createUser(tenant);
    await db('users').where({ tenant, user_id: revoked.userId }).update({ is_inactive: true });
    const stranger = await world();
    // Keep the other tenant participating to prove ticket denial independently of the gate.
    await storeRow(stranger.owner);

    signIn(tech);
    const secret = (await createViaAction(ownerId, actionInput({ name: 'Private discussion' }))).conversationId;
    const shared = (await createViaAction(ownerId, actionInput({ audience: 'shared_it' }))).conversationId;

    setFlag(false);
    const privateMessage = published(await postTicketConversationMessage(ownerId, secret, messageInput(mention(reader.userId))));
    published(await replyToTicketConversationMessage(ownerId, secret, {
      ...messageInput('Private reply'), parentCommentId: privateMessage.commentId,
    }));
    const sharedRoot = published(await postTicketConversationMessage(ownerId, shared, messageInput(mention(seat.userId))));

    signIn(seat);
    const seatRoot = published(await postTicketConversationMessage(ownerId, shared, messageInput(mention(tech.userId))));
    published(await replyToTicketConversationMessage(ownerId, shared, {
      ...messageInput('Seat reply'), parentCommentId: sharedRoot.commentId,
    }));
    expect(await getTicketConversation(ownerId, shared)).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ comment_id: seatRoot.commentId, user_id: seat.userId }),
        expect.objectContaining({ parent_comment_id: sharedRoot.commentId, user_id: seat.userId }),
      ]),
    });
    expect(await listTicketConversations(ownerId)).toMatchObject([{ conversationId: shared }]);
    expect(await getTicketConversation(ownerId, secret)).toBeNull();

    const before = await publicationState(tenant);
    const strangerBefore = await publicationState(stranger.tenant);
    for (const [actor, conversationId, parentCommentId, code] of [
      [seat, secret, privateMessage.commentId, 'CONVERSATION_NOT_FOUND'],
      [otherSeat, shared, sharedRoot.commentId, 'CONVERSATION_NOT_FOUND'],
      [stranger.tech, shared, sharedRoot.commentId, 'CONVERSATION_NOT_FOUND'],
      [revoked, secret, privateMessage.commentId, 'CONVERSATION_NOT_FOUND'],
      [reader, secret, privateMessage.commentId, 'CONVERSATION_FORBIDDEN'],
    ] as const) {
      signIn(actor);
      expect(await postTicketConversationMessage(ownerId, conversationId, messageInput())).toEqual({ ok: false, code });
      expect(await replyToTicketConversationMessage(ownerId, conversationId, { ...messageInput(), parentCommentId }))
        .toEqual({ ok: false, code });
      if (code === 'CONVERSATION_NOT_FOUND') {
        expect(await getTicketConversation(ownerId, conversationId)).toBeNull();
      }
    }

    signIn(tech);
    for (const recipient of [seat.userId, unreadable.userId, revoked.userId, stranger.tech.userId, '@everyone']) {
      const request = messageInput(mention(recipient));
      expect(await postTicketConversationMessage(ownerId, secret, request))
        .toEqual({ ok: false, code: 'CONVERSATION_MENTION_NOT_ALLOWED' });
      expect(await replyToTicketConversationMessage(ownerId, secret, { ...request, parentCommentId: privateMessage.commentId }))
        .toEqual({ ok: false, code: 'CONVERSATION_MENTION_NOT_ALLOWED' });
    }
    expect(await postTicketConversationMessage(ownerId, shared, messageInput(mention(otherSeat.userId))))
      .toEqual({ ok: false, code: 'CONVERSATION_MENTION_NOT_ALLOWED' });
    const tableMention = JSON.stringify([{ type: 'table', content: {
      type: 'tableContent', rows: [{ cells: [[{ type: 'mention', props: { userId: seat.userId } }]] }],
    } }]);
    expect(await postTicketConversationMessage(ownerId, secret, messageInput(tableMention)))
      .toEqual({ ok: false, code: 'CONVERSATION_MENTION_NOT_ALLOWED' });

    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    expect(await postTicketConversationMessage(ownerId, secret, messageInput()))
      .toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    expect(await replyToTicketConversationMessage(ownerId, secret, { ...messageInput(), parentCommentId: privateMessage.commentId }))
      .toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    expect(await publicationState(tenant)).toEqual(before);
    expect(await publicationState(stranger.tenant)).toEqual(strangerBefore);
  });

  it('refuses unregistered kinds, reviewed sends and shared tickets with no writes', async () => {
    const { tenant, owner, tech } = await world();
    signIn(tech);
    const email = await storeRow(owner, { kind: 'email' });
    const emailThread = await seedConversationThread(owner, email, 'organization_private', 'Email fixture');
    const internal = await storeRow(owner);
    const internalThread = await seedConversationThread(owner, internal, 'organization_private', 'Internal fixture');
    const before = await publicationState(tenant);
    const denied = async (conversationId: string, parentCommentId: string, code: string) => {
      expect(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput())).toEqual({ ok: false, code });
      expect(await replyToTicketConversationMessage(owner.ownerId, conversationId, { ...messageInput(), parentCommentId }))
        .toEqual({ ok: false, code });
    };

    const editable = async (conversationId: string) =>
      (await getTicketConversation(owner.ownerId, conversationId))?.messagesEditable;

    await denied(email, emailThread.root, 'CONVERSATION_KIND_UNAVAILABLE');
    expect(await editable(email)).toBe(false);
    registerConversationKind({
      kind: 'email',
      publish: 'reviewed_send',
      audiences: ['organization_private'],
      composer: 'email',
      prepareCreation: async () => {
        throw new Error('This fixture only exercises posting to an existing conversation');
      },
    });
    try {
      await denied(email, emailThread.root, 'CONVERSATION_KIND_UNAVAILABLE');
      expect(await editable(email)).toBe(false);
      expect(await editable(internal)).toBe(true);
      registerConversationKind({ kind: 'email', publish: 'post', audiences: ['organization_private'], composer: 'email' });
      await denied(email, emailThread.root, 'CONVERSATION_KIND_UNAVAILABLE');
      await shareTicket(owner, (await world()).tenant, { escalation: 'live', mode: 'escalation_only' });
      await denied(internal, internalThread.root, 'CONVERSATION_NOT_SUPPORTED');
    } finally {
      unregisterConversationKind('email');
    }
    expect(await publicationState(tenant)).toEqual(before);
  });
});

describe('named publication receipts', () => {
  it('requires an operation UUID and nonblank content before writing', async () => {
    const { tenant, owner, tech } = await world();
    signIn(tech);
    const { conversationId } = await createViaAction(owner.ownerId);
    for (const request of [{ ...messageInput(), operationId: '' }, messageInput('   '), messageInput('a\0b')]) {
      expect(await postTicketConversationMessage(owner.ownerId, conversationId, request))
        .toEqual({ ok: false, code: 'INVALID_CONVERSATION_MESSAGE' });
    }
    expect(await publicationState(tenant)).toEqual([[], [], []]);
  });

  it('replays posts and replies under concurrent and sequential submissions, and conflicts on changed requests', async () => {
    const { tenant, owner, tech } = await world();
    signIn(tech);
    const { conversationId } = await createViaAction(owner.ownerId);
    const other = await createViaAction(owner.ownerId, actionInput({ name: 'Other' }));
    const postInput = messageInput();
    const post = () => postTicketConversationMessage(owner.ownerId, conversationId, postInput);
    const posts = await Promise.all([post(), post(), post()]);
    const root = published(posts[0]);
    expect(posts).toEqual(Array(3).fill(posts[0]));
    expect(await post()).toEqual(posts[0]);

    const replyInput = { ...messageInput('Reply'), parentCommentId: root.commentId };
    const reply = () => replyToTicketConversationMessage(owner.ownerId, conversationId, replyInput);
    const replies = await Promise.all([reply(), reply(), reply()]);
    const child = published(replies[0]);
    expect(replies).toEqual(Array(3).fill(replies[0]));
    expect(await reply()).toEqual(replies[0]);
    expect(child.threadId).toBe(root.threadId);
    expect(child.commentId).not.toBe(root.commentId);
    const before = await publicationState(tenant);
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(2);
    expect(before.map((records) => records.length)).toEqual([2, 1, 2]);
    expect(before[1][0].reply_count).toBe(1);

    const conflict = { ok: false, code: 'CONVERSATION_OPERATION_CONFLICT' };
    expect(await postTicketConversationMessage(owner.ownerId, conversationId, { ...postInput, content: 'Changed' })).toEqual(conflict);
    expect(await postTicketConversationMessage(owner.ownerId, other.conversationId, postInput)).toEqual(conflict);
    expect(await replyToTicketConversationMessage(owner.ownerId, conversationId, { ...replyInput, parentCommentId: child.commentId }))
      .toEqual(conflict);
    signIn(await createUser(tenant));
    expect(await post()).toEqual(conflict);
    signIn(tech);
    await db('users').where({ tenant, user_id: tech.userId }).update({ is_inactive: true });
    expect(await post()).toEqual({ ok: false, code: 'CONVERSATION_NOT_FOUND' });
    expect(await reply()).toEqual({ ok: false, code: 'CONVERSATION_NOT_FOUND' });
    expect(await publicationState(tenant)).toEqual(before);
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(2);

    const foreign = await world();
    signIn(foreign.tech);
    const foreignDestination = await createViaAction(foreign.owner.ownerId);
    const foreignRoot = published(await postTicketConversationMessage(foreign.owner.ownerId, foreignDestination.conversationId, postInput));
    expect(foreignRoot.commentId).not.toBe(root.commentId);
    expect((await publicationState(foreign.tenant)).map((records) => records.length)).toEqual([1, 1, 1]);
  });

  it('rejects malformed, missing, unpublished, deleted, main-stream, wrong conversation, ticket and tenant parents', async () => {
    const { tenant, clientId, owner, tech } = await world();
    signIn(tech);
    const { conversationId } = await createViaAction(owner.ownerId);
    const other = await createViaAction(owner.ownerId);
    const otherTicket = await createTicket(tenant, clientId);
    const foreign = await world();
    const main = await seedConversationThread(owner, null, null, 'Native');
    const wrongConversation = await seedConversationThread(owner, other.conversationId, 'organization_private', 'Other');
    const wrongTicket = await seedConversationThread(otherTicket, await storeRow(otherTicket), 'organization_private', 'Other ticket');
    const wrongTenant = await seedConversationThread(foreign.owner, await storeRow(foreign.owner), 'organization_private', 'Other tenant');
    const invalid = await seedConversationThread(owner, conversationId, 'organization_private', 'Invalid');
    await db('comments').where({ tenant, comment_id: invalid.root }).update({ deleted_at: new Date() });
    await db('comments').where({ tenant, comment_id: invalid.reply }).update({ publish_state: 'scheduled' });

    const before = await publicationState(tenant);
    const foreignBefore = await publicationState(foreign.tenant);
    for (const parentCommentId of ['', randomUUID(), main.root, wrongConversation.root, wrongTicket.root,
      wrongTenant.root, invalid.root, invalid.reply]) {
      expect(await replyToTicketConversationMessage(owner.ownerId, conversationId, { ...messageInput(), parentCommentId }))
        .toEqual({ ok: false, code: 'CONVERSATION_PARENT_NOT_FOUND' });
    }
    expect(await publicationState(tenant)).toEqual(before);
    expect(await publicationState(foreign.tenant)).toEqual(foreignBefore);
    expect(effects.publishStoredWorkflowEvent).not.toHaveBeenCalled();
  });

  it('rolls back a claimed operation and root thread when the message insert fails, then accepts the same operation', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const request = messageInput();
    const before = await publicationState(tenant);

    await db.transaction(async (trx) => {
      // Isolate the failure to this test transaction. The real writer inserts the thread
      // before PostgreSQL rejects the message, and its savepoint must undo both earlier writes.
      await trx.raw('ALTER TABLE comments ADD CONSTRAINT reject_s7_fixture CHECK (false) NOT VALID');
      await expect(publishConversationMessage(trx, tech, owner, conversationId, request, null))
        .rejects.toMatchObject({ code: '23514', constraint: 'reject_s7_fixture' });
      expect(await publicationState(tenant, trx)).toEqual(before);
      await trx.raw('ALTER TABLE comments DROP CONSTRAINT reject_s7_fixture');
      expect(effects.publishStoredWorkflowEvent).not.toHaveBeenCalled();
    });

    signIn(tech);
    published(await postTicketConversationMessage(owner.ownerId, conversationId, request));
    expect((await publicationState(tenant)).map((records) => records.length)).toEqual([1, 1, 1]);
  });
});

describe('T009: named publications leave the ticket stream, operations and email alone', () => {
  it.each(['open', 'done'])('publishes a root and reply and preserves a conversation in %s state', async (status) => {
    const { tenant, clientId, owner, tech } = await world();
    const ticketId = owner.ownerId;
    const child = await createTicket(tenant, clientId);
    const date = new Date('2026-12-24T12:00:00Z');
    const statusId = randomUUID();
    await insert('statuses', { tenant, status_id: statusId, name: 'In progress', status_type: 'ticket', is_closed: false,
      order_number: 1, created_by: tech.userId });
    await db('tickets').where({ tenant, ticket_id: ticketId }).update({
      status_id: statusId, response_state: 'awaiting_internal',
      sla_started_at: new Date('2026-12-24T11:00:00Z'), sla_response_at: date, sla_response_met: true,
      sla_response_due_at: new Date('2026-12-24T13:00:00Z'), sla_resolution_due_at: new Date('2026-12-30T12:00:00Z'),
      sla_total_pause_minutes: 15, sla_paused_at: new Date('2026-12-25T12:00:00Z'),
    });
    await db('tickets').where({ tenant, ticket_id: child.ownerId }).update({
      master_ticket_id: ticketId, status_id: statusId, response_state: 'awaiting_client',
    });
    await insert('ticket_bundle_settings', { tenant, master_ticket_id: ticketId, mode: 'sync_updates', reopen_on_child_reply: true });
    await insert('sla_audit_log', { tenant, ticket_id: ticketId, event_type: 'response_recorded', created_at: date });
    const native = await seedConversationThread(owner, null, null, 'Native comment');
    const conversationId = await storeRow(owner, { status });
    const snapshot = () => Promise.all([
      db('tickets').where({ tenant }).orderBy('ticket_id'),
      // Posting moves only the attention counter on the container.
      db('conversations').where({ tenant, conversation_id: conversationId }).first()
        .then(({ attention_version: _attention, ...row }) => row),
      db('sla_audit_log').where({ tenant }).orderBy('log_id'),
      db('sla_notifications_sent').where({ tenant }),
      db('ticket_bundle_settings').where({ tenant }),
      db('ticket_bundle_mirrors').where({ tenant }),
      db('ticket_bundle_status_propagations').where({ tenant }),
      db('ticket_comment_email_deliveries').where({ tenant }),
      db('comment_threads').where({ tenant }).whereNull('conversation_id').orderBy('thread_id'),
      Comment.getAllbyTicketId(appDb, tenant, ticketId),
    ]);
    const before = await snapshot();
    const mutations: string[] = [];
    const captureMutation = ({ sql }: { sql: string }) => {
      const match = sql.match(/^(?:insert into|update|delete from) "([^"]+)"/i);
      if (match) mutations.push(match[1]);
    };
    effects.publishEvent.mockClear();
    effects.sendEventEmail.mockClear();
    effects.enqueue.mockClear();

    signIn(tech);
    const request = messageInput('Named root');
    let root, reply;
    appDb.on('query', captureMutation);
    db.on('query', captureMutation);
    try {
      root = published(await postTicketConversationMessage(ticketId, conversationId, request));
      const replyInput = { ...messageInput('Named reply'), parentCommentId: root.commentId };
      reply = published(await replyToTicketConversationMessage(ticketId, conversationId, replyInput));
      expect(published(await postTicketConversationMessage(ticketId, conversationId, request))).toEqual(root);
      expect(published(await replyToTicketConversationMessage(ticketId, conversationId, replyInput))).toEqual(reply);
    } finally {
      appDb.removeListener('query', captureMutation);
      db.removeListener('query', captureMutation);
    }
    expect([...new Set(mutations)].sort()).toEqual([
      'comment_threads', 'comments', 'conversation_message_events', 'conversation_message_publications',
      'conversation_participants', 'conversations',
    ]);
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(2);
    expect(effects.publishEvent).not.toHaveBeenCalled();
    expect(effects.sendEventEmail).not.toHaveBeenCalled();
    expect(effects.enqueue).not.toHaveBeenCalled();

    const detail = await getTicketConversation(ticketId, conversationId);
    expect(detail?.conversation.status).toBe(status);
    expect(detail?.messages).toHaveLength(2);
    expect(detail?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ comment_id: root.commentId, thread_id: root.threadId, parent_comment_id: null,
        user_id: tech.userId, note: 'Named root' }),
      expect.objectContaining({ comment_id: reply.commentId, thread_id: root.threadId, parent_comment_id: root.commentId,
        user_id: tech.userId, note: 'Named reply' }),
    ]));
    expect(await db('comment_threads').where({ tenant, thread_id: root.threadId }).first()).toMatchObject({
      ticket_id: ticketId, conversation_id: conversationId, collaboration_audience: 'organization_private', is_internal: true,
      created_by: tech.userId, root_comment_id: root.commentId, reply_count: 1,
    });
    const named = await db('comments').where({ tenant, ticket_id: ticketId, thread_id: root.threadId });
    expect(named).toHaveLength(2);
    for (const message of named) {
      expect(message).toMatchObject({ author_type: 'internal', is_internal: true, publish_state: 'published', user_id: tech.userId });
    }
    const after = await snapshot();
    expect(after).toEqual(before);
    expect((after[9] as Array<{ comment_id: string }>).map((comment) => comment.comment_id).sort())
      .toEqual([native.root, native.reply].sort());
  });
});

/** A tenant with one conversation, its author `tech` and a second technician `peer`. */
async function attentionWorld() {
  const base = await world();
  const peer = await createUser(base.tenant);
  const conversation = await createConversation(db, base.tech, base.owner, input());
  return { ...base, peer, conversationId: conversation.conversationId };
}

type AttentionWorld = Awaited<ReturnType<typeof attentionWorld>>;

const post = (w: AttentionWorld, actor: ConversationActor, conversationId = w.conversationId,
  connection: Knex | Knex.Transaction = db, request = messageInput(), parentCommentId: string | null = null) =>
  publishConversationMessage(connection, actor, w.owner, conversationId, request, parentCommentId);

const viewerState = async (w: AttentionWorld, actor: ConversationActor, conversationId = w.conversationId) =>
  (await listConversationAttention(db, actor, w.owner)).find((row) => row.conversationId === conversationId)!;

const ack = (w: AttentionWorld, actor: ConversationActor, commentIds: string[], conversationId = w.conversationId) =>
  acknowledgeConversationMessages(db, actor, w.owner, conversationId, commentIds);

const events = (tenant: string, conversationId: string) =>
  db('conversation_message_events').where({ tenant, conversation_id: conversationId }).orderBy('position');

const attentionState = (tenant: string) => Promise.all([
  db('conversations').where({ tenant }).orderBy('conversation_id'),
  db('conversation_message_events').where({ tenant }).orderBy(['conversation_id', 'position']),
  db('conversation_participants').where({ tenant }).orderBy(['conversation_id', 'user_id']),
]);

/** A message some other writer stored in the conversation, not yet recorded for attention. */
async function storeMessage(w: AttentionWorld, overrides: Record<string, unknown> = {}) {
  const thread = await seedConversationThread(w.owner, w.conversationId, 'organization_private', 'Stored');
  if (Object.keys(overrides).length) await db('comments').where({ tenant: w.tenant, comment_id: thread.root }).update(overrides);
  return thread.root;
}

const record = (w: AttentionWorld, commentId: string, origin: ConversationMessageOrigin, authorUserId: string | null = null) =>
  db.transaction((trx) => recordConversationMessageAttention(trx, {
    tenant: w.tenant, conversationId: w.conversationId, commentId, origin, authorUserId, occurredAt: new Date(),
  }));

describe('T014: unread state', () => {
  it('is separate per conversation and per viewer, and never counts the viewer\'s own messages', async () => {
    const w = await attentionWorld();
    const second = (await createConversation(db, w.tech, w.owner, input({ name: 'Second' }))).conversationId;
    const third = await createUser(w.tenant, ['read']);
    const first = await post(w, w.tech);
    await post(w, w.tech, second);

    expect(await viewerState(w, w.tech)).toMatchObject({ unreadCount: 0, readPosition: 0, follow: 'on' });
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 1, readPosition: 0, follow: 'default' });

    await ack(w, w.peer, [first.commentId]);
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 0, readPosition: 1, follow: 'default' });
    expect(await viewerState(w, w.peer, second)).toMatchObject({ unreadCount: 1, readPosition: 0 });
    expect(await viewerState(w, third)).toMatchObject({ unreadCount: 1, readPosition: 0 });

    // Posting does not mark what came before as read.
    await post(w, w.tech);
    await post(w, w.peer);
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 1, readPosition: 1 });
    expect(await viewerState(w, w.tech)).toMatchObject({ unreadCount: 1, readPosition: 0 });
  });

  it('moves only forward under stale and concurrent acknowledgments, and leaves later messages unread', async () => {
    const w = await attentionWorld();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await post(w, w.tech)).commentId);

    // The screen showed the first four; the fifth arrived afterwards.
    await ack(w, w.peer, ids.slice(0, 4));
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 1, readPosition: 4 });
    await ack(w, w.peer, [ids[1]]);
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 1, readPosition: 4 });

    const other = await createUser(w.tenant);
    await Promise.all([ids[2], ids[4], ids[0], ids[3], ids[1]].map((id) => ack(w, other, [id])));
    expect(await viewerState(w, other)).toMatchObject({ unreadCount: 0, readPosition: 5 });
  });

  it('ignores ids from another conversation, ticket or tenant without saying so', async () => {
    const w = await attentionWorld();
    const mine = await post(w, w.tech);
    const second = (await createConversation(db, w.tech, w.owner, input({ name: 'Second' }))).conversationId;
    const elsewhere = await post(w, w.tech, second);
    const otherTicket = await createTicket(w.tenant, w.clientId);
    const otherTicketConversation = await createConversation(db, w.tech, otherTicket, input());
    const onOtherTicket = await publishConversationMessage(db, w.tech, otherTicket,
      otherTicketConversation.conversationId, messageInput(), null);
    const foreign = await attentionWorld();
    const onOtherTenant = await post(foreign, foreign.tech);
    const before = await attentionState(w.tenant);

    await ack(w, w.peer, [elsewhere.commentId, onOtherTicket.commentId, onOtherTenant.commentId, randomUUID(), 'latest', '']);
    await ack(w, w.peer, []);
    expect(await attentionState(w.tenant)).toEqual(before);

    await ack(w, w.peer, [onOtherTenant.commentId, mine.commentId, elsewhere.commentId]);
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 0, readPosition: 1 });
    expect(await viewerState(w, w.peer, second)).toMatchObject({ unreadCount: 1, readPosition: 0 });
  });

  it('does not count deleted messages', async () => {
    const w = await attentionWorld();
    const kept = await post(w, w.tech);
    const trailing = await post(w, w.tech);
    await ack(w, w.peer, [kept.commentId]);
    await db('comments').where({ tenant: w.tenant, comment_id: trailing.commentId }).update({ deleted_at: new Date() });
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 0, readPosition: 1 });
  });

  it('reads every conversation on a ticket in the same number of statements', async () => {
    const w = await attentionWorld();
    const statements = async () => {
      queries.length = 0;
      await listConversationAttention(db, w.peer, w.owner);
      return queries.filter((sql) => /"conversation/.test(sql)).length;
    };
    await post(w, w.tech);
    await statements(); // Warm the capability cache.
    const forOne = await statements();
    for (const name of ['Second', 'Third', 'Fourth']) {
      await post(w, w.tech, (await createConversation(db, w.tech, w.owner, input({ name }))).conversationId);
    }
    expect(await statements()).toBe(forOne);
  });
});

describe('T014: events', () => {
  it('gives concurrent posts and replies distinct, ordered positions without deadlocking', async () => {
    const w = await attentionWorld();
    const root = await post(w, w.tech);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => post(w, i % 2 ? w.peer : w.tech,
      w.conversationId, db, messageInput(), i % 3 ? null : root.commentId)));

    const stored = await events(w.tenant, w.conversationId);
    expect(stored.map((row) => row.position)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    expect(new Set(stored.map((row) => row.comment_id)))
      .toEqual(new Set([root, ...results].map((result) => result.commentId)));
    expect((await rows(w.tenant))[0]).toMatchObject({ attention_version: 13, revision: 1 });
  });

  it('holds a later position back until the earlier one has committed', async () => {
    const w = await attentionWorld();
    let second!: Promise<{ commentId: string }>;
    let settled = false;
    const first = await db.transaction(async (trx) => {
      const result = await post(w, w.tech, w.conversationId, trx);
      second = post(w, w.peer).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      return result;
    });
    const later = await second;
    expect((await events(w.tenant, w.conversationId)).map((row) => [row.position, row.comment_id]))
      .toEqual([[1, first.commentId], [2, later.commentId]]);
  });

  it('records nothing for a replay, so follow choice and Done state stand', async () => {
    const w = await attentionWorld();
    const request = messageInput();
    const first = await post(w, w.peer, w.conversationId, db, request);
    await setConversationFollowing(db, w.peer, w.owner, w.conversationId, false);
    await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'done');
    const before = await attentionState(w.tenant);

    expect(await post(w, w.peer, w.conversationId, db, request)).toEqual(first);
    expect(await record(w, first.commentId, 'external_reply', w.peer.userId)).toBeNull();
    expect(await attentionState(w.tenant)).toEqual(before);
  });

  it('leaves no event, position or follow behind a rolled-back post', async () => {
    const w = await attentionWorld();
    const before = await attentionState(w.tenant);
    await expect(db.transaction(async (trx) => {
      await post(w, w.peer, w.conversationId, trx);
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    expect(await attentionState(w.tenant)).toEqual(before);
  });

  it.each([
    ['internal_post', true, false],
    ['external_reply', true, true],
    ['automated_mail', false, false],
    ['ai', false, false],
    ['system', false, false],
  ] as const)('origin %s: event %s, reopens %s', async (origin, hasEvent, reopens) => {
    const w = await attentionWorld();
    await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'done');
    const commentId = await storeMessage(w);
    const [conversation] = await rows(w.tenant);

    expect(await record(w, commentId, origin)).toEqual(hasEvent ? { position: 1 } : null);

    expect(await events(w.tenant, w.conversationId)).toHaveLength(hasEvent ? 1 : 0);
    expect((await rows(w.tenant))[0]).toMatchObject({
      status: reopens ? 'open' : 'done',
      revision: conversation.revision + (reopens ? 1 : 0),
      attention_version: hasEvent ? 1 : 0,
    });
    expect((await viewerState(w, w.peer)).unreadCount).toBe(hasEvent ? 1 : 0);
  });

  it('records nothing for unpublished or deleted messages, and refuses a message from elsewhere', async () => {
    const w = await attentionWorld();
    await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'done');
    const hidden = [];
    for (const overrides of [{ publish_state: 'scheduled' }, { publish_state: 'canceled' }, { deleted_at: new Date() }]) {
      hidden.push(await storeMessage(w, overrides));
    }
    const elsewhere = await seedConversationThread(w.owner, await storeRow(w.owner), 'organization_private', 'Elsewhere');
    const before = await attentionState(w.tenant);

    for (const commentId of hidden) expect(await record(w, commentId, 'external_reply', w.peer.userId)).toBeNull();
    await expect(record(w, elsewhere.root, 'external_reply')).rejects.toThrow('not in this conversation');
    await expect(record(w, hidden[0], 'guess' as ConversationMessageOrigin)).rejects.toThrow('Unknown conversation message origin');
    expect(await attentionState(w.tenant)).toEqual(before);
  });
});

describe('T014: attention after a message is changed', () => {
  it('drops a deleted message from unread, and an edit or deletion records nothing new', async () => {
    const w = await attentionWorld();
    const author = await createUser(w.tenant, ['read', 'update', 'delete']);
    const kept = await post(w, author);
    const removed = await post(w, author);
    signIn(author);
    const before = await events(w.tenant, w.conversationId);
    expect((await viewerState(w, w.peer)).unreadCount).toBe(2);

    expect(await updateComment(kept.commentId, { note: JSON.stringify([{ type: 'paragraph', content: 'Edited' }]) })).toBeUndefined();
    expect((await viewerState(w, w.peer)).unreadCount).toBe(2);
    expect(await deleteComment(removed.commentId)).toBeUndefined();
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 1, status: 'open' });
    expect(await events(w.tenant, w.conversationId)).toEqual(before);
  });
});

describe('T014: following', () => {
  it('follows on create and post, and an explicit unfollow survives everything but an explicit follow', async () => {
    const w = await attentionWorld();
    const creation = input({ name: 'Followed' });
    const created = (await createConversation(db, w.peer, w.owner, creation)).conversationId;
    const follow = async (conversationId: string) => (await viewerState(w, w.peer, conversationId)).follow;
    expect(await follow(created)).toBe('on');
    expect(await follow(w.conversationId)).toBe('default');
    await post(w, w.peer);
    expect(await follow(w.conversationId)).toBe('on');

    for (const conversationId of [created, w.conversationId]) {
      await setConversationFollowing(db, w.peer, w.owner, conversationId, false);
    }
    await db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId }).update({ assigned_to: w.peer.userId });
    await createConversation(db, w.peer, w.owner, creation);
    const request = messageInput();
    await post(w, w.peer, w.conversationId, db, request);
    await post(w, w.peer, w.conversationId, db, request);
    await post(w, w.peer, created);
    await ack(w, w.peer, [(await post(w, w.tech)).commentId]);
    expect(await follow(created)).toBe('off');
    expect(await follow(w.conversationId)).toBe('off');

    await setConversationFollowing(db, w.peer, w.owner, w.conversationId, true);
    await setConversationFollowing(db, w.peer, w.owner, w.conversationId, true);
    expect(await viewerState(w, w.peer)).toMatchObject({ follow: 'on' });
    expect(await follow(created)).toBe('off');
  });
});

describe('T014: Done and reopen', () => {
  it('changes only the conversation, and repeating either action is harmless', async () => {
    const w = await attentionWorld();
    const ticket = () => db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId }).first();
    const before = await ticket();

    const done = await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'done');
    expect(done).toMatchObject({ status: 'done', revision: 2 });
    expect(await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'done')).toEqual(done);
    await post(w, w.peer);
    expect((await viewerState(w, w.peer)).status).toBe('done');
    const open = await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'open');
    expect(open).toMatchObject({ status: 'open', revision: 3 });
    expect(await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'open')).toEqual(open);
    await expect(setConversationStatus(db, w.tech, w.owner, w.conversationId, 'closed' as 'done'))
      .rejects.toMatchObject({ code: 'INVALID_CONVERSATION' });
    expect(await ticket()).toEqual(before);

    const unregistered = await storeRow(w.owner, { kind: 'email' });
    await expect(setConversationStatus(db, w.tech, w.owner, unregistered, 'done'))
      .rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    // Registered in this process but not available to the tenant: just as read-only.
    registerConversationKind({ ...INTERNAL_CONVERSATION_KIND, kind: 'email', isAvailable: async () => false });
    try {
      await expect(setConversationStatus(db, w.tech, w.owner, unregistered, 'done'))
        .rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    } finally {
      unregisterConversationKind('email');
    }
    await setConversationFollowing(db, w.tech, w.owner, unregistered, true);
    expect(await viewerState(w, w.tech, unregistered)).toMatchObject({ follow: 'on', status: 'open' });
  });
});

describe('T014: attention access', () => {
  it('hides what the viewer cannot read, and requires write access for Done and reopen', async () => {
    const w = await attentionWorld();
    const boardId = await createBoard(w.tenant);
    await db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId }).update({ board_id: boardId });
    const secret = await post(w, w.tech);
    const shared = (await createConversation(db, w.tech, w.owner, input({ audience: 'shared_it' }))).conversationId;
    const visible = await post(w, w.tech, shared);
    const seat = await makeSeat(w.tenant, w.clientId, boardId);
    const reader = await createUser(w.tenant, ['read']);
    const revoked = await createUser(w.tenant);
    await db('users').where({ tenant: w.tenant, user_id: revoked.userId }).update({ is_inactive: true });
    const stranger = await attentionWorld();
    const before = await attentionState(w.tenant);

    expect((await listConversationAttention(db, seat, w.owner)).map((row) => row.conversationId)).toEqual([shared]);
    for (const [actor, conversationId] of [
      [seat, w.conversationId], [seat, randomUUID()], [revoked, w.conversationId], [stranger.tech, w.conversationId],
      [w.tech, stranger.conversationId], [w.tech, 'not-an-id'],
    ] as const) {
      const notFound = { code: 'CONVERSATION_NOT_FOUND' };
      await expect(ack(w, actor, [secret.commentId], conversationId)).rejects.toMatchObject(notFound);
      await expect(setConversationFollowing(db, actor, w.owner, conversationId, true)).rejects.toMatchObject(notFound);
      await expect(setConversationStatus(db, actor, w.owner, conversationId, 'done')).rejects.toMatchObject(notFound);
    }
    for (const actor of [revoked, stranger.tech]) expect(await listConversationAttention(db, actor, w.owner)).toEqual([]);
    await expect(setConversationStatus(db, reader, w.owner, w.conversationId, 'done'))
      .rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
    expect(await attentionState(w.tenant)).toEqual(before);

    await ack(w, reader, [secret.commentId]);
    await setConversationFollowing(db, reader, w.owner, w.conversationId, true);
    await ack(w, seat, [visible.commentId], shared);
    expect(await viewerState(w, reader)).toMatchObject({ unreadCount: 0, follow: 'on' });
    expect(await viewerState(w, seat, shared)).toMatchObject({ unreadCount: 0, readPosition: 1 });

    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    expect(await listConversationAttention(db, w.tech, w.owner)).toEqual([]);
    await expect(ack(w, w.tech, [secret.commentId])).rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });
  });

  it('is reachable through the thin ticket actions', async () => {
    const w = await attentionWorld();
    const { commentId } = await post(w, w.tech);
    signIn(w.peer);
    const ticketId = w.owner.ownerId;
    expect(await getTicketConversationAttention(ticketId))
      .toMatchObject([{ conversationId: w.conversationId, unreadCount: 1 }]);
    expect(await acknowledgeTicketConversationMessages(ticketId, w.conversationId, [commentId])).toEqual({ ok: true });
    expect(await setTicketConversationFollowing(ticketId, w.conversationId, false)).toEqual({ ok: true });
    expect(await setTicketConversationStatus(ticketId, w.conversationId, 'done')).toEqual({ ok: true });
    expect(await setTicketConversationStatus(ticketId, randomUUID(), 'done'))
      .toEqual({ ok: false, code: 'CONVERSATION_NOT_FOUND' });
    expect(await getTicketConversationAttention(ticketId))
      .toMatchObject([{ unreadCount: 0, follow: 'off', status: 'done' }]);
  });
});

const draftInput = (expectedRevision: number, content = 'Private note', parentCommentId: string | null = null):
SaveConversationDraftInput => ({
  expectedRevision, payload: { content, parentCommentId, selectedFileIds: [], extensionFields: {} },
});
const draftConflict = { code: 'CONVERSATION_DRAFT_CONFLICT' };
const operationConflict = { code: 'CONVERSATION_OPERATION_CONFLICT' };

describe('T012: private revisioned drafts', () => {
  it('saves the full payload, advances independently of other posts, and retains a cleared tombstone', async () => {
    const { owner, tech, tenant } = await world();
    const conversationId = await storeRow(owner);
    const colleague = await createUser(tenant);
    const root = await publishConversationMessage(appDb, colleague, owner, conversationId, messageInput(), null);
    registerConversationDraftExtensionField('testSelection', (value) => typeof value === 'boolean');
    const draft = draftInput(0, 'My reply', root.commentId);
    draft.payload.selectedFileIds = [randomUUID()];
    draft.payload.extensionFields = { testSelection: true };

    signIn(tech);
    const ticket = owner.ownerId;
    expect(await getTicketConversationDraft(ticket, conversationId)).toEqual({ ok: true, result: { revision: 0, payload: null } });
    expect(await saveTicketConversationDraft(ticket, conversationId, draft)).toEqual({ ok: true, result: 1 });
    expect(await getTicketConversationDraft(ticket, conversationId))
      .toEqual({ ok: true, result: { revision: 1, payload: draft.payload } });

    await publishConversationMessage(appDb, colleague, owner, conversationId, messageInput(), root.commentId);
    expect(await saveTicketConversationDraft(ticket, conversationId, { ...draft, expectedRevision: 1 }))
      .toEqual({ ok: true, result: 2 });
    expect(await saveTicketConversationDraft(ticket, conversationId, draftInput(1, 'Stale')))
      .toEqual({ ok: false, ...draftConflict });
    expect(await getTicketConversationDraft(ticket, conversationId))
      .toEqual({ ok: true, result: { revision: 2, payload: draft.payload } });

    const scope = { tenant, author_id: tech.userId, owner_id: ticket, conversation_id: conversationId };
    const { draft_id } = await db('conversation_drafts').where(scope).first('draft_id');
    expect(await discardTicketConversationDraft(ticket, conversationId, 2)).toEqual({ ok: true, result: 3 });
    expect(await db('conversation_drafts').where(scope).first()).toMatchObject({
      draft_id, revision: 3, content: null, parent_comment_id: null, selected_files: null, extension_fields: null, provenance: null,
    });
    expect(await saveTicketConversationDraft(ticket, conversationId, { ...draft, expectedRevision: 2 }))
      .toEqual({ ok: false, ...draftConflict });
    expect(await saveTicketConversationDraft(ticket, conversationId, draftInput(3, 'Intentional new draft')))
      .toEqual({ ok: true, result: 4 });
  });

  it('fences a delayed first autosave when discard arrives first', async () => {
    const { owner, tech } = await world();
    const conversationId = await storeRow(owner);
    expect(await discardConversationDraft(appDb, tech, owner, conversationId, 0)).toBe(1);
    await expect(saveConversationDraft(appDb, tech, owner, conversationId, draftInput(0))).rejects.toMatchObject(draftConflict);
    expect(await getConversationDraft(appDb, tech, owner, conversationId)).toEqual({ revision: 1, payload: null });
    expect(await saveConversationDraft(appDb, tech, owner, conversationId, draftInput(1))).toBe(2);
  });

  it.each(['named', 'main'])('serializes first and subsequent saves for the %s destination', async (destination) => {
    const { owner, tech, tenant } = await world();
    const conversationId = destination === 'named' ? await storeRow(owner) : null;
    for (const expectedRevision of [0, 1]) {
      const results = await Promise.allSettled(['First edit', 'Second edit'].map((content) =>
        saveConversationDraft(appDb, tech, owner, conversationId, draftInput(expectedRevision, content))));
      expect(results.filter((result) => result.status === 'fulfilled'))
        .toEqual([{ status: 'fulfilled', value: expectedRevision + 1 }]);
      expect(results.filter((result) => result.status === 'rejected'))
        .toEqual([{ status: 'rejected', reason: expect.objectContaining(draftConflict) }]);
      const winner = results[0].status === 'fulfilled' ? 'First edit' : 'Second edit';
      expect(await getConversationDraft(appDb, tech, owner, conversationId))
        .toEqual({ revision: expectedRevision + 1, payload: draftInput(expectedRevision, winner).payload });
    }
    expect(await db('conversation_drafts').where({ tenant, author_id: tech.userId })).toHaveLength(1);
  });

  it('isolates authors, tickets, destinations and tenants, and denies seats outside the audience', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const otherTicket = await createTicket(tenant, clientId, boardId);
    const colleague = await createUser(tenant);
    const seat = await makeSeat(tenant, clientId, boardId);
    const foreign = await world();
    const conversationId = await storeRow(owner);
    const sharedId = await storeRow(owner, { audience: 'shared_it' });
    const otherId = await storeRow(otherTicket);
    // Use the same conversation id in both tenants.
    await storeRow(foreign.owner, { conversation_id: conversationId });

    await saveConversationDraft(appDb, tech, owner, conversationId, draftInput(0));
    const empty = { revision: 0, payload: null };
    expect(await getConversationDraft(appDb, colleague, owner, conversationId)).toEqual(empty);
    expect(await getConversationDraft(appDb, tech, owner, sharedId)).toEqual(empty);
    expect(await getConversationDraft(appDb, tech, owner, null)).toEqual(empty);
    expect(await getConversationDraft(appDb, tech, otherTicket, otherId)).toEqual(empty);
    expect(await getConversationDraft(appDb, foreign.tech, foreign.owner, conversationId)).toEqual(empty);
    await expect(getConversationDraft(appDb, foreign.tech, owner, conversationId))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    await expect(getConversationDraft(appDb, tech, otherTicket, conversationId))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    await expect(saveConversationDraft(appDb, seat, owner, conversationId, draftInput(0)))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    await expect(publishConversationDraft(appDb, seat, owner, conversationId, { revision: 1, operationId: randomUUID() }))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    expect(await saveConversationDraft(appDb, seat, owner, sharedId, draftInput(0))).toBe(1);
    expect(await getConversationDraft(appDb, tech, owner, sharedId)).toEqual(empty);
  });

  it('publishes a reply draft with its selected files once, and preserves the full draft when it fails', async () => {
    const { owner, tech, tenant } = await world();
    const conversationId = await storeRow(owner);
    const root = await publishConversationMessage(appDb, tech, owner, conversationId, messageInput(), null);
    registerConversationDraftExtensionField('testSelection', (value) => typeof value === 'boolean');
    const draft = draftInput(0, 'Reply with a selected file', root.commentId);
    draft.payload.selectedFileIds = [randomUUID()];
    draft.payload.extensionFields = { testSelection: true };
    const ticket = owner.ownerId;
    const scope = { tenant, owner_id: ticket, author_id: tech.userId, conversation_id: conversationId };
    const request = { revision: 1, operationId: randomUUID() };
    signIn(tech);
    expect(await saveTicketConversationDraft(ticket, conversationId, draft)).toEqual({ ok: true, result: 1 });
    const beforeDraft = await db('conversation_drafts').where(scope).first();
    const beforePublication = await publicationState(tenant);

    // A selected file that does not exist: nothing is published and the draft stays.
    expect(await publishTicketConversationDraft(ticket, conversationId, request))
      .toEqual({ ok: false, code: 'FILE_NOT_FOUND' });
    expect(await db('conversation_drafts').where(scope).first()).toEqual(beforeDraft);
    expect(await getTicketConversationDraft(ticket, conversationId))
      .toEqual({ ok: true, result: { revision: 1, payload: draft.payload } });
    expect(await publicationState(tenant)).toEqual(beforePublication);

    // The bytes are copied, then the publish transaction refuses the mention.
    const first = await stageFile(tech, conversationId, 'alpha');
    const second = await stageFile(tech, conversationId, 'bravo');
    const refused = {
      ...draft.payload, selectedFileIds: [first, second],
      content: JSON.stringify([{ type: 'paragraph', content: [{ type: 'mention', props: { userId: randomUUID() } }] }]),
    };
    expect(await saveTicketConversationDraft(ticket, conversationId, { expectedRevision: 1, payload: refused }))
      .toEqual({ ok: true, result: 2 });
    expect(await publishTicketConversationDraft(ticket, conversationId, { revision: 2, operationId: randomUUID() }))
      .toEqual({ ok: false, code: 'CONVERSATION_MENTION_NOT_ALLOWED' });
    expect(await getTicketConversationDraft(ticket, conversationId))
      .toEqual({ ok: true, result: { revision: 2, payload: refused } });
    expect(await publicationState(tenant)).toEqual(beforePublication);

    // A stale revision copies and publishes nothing, even though it once selected files.
    const corrected = { ...refused, content: draft.payload.content, selectedFileIds: [second] };
    expect(await saveTicketConversationDraft(ticket, conversationId, { expectedRevision: 2, payload: corrected }))
      .toEqual({ ok: true, result: 3 });
    const stale = { revision: 2, operationId: randomUUID() };
    expect(await publishTicketConversationDraft(ticket, conversationId, stale))
      .toEqual({ ok: false, code: 'CONVERSATION_DRAFT_CONFLICT' });
    expect(await db('conversation_file_publications').where({ tenant, operation_id: stale.operationId })).toEqual([]);

    const retry = { revision: 3, operationId: randomUUID() };
    const [publishedReply, concurrent] = await Promise.all([
      publishTicketConversationDraft(ticket, conversationId, retry),
      publishTicketConversationDraft(ticket, conversationId, retry),
    ]);
    expect(publishedReply).toEqual({ ok: true, result: { commentId: expect.any(String), threadId: root.threadId } });
    expect(concurrent).toEqual(publishedReply);
    // Only the requested revision's files.
    expect((await copiesOf(tenant, retry.operationId)).map((copy) => copy.source_file_id)).toEqual([second]);
    expect(await db('comments').where({ tenant, parent_comment_id: root.commentId })).toHaveLength(1);
    expect(await getTicketConversationDraft(ticket, conversationId))
      .toEqual({ ok: true, result: { revision: 4, payload: null } });

    expect(await saveTicketConversationDraft(ticket, conversationId, { ...draft, expectedRevision: 4 }))
      .toEqual({ ok: true, result: 5 });
    expect(await publishTicketConversationDraft(ticket, conversationId, retry)).toEqual(publishedReply);
    expect(await publishTicketConversationDraft(ticket, conversationId, { ...retry, revision: 5 }))
      .toEqual({ ok: false, code: 'CONVERSATION_OPERATION_CONFLICT' });
    expect(await getTicketConversationDraft(ticket, conversationId))
      .toEqual({ ok: true, result: { revision: 5, payload: draft.payload } });
    expect(await copiesOf(tenant, retry.operationId)).toHaveLength(1);
  });

  it('publishes the stored root and reply once and replays after later saves without changing the draft', async () => {
    const { owner, tech, tenant } = await world();
    const conversationId = await storeRow(owner);
    const otherId = await storeRow(owner);
    signIn(tech);
    const ticket = owner.ownerId;
    const request = { revision: 1, operationId: randomUUID() };
    await saveConversationDraft(appDb, tech, owner, conversationId, draftInput(0, 'Stored root'));
    expect(await publishTicketConversationDraft(ticket, conversationId, { ...request, revision: 2 }))
      .toEqual({ ok: false, ...draftConflict });
    expect((await publicationState(tenant)).map((records) => records.length)).toEqual([0, 0, 0]);

    // Even an extra field from an untyped caller cannot replace the stored text.
    const extra = { ...request, content: 'Injected replacement' };
    const result = await publishTicketConversationDraft(ticket, conversationId, extra);
    if (!result.ok) throw new Error(result.code);
    const root = result.result;
    expect(await getConversationDraft(appDb, tech, owner, conversationId)).toEqual({ revision: 2, payload: null });
    await expect(saveConversationDraft(appDb, tech, owner, conversationId, draftInput(1))).rejects.toMatchObject(draftConflict);
    await saveConversationDraft(appDb, tech, owner, conversationId, draftInput(2, 'Stored root'));
    await expect(publishConversationDraft(appDb, tech, owner, conversationId, {
      ...request, operationId: randomUUID(),
    })).rejects.toMatchObject(draftConflict);
    expect(await publishTicketConversationDraft(ticket, conversationId, { ...request, revision: 3 }))
      .toEqual({ ok: false, ...operationConflict });
    expect(await publishTicketConversationDraft(ticket, conversationId, request)).toEqual(result);
    expect(await getConversationDraft(appDb, tech, owner, conversationId))
      .toEqual({ revision: 3, payload: draftInput(2, 'Stored root').payload });
    await saveConversationDraft(appDb, tech, owner, otherId, draftInput(0, 'Stored root'));
    await expect(publishConversationDraft(appDb, tech, owner, otherId, request)).rejects.toMatchObject(operationConflict);
    await expect(publishConversationMessage(appDb, tech, owner, conversationId,
      { operationId: request.operationId, content: 'Stored root' }, null)).rejects.toMatchObject(operationConflict);

    const replyDraft = draftInput(3, 'Stored reply', root.commentId);
    await saveConversationDraft(appDb, tech, owner, conversationId, replyDraft);
    const replyRequest = { revision: 4, operationId: randomUUID() };
    const replies = await Promise.all(Array.from({ length: 3 }, () =>
      publishConversationDraft(appDb, tech, owner, conversationId, replyRequest)));
    expect(replies).toEqual(Array(3).fill(replies[0]));
    expect(replies[0].threadId).toBe(root.threadId);
    const state = await publicationState(tenant);
    expect(state.map((records) => records.length)).toEqual([2, 1, 2]);
    expect(state[0].filter((receipt) => receipt.operation_id === replyRequest.operationId)).toEqual([
      expect.objectContaining({ comment_id: replies[0].commentId, thread_id: root.threadId, draft_revision: 4 }),
    ]);
    expect(state[1][0]).toMatchObject({ conversation_id: conversationId, reply_count: 1 });
    expect(state[2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ comment_id: root.commentId, parent_comment_id: null, note: 'Stored root' }),
      expect.objectContaining({ comment_id: replies[0].commentId, parent_comment_id: root.commentId, note: 'Stored reply' }),
    ]));
    expect(await db('conversation_drafts').where({ tenant, conversation_id: conversationId }).first())
      .toMatchObject({ revision: 5, content: null, parent_comment_id: null, selected_files: null, extension_fields: null });
    expect(effects.publishEvent).not.toHaveBeenCalled();
    expect(effects.sendEventEmail).not.toHaveBeenCalled();
  });

  it('allows only one competing publication with different operation IDs and rechecks access for replay', async () => {
    const { owner, tech, tenant } = await world();
    const conversationId = await storeRow(owner);
    await saveConversationDraft(appDb, tech, owner, conversationId, draftInput(0));
    const requests = Array.from({ length: 2 }, () => ({ revision: 1, operationId: randomUUID() }));
    const results = await Promise.allSettled(requests.map((request) =>
      publishConversationDraft(appDb, tech, owner, conversationId, request)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected'))
      .toEqual([{ status: 'rejected', reason: expect.objectContaining(draftConflict) }]);
    const replay = requests[results.findIndex((result) => result.status === 'fulfilled')];
    expect((await publicationState(tenant)).map((records) => records.length)).toEqual([1, 1, 1]);
    await saveConversationDraft(appDb, tech, owner, conversationId, draftInput(2));

    signIn(tech);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    invalidateCapability('ticket-conversations', tenant);
    expect(await publishTicketConversationDraft(owner.ownerId, conversationId, replay))
      .toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    delete process.env.FORCE_CAPABILITIES;
    invalidateCapability('ticket-conversations', tenant);
    await db('users').where({ tenant, user_id: tech.userId }).update({ is_inactive: true });
    const denied = { ok: false, code: 'CONVERSATION_NOT_FOUND' };
    expect(await publishTicketConversationDraft(owner.ownerId, conversationId, replay)).toEqual(denied);
    expect(await publishTicketConversationDraft(owner.ownerId, conversationId, { ...replay, revision: 3 })).toEqual(denied);
    expect(await getTicketConversationDraft(owner.ownerId, conversationId)).toEqual(denied);
    expect(await saveTicketConversationDraft(owner.ownerId, conversationId, draftInput(3))).toEqual(denied);
    expect(await discardTicketConversationDraft(owner.ownerId, conversationId, 3)).toEqual(denied);
  });

  it('rolls back a failed publication and keeps the exact draft for retry', async () => {
    const { owner, tech, tenant } = await world();
    const conversationId = await storeRow(owner);
    const draft = draftInput(0);
    const request = { revision: 1, operationId: randomUUID() };
    await saveConversationDraft(appDb, tech, owner, conversationId, draft);
    const before = await publicationState(tenant);
    await db.transaction(async (trx) => {
      await trx.raw('ALTER TABLE comments ADD CONSTRAINT reject_s11_fixture CHECK (false) NOT VALID');
      await expect(publishConversationDraft(trx, tech, owner, conversationId, request))
        .rejects.toMatchObject({ code: '23514', constraint: expect.stringMatching(/^reject_s11_fixture(?:_\d+)?$/) });
      expect(await publicationState(tenant, trx)).toEqual(before);
      expect(await getConversationDraft(trx, tech, owner, conversationId)).toEqual({ revision: 1, payload: draft.payload });
      await trx.raw('ALTER TABLE comments DROP CONSTRAINT reject_s11_fixture');
    });
    await expect(publishConversationDraft(appDb, tech, owner, conversationId, request))
      .resolves.toMatchObject({ commentId: expect.any(String), threadId: expect.any(String) });
  });

  it('consumes serialized and edited native comments and keeps a newer main-stream draft on replay', async () => {
    const { owner, tech, tenant, clientId } = await world();
    const draft = draftInput(0, 'Prepared note');
    const nativeComment = (ticketId = owner.ownerId, userId = tech.userId, text = draft.payload.content) =>
      Comment.insert(db, tenant, {
        ticket_id: ticketId, user_id: userId, author_type: 'internal', is_internal: true, is_resolution: false,
        note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]),
      });
    const oldComment = await nativeComment();
    await saveConversationDraft(appDb, tech, owner, null, draft);
    const conversationId = await storeRow(owner);
    const named = await publishConversationMessage(appDb, tech, owner, conversationId, messageInput(draft.payload.content), null);
    const otherTicket = await createTicket(tenant, clientId);
    const colleague = await createUser(tenant);
    for (const commentId of [oldComment, named.commentId, await nativeComment(otherTicket.ownerId),
      await nativeComment(owner.ownerId, colleague.userId)]) {
      await expect(consumePreparedConversationDraft(appDb, tech, owner, { revision: 1, commentId }))
        .rejects.toMatchObject({ code: 'CONVERSATION_DRAFT_COMMENT_NOT_FOUND' });
    }
    const commentId = await nativeComment();
    await expect(consumePreparedConversationDraft(appDb, tech, owner, { revision: 2, commentId })).rejects.toMatchObject(draftConflict);
    signIn(tech);
    const consume = () => consumePreparedTicketConversationDraft(owner.ownerId, { revision: 1, commentId });
    expect(await consume()).toEqual({ ok: true, result: null });
    expect(await db('conversation_drafts').where({ tenant, owner_id: owner.ownerId }).whereNull('conversation_id').first())
      .toMatchObject({ revision: 2, consumed_revision: 1, consumed_comment_id: commentId, content: null });
    await saveConversationDraft(appDb, tech, owner, null, draftInput(2, 'New prepared draft'));
    expect(await consume()).toEqual({ ok: true, result: null });
    await expect(consumePreparedConversationDraft(appDb, tech, owner, { revision: 3, commentId }))
      .rejects.toMatchObject({ code: 'CONVERSATION_DRAFT_COMMENT_NOT_FOUND' });
    expect(await getConversationDraft(appDb, tech, owner, null))
      .toEqual({ revision: 3, payload: draftInput(2, 'New prepared draft').payload });

    const editedCommentId = await nativeComment(owner.ownerId, tech.userId, 'Edited before posting');
    await expect(consumePreparedConversationDraft(appDb, tech, owner, { revision: 1, commentId: editedCommentId }))
      .rejects.toMatchObject(draftConflict);
    const consumeEdited = () => consumePreparedTicketConversationDraft(owner.ownerId, { revision: 3, commentId: editedCommentId });
    expect(await consumeEdited()).toEqual({ ok: true, result: null });
    expect(await consumeEdited()).toEqual({ ok: true, result: null });
    expect(await db('conversation_drafts').where({ tenant, owner_id: owner.ownerId }).whereNull('conversation_id').first())
      .toMatchObject({ revision: 4, consumed_revision: 3, consumed_comment_id: editedCommentId, content: null });
  });
});

describe('T016: named conversation workflow events', () => {
  const eventType = 'TICKET_CONVERSATION_MESSAGE_ADDED';
  const schemaRef = getWorkflowEventSchemaRef(eventType);

  it('publishes only the identifiers and classifications for a root and its reply', async () => {
    const { tenant, owner, tech } = await world();
    signIn(tech);
    const name = 'T016-PRIVATE-CONVERSATION-NAME';
    const { conversationId } = await createViaAction(owner.ownerId, actionInput({ name }));
    const root = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput('T016-PRIVATE-ROOT-BODY')));
    const reply = published(await replyToTicketConversationMessage(owner.ownerId, conversationId, {
      ...messageInput('T016-PRIVATE-REPLY-BODY'), parentCommentId: root.commentId,
    }));

    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(2);
    for (const [index, message] of [root, reply].entries()) {
      const [publishedEvent, options] = effects.publishStoredWorkflowEvent.mock.calls[index] as [
        { eventType: typeof eventType; payload: Record<string, unknown> },
        { eventId: string; strict: boolean },
      ];
      expect(publishedEvent.eventType).toBe(eventType);
      expect(options).toEqual({ eventId: message.commentId, strict: true });
      const timestamp = new Date().toISOString();
      const event = EventSchemas[eventType].parse({
        id: options.eventId, eventType, timestamp,
        payload: publishedEvent.payload,
      }) as Event;
      const workflow = convertToWorkflowEvent(event);
      expect(workflow.tenant).toBe(tenant);
      expect(workflowEventPayloadSchemas[schemaRef].parse(workflow.payload)).toMatchObject({
        tenantId: tenant, occurredAt: expect.any(String),
        ticketId: owner.ownerId, conversationId, messageId: message.commentId, threadId: root.threadId,
        kind: 'internal', audience: 'organization_private', direction: 'internal', authorType: 'internal',
      });
      expect(JSON.stringify([publishedEvent, event, workflow])).not.toMatch(/T016-PRIVATE-/);
    }
  });

  it('waits for a managed outer commit and drops an enclosing savepoint rollback', async () => {
    const { owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const aborted = messageInput();
    await withTransaction(appDb, async (trx) => {
      await expect(trx.transaction(async (savepoint) => {
        await publishConversationMessage(savepoint, tech, owner, conversationId, aborted, null);
        throw new Error('rollback parent savepoint');
      })).rejects.toThrow('rollback parent savepoint');

      const request = messageInput();
      const publication = await publishConversationMessage(trx, tech, owner, conversationId, request, null);
      const intent = await trx('conversation_message_publications').where({
        tenant: owner.tenant, operation_id: request.operationId,
      }).first('workflow_event_payload');
      expect(intent.workflow_event_payload).toMatchObject({ messageId: publication.commentId });
      await reconcileConversationMessageEvents(appDb, owner.tenant);
      expect(effects.publishStoredWorkflowEvent).not.toHaveBeenCalled();
    });
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(1);
    expect((await publicationState(owner.tenant)).map((rows) => rows.length)).toEqual([1, 1, 1]);
  });

  it('waits for a raw outer commit and handles explicit rollback that resolves without error', async () => {
    const { owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const request = messageInput();

    const rolledBack = await appDb.transaction();
    const abandoned = await publishConversationMessage(rolledBack, tech, owner, conversationId, request, null);
    expect(effects.publishStoredWorkflowEvent).not.toHaveBeenCalled();
    await rolledBack.rollback();
    await expect(rolledBack.executionPromise).resolves.toBeUndefined();
    expect(await publicationState(owner.tenant)).toEqual([[], [], []]);

    const committed = await appDb.transaction(async (trx) => {
      const result = await publishConversationMessage(trx, tech, owner, conversationId, request, null);
      expect(effects.publishStoredWorkflowEvent).not.toHaveBeenCalled();
      return result;
    });
    expect(committed.commentId).not.toBe(abandoned.commentId);
    await vi.waitFor(() => {
      expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ payload: expect.objectContaining({ messageId: committed.commentId }) }),
        expect.objectContaining({ eventId: committed.commentId }),
      );
    });
  });

  it('preserves the committed intent during forced closure and recovers it with rollout off', async () => {
    const { owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const request = messageInput('T016-PRIVATE-RECOVERY-BODY');
    effects.publishStoredWorkflowEvent.mockRejectedValueOnce(new Error('stream acknowledgement unavailable'));
    const publication = await publishConversationMessage(appDb, tech, owner, conversationId, request, null);
    const receipt = () => appDb('conversation_message_publications').where({ tenant: owner.tenant, operation_id: request.operationId });
    const pending = await receipt().first();
    expect(pending.workflow_event_payload).toMatchObject({ messageId: publication.commentId, tenantId: owner.tenant });
    expect(JSON.stringify(pending.workflow_event_payload)).not.toContain('T016-PRIVATE-RECOVERY-BODY');
    expect(pending.workflow_event_due_at).toBeInstanceOf(Date);

    expect(await publishConversationMessage(appDb, tech, owner, conversationId, request, null)).toEqual(publication);
    await reconcileConversationMessageEvents(appDb, owner.tenant);
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(1);

    // Advance the expired lease without waiting for the recovery interval.
    await receipt().update({ workflow_event_due_at: new Date(0) });
    setFlag(false);
    expect(await isTicketConversationsOpen(owner.tenant, 'serve')).toBe(true);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    const paused = await receipt().first();
    await reconcileConversationMessageEvents(appDb, owner.tenant);
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(1);
    expect(await receipt().first()).toEqual(paused);

    delete process.env.FORCE_CAPABILITIES;
    expect(await isTicketConversationsOpen(owner.tenant, 'start')).toBe(false);
    expect(await isTicketConversationsOpen(owner.tenant, 'serve')).toBe(true);
    const anotherTenant = await createTenant();
    await reconcileConversationMessageEvents(appDb, anotherTenant);
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(1);
    await Promise.all(Array.from({ length: 3 }, () => reconcileConversationMessageEvents(appDb, owner.tenant)));
    await reconcileConversationMessageEvents(appDb, owner.tenant);

    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledTimes(2);
    expect(effects.publishStoredWorkflowEvent.mock.calls[1]).toEqual(effects.publishStoredWorkflowEvent.mock.calls[0]);
    expect(effects.publishStoredWorkflowEvent.mock.calls[1][1]).toEqual({ eventId: publication.commentId, strict: true });
    expect(await receipt().first()).toMatchObject({ workflow_event_payload: null, workflow_event_due_at: null });
  });

  it.each([
    [false, false, false, false],
    [true, false, false, true],
    [true, true, false, true],
    [false, true, false, true],
    [false, false, true, false],
    [false, true, true, false],
    [true, false, true, false],
    [true, true, true, false],
  ])('catalog visibility with rollout=%s, participation=%s, kill switch=%s', async (rollout, existing, killed, visible) => {
    const { tenant, owner } = await world();
    const anotherTenant = await createTenant();
    if (existing) await storeRow(owner);
    if (killed) process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    // Keep the retired release flag enabled to prove it has no effect on admission.
    registerFeatureFlagChecker(async (flag, context) =>
      flag === 'release-v2-0-feature' ||
      (flag === 'ticket-conversations' && context?.tenantId === tenant && rollout)
    );
    const context = { tenantId: tenant };
    const rows = await db('system_event_catalog').where({ event_type: eventType });
    expect(rows).toEqual([expect.objectContaining({ payload_schema_ref: schemaRef })]);
    expect(workflowEventPayloadSchemas[schemaRef]).toBeDefined();

    const legacy = { event_type: 'TICKET_COMMENT_ADDED' };
    expect(await filterVisibleWorkflowEvents([...rows, legacy], context)).toEqual(visible ? [...rows, legacy] : [legacy]);
    expect(await isWorkflowEventVisibleForTenant(eventType, context)).toBe(visible);
    expect((await getHiddenWorkflowEventTypes(context)).has(eventType)).toBe(!visible);
    expect(await filterVisibleWorkflowSchemaRefs([schemaRef], context)).toEqual(visible ? [schemaRef] : []);
    expect(await isWorkflowEventVisibleForTenant(eventType, { tenantId: anotherTenant })).toBe(false);
    expect(await isWorkflowEventVisibleForTenant(eventType)).toBe(false);
  });
});

describe('T010: named message mutations', () => {
  const emoji = '👍';
  const note = JSON.stringify([{ type: 'paragraph', content: 'Edited message' }]);
  const concealment = { messageKey: 'features/tickets:errors.action.commentNotFound' };
  const comments = (tenant: string) => db('comments').where({ tenant });
  const reactions = (tenant: string) => db('comment_reactions').where({ tenant });
  const storedState = async (tenant: string) => [
    ...await publicationState(tenant),
    await reactions(tenant).orderBy('reaction_id'),
  ];

  async function expectConcealed(commentId: string) {
    expect(await updateComment(commentId, { note })).toMatchObject(concealment);
    expect(await deleteComment(commentId)).toMatchObject(concealment);
    await expect(toggleCommentReaction(commentId, emoji)).rejects.toThrow('Permission denied: Cannot access ticket');
  }

  it('applies posting mention visibility rules when editing a named message', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const { ownerId } = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    const reader = await createUser(tenant, ['read']);
    signIn(tech);
    const { conversationId } = await createViaAction(ownerId);
    const { commentId } = published(await postTicketConversationMessage(ownerId, conversationId, messageInput()));
    const storedMessage = () => comments(tenant).where('comment_id', commentId).first();
    const before = await storedMessage();

    const nestedMention = JSON.stringify([{ type: 'table', content: {
      type: 'tableContent', rows: [{ cells: [[{ type: 'mention', props: { userId: seat.userId } }]] }],
    } }]);
    for (const invalidNote of [mention(seat.userId), mention('@everyone'), nestedMention]) {
      await expect(updateComment(commentId, { note: invalidNote })).rejects.toMatchObject({
        code: 'CONVERSATION_MENTION_NOT_ALLOWED',
      });
      expect(await storedMessage()).toEqual(before);
    }

    const authorizedMention = mention(reader.userId);
    expect(await updateComment(commentId, { note: authorizedMention })).toBeUndefined();
    expect(await storedMessage()).toMatchObject({ note: authorizedMention });
  });

  it('lets an MSP author still edit and delete a named message', async () => {
    const { tenant, owner } = await world();
    const author = await createUser(tenant, ['read', 'update', 'delete']);
    signIn(author);
    const { conversationId } = await createViaAction(owner.ownerId);
    const { commentId } = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput()));

    expect(await updateComment(commentId, { note })).toBeUndefined();
    expect(await comments(tenant).where('comment_id', commentId).first('note')).toEqual({ note });
    expect(await deleteComment(commentId)).toBeUndefined();
    expect(await comments(tenant).where('comment_id', commentId)).toEqual([]);
  });

  it('edits, reacts and deletes with ordinary ownership and no native ticket side effects', async () => {
    const { tenant, owner, tech } = await world();
    const user = await createUser(tenant, ['read', 'update', 'delete']);
    signIn(user);
    const { conversationId } = await createViaAction(owner.ownerId);
    const root = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput()));
    const reply = published(await replyToTicketConversationMessage(owner.ownerId, conversationId,
      { ...messageInput('Original reply'), parentCommentId: root.commentId }));
    const thread = () => db('comment_threads').where({ tenant, thread_id: root.threadId }).first();
    const originalThread = await thread();
    const tables = [
      'tickets', 'conversations', 'conversation_message_publications', 'ticket_bundle_mirrors',
      'ticket_bundle_status_propagations', 'sla_audit_log', 'sla_notifications_sent',
      'ticket_comment_email_deliveries', 'email_reply_tokens',
    ];
    const sideEffects = () => Promise.all(tables.map((table) => db(table).where({ tenant })));
    const before = await sideEffects();
    for (const effect of Object.values(effects)) effect.mockClear();
    const writes: string[] = [];
    const captureWrite = ({ sql }: { sql: string }) => {
      const match = sql.match(/^(?:insert into|update|delete from) "([^"]+)"/i);
      if (match) writes.push(match[1]);
    };
    appDb.on('query', captureWrite);

    try {
      setFlag(false);
      expect(await updateComment(reply.commentId, {
        note, ticket_id: randomUUID(), thread_id: randomUUID(), parent_comment_id: null,
        collaboration_audience: 'shared_it', is_resolution: true,
      })).toBeUndefined();
      expect(await comments(tenant).where('comment_id', reply.commentId).first()).toMatchObject({
        note, ticket_id: owner.ownerId, thread_id: root.threadId, parent_comment_id: root.commentId,
        is_internal: true, is_resolution: false,
      });
      expect(await thread()).toEqual(originalThread);
      expect((await getTicketConversation(owner.ownerId, conversationId))?.messages).toEqual(
        expect.arrayContaining([expect.objectContaining({ comment_id: reply.commentId, note })]),
      );
      await expect(updateComment(reply.commentId, { is_internal: false })).rejects.toThrow('must remain internal');
      await expect(updateComment(reply.commentId, { note: ' ' })).rejects.toThrow('Invalid conversation message');

      expect(await toggleCommentReaction(reply.commentId, emoji)).toEqual({ added: true });
      signIn(tech);
      expect(await toggleCommentReaction(reply.commentId, emoji)).toEqual({ added: true });
      expect(await reactions(tenant).pluck('user_id')).toEqual(expect.arrayContaining([user.userId, tech.userId]));
      expect(await toggleCommentReaction(reply.commentId, emoji)).toEqual({ added: false });
      expect(await reactions(tenant).pluck('user_id')).toEqual([user.userId]);
      expect(await getCommentsReactionsBatch([reply.commentId])).toEqual({ reactions: {}, userNames: {} });

      signIn(user);
      expect(await deleteComment(root.commentId)).toBeUndefined();
      expect(await comments(tenant).where('comment_id', root.commentId).first()).toMatchObject({
        deleted_at: expect.any(Date), note: '[deleted]',
      });
      expect(await comments(tenant).where('comment_id', reply.commentId).first('note')).toEqual({ note });
      expect(await deleteComment(reply.commentId)).toBeUndefined();
      expect(await comments(tenant).where('comment_id', reply.commentId)).toEqual([]);
      expect(await reactions(tenant)).toEqual([]);
      expect(await thread()).toMatchObject({ ...originalThread, reply_count: 0 });
    } finally {
      appDb.removeListener('query', captureWrite);
    }
    expect(await sideEffects()).toEqual(before);
    expect([...new Set(writes)].sort()).toEqual(['comment_reactions', 'comment_threads', 'comments']);
    for (const effect of Object.values(effects)) expect(effect).not.toHaveBeenCalled();
  });

  it('conceals private roots and replies from seats, including a former staff author', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    signIn(tech);
    const { conversationId } = await createViaAction(owner.ownerId);
    const root = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput()));
    const reply = published(await replyToTicketConversationMessage(owner.ownerId, conversationId,
      { ...messageInput(), parentCommentId: root.commentId }));
    const before = await storedState(tenant);

    signIn(seat);
    expect(await getTicketConversation(owner.ownerId, conversationId)).toBeNull();
    await expectConcealed(root.commentId);
    await expectConcealed(reply.commentId);
    signIn(tech);
    const { arrangement_id } = await db('co_managed_seat_arrangements').where({ tenant, client_id: clientId }).first();
    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(trx, { tenant, userId: tech.userId }, CO_MANAGED_SEAT_RESOLVER_ID);
      await trx('co_managed_seat_assignments').insert({
        tenant, assignment_id: randomUUID(), arrangement_id, user_id: tech.userId, state: 'active',
      });
    });
    expect(await resolveConversationAccess(owner, tech, { db })).toMatchObject({ status: 'allowed', audiences: ['shared_it'] });
    await expectConcealed(root.commentId);
    await expectConcealed(reply.commentId);
    expect(await storedState(tenant)).toEqual(before);
  });

  it('uses ordinary permissions for staff and for seats in readable shared IT conversations', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    signIn(tech);
    const { conversationId } = await createViaAction(owner.ownerId, actionInput({ audience: 'shared_it' }));
    const root = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput()));
    const before = await storedState(tenant);
    signIn(seat);
    expect(await getTicketConversation(owner.ownerId, conversationId)).not.toBeNull();
    expect(await updateComment(root.commentId, { note })).toMatchObject({ actionError: expect.stringMatching(/own comments/i) });
    expect(await deleteComment(root.commentId)).toMatchObject({ actionError: expect.stringMatching(/own comments/i) });
    expect(await storedState(tenant)).toEqual(before);
    expect(await toggleCommentReaction(root.commentId, emoji)).toEqual({ added: true });
    const reply = published(await replyToTicketConversationMessage(owner.ownerId, conversationId,
      { ...messageInput(), parentCommentId: root.commentId }));
    expect(await updateComment(reply.commentId, { note })).toBeUndefined();
    expect(await comments(tenant).where('comment_id', reply.commentId).first('note')).toEqual({ note });
    const leaf = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput()));
    expect(await deleteComment(leaf.commentId)).toBeUndefined();
    expect(await comments(tenant).where('comment_id', leaf.commentId)).toEqual([]);
    expect(await db('comment_threads').where({ tenant, thread_id: leaf.threadId })).toEqual([]);
    const afterSeatEdit = await storedState(tenant);
    await db('co_managed_seat_board_scopes').where({ tenant, board_id: boardId }).delete();
    await expectConcealed(reply.commentId);
    expect(await storedState(tenant)).toEqual(afterSeatEdit);

    signIn(tech);
    await db('role_permissions').where({ tenant }).whereIn('role_id',
      db('user_roles').where({ tenant, user_id: tech.userId }).select('role_id'),
    ).whereIn('permission_id', db('permissions').where({ tenant, action: 'update' }).select('permission_id')).delete();
    const readOnlyState = await storedState(tenant);
    expect(await getTicketConversation(owner.ownerId, conversationId)).not.toBeNull();
    expect(await updateComment(root.commentId, { note })).toMatchObject({ permissionError: expect.any(String) });
    expect(await deleteComment(root.commentId)).toMatchObject({ permissionError: expect.any(String) });
    expect(await storedState(tenant)).toEqual(readOnlyState);
  });

  it('conceals a revoked author, a closed capability, and missing or foreign IDs with no writes', async () => {
    const { tenant, owner, tech } = await world();
    const outsider = await world();
    signIn(outsider.tech);
    const other = await createViaAction(outsider.owner.ownerId);
    const foreign = published(await postTicketConversationMessage(outsider.owner.ownerId, other.conversationId, messageInput()));
    signIn(tech);
    const { conversationId } = await createViaAction(owner.ownerId);
    const root = published(await postTicketConversationMessage(owner.ownerId, conversationId, messageInput()));
    expect(await toggleCommentReaction(root.commentId, emoji)).toEqual({ added: true });
    const before = await storedState(tenant);
    const foreignBefore = await storedState(outsider.tenant);
    const client = await createUser(tenant, ['read', 'update'], 'client');
    signIn(client, 'client');
    await expectConcealed(root.commentId);
    signIn(tech);
    await expectConcealed(foreign.commentId);
    await expectConcealed(randomUUID());
    await expectConcealed('invalid-id');

    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    await expectConcealed(root.commentId);
    delete process.env.FORCE_CAPABILITIES;

    await db('role_permissions').where({ tenant }).whereIn('permission_id',
      db('permissions').where({ tenant, action: 'read' }).select('permission_id'),
    ).delete();
    expect(await getTicketConversation(owner.ownerId, conversationId)).toBeNull();
    await expectConcealed(root.commentId);
    expect(await storedState(tenant)).toEqual(before);
    expect(await storedState(outsider.tenant)).toEqual(foreignBefore);
  });

  it('keeps main-stream edit, reaction and deletion working with the kill switch on', async () => {
    const { tenant, owner } = await world();
    const user = await createUser(tenant, ['read', 'update', 'delete']);
    signIn(user);
    const native = await Comment.insertRecord(appDb, tenant, {
      ticket_id: owner.ownerId, user_id: user.userId, author_type: 'internal',
      note: 'Native note', is_internal: true, is_resolution: false,
    });
    const id = native.comment_id!;
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    expect(await updateComment(id, { note })).toBeUndefined();
    expect(await comments(tenant).where('comment_id', id).first('note')).toEqual({ note });
    expect(await toggleCommentReaction(id, emoji)).toEqual({ added: true });
    expect(await reactions(tenant).pluck('user_id')).toEqual([user.userId]);
    expect(await deleteComment(id)).toBeUndefined();
    expect(await comments(tenant).where('comment_id', id)).toEqual([]);
    expect(await reactions(tenant)).toEqual([]);
  });
});

describe('T011: named conversations through v1 API-key routes', () => {
  async function apiKey({ tenant, userId }: ConversationActor, purpose = 'general') {
    const prefix = purpose === 'mobile_session' ? principalApiKeyPrefix('co_managed_seat') : '';
    const key = prefix + randomBytes(32).toString('hex');
    await insert('api_keys', {
      tenant, user_id: userId, api_key: createHash('sha256').update(key).digest('hex'),
      description: 'T011 ticket conversations', purpose, active: true,
    });
    return key;
  }

  async function routesFor(ticketId: string, key?: string, tenant?: string) {
    const collection = await import('../../app/api/v1/tickets/[id]/conversations/route');
    const detail = await import('../../app/api/v1/tickets/[id]/conversations/[conversationId]/route');
    const messages = await import('../../app/api/v1/tickets/[id]/conversations/[conversationId]/messages/route');
    const base = `http://localhost/api/v1/tickets/${ticketId}/conversations`;
    const request = (url: string, method: string, body?: object | string) => new NextRequest(url, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(key ? { 'x-api-key': key } : {}),
        ...(tenant ? { 'x-tenant-id': tenant } : {}),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return {
      list: () => collection.GET(request(base, 'GET'), { params: Promise.resolve({ id: ticketId }) }),
      create: (body: object | string) =>
        collection.POST(request(base, 'POST', body), { params: Promise.resolve({ id: ticketId }) }),
      detail: (conversationId: string) =>
        detail.GET(request(`${base}/${conversationId}`, 'GET'), { params: Promise.resolve({ id: ticketId, conversationId }) }),
      post: (conversationId: string, body: object | string) =>
        messages.POST(request(`${base}/${conversationId}/messages`, 'POST', body),
          { params: Promise.resolve({ id: ticketId, conversationId }) }),
    };
  }

  async function responseData(response: Response, status = 200) {
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body.data;
  }

  const notFound = { error: { code: 'NOT_FOUND', message: 'Resource not found' } };

  async function expectClosed(routes: Awaited<ReturnType<typeof routesFor>>) {
    const responses = [
      await routes.list(), await routes.create('{'), await routes.detail('invalid'),
      await routes.post('invalid', '{'),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    }
  }

  it('creates, lists, reads, publishes and replies through real API-key authentication', async () => {
    const { tenant, owner, tech, clientId } = await world();
    const key = await apiKey(tech);
    const routes = await routesFor(owner.ownerId, key);
    expect(await responseData(await routes.list())).toEqual([]);

    const creation = { name: '  Private discussion  ', creationOperationId: randomUUID() };
    const conversation = await responseData(await routes.create(creation), 201);
    expect(conversation).toMatchObject({
      name: 'Private discussion', kind: 'internal', audience: 'organization_private',
      ownerId: owner.ownerId, tenant, createdBy: tech.userId,
    });
    expect(await responseData(await routes.create(creation), 201)).toEqual(conversation);
    expect((await routes.create({ ...creation, name: 'Different' })).status).toBe(409);
    expect(await responseData(await routes.list())).toEqual([conversation]);

    const { conversationId } = conversation;
    const rootInput = messageInput('Private message');
    const root = await responseData(await routes.post(conversationId, rootInput), 201);
    expect(await responseData(await routes.post(conversationId, rootInput), 201)).toEqual(root);
    expect((await routes.post(conversationId, { ...rootInput, content: 'Different' })).status).toBe(409);
    const reply = await responseData(await routes.post(conversationId, {
      ...messageInput('Private reply'), parentCommentId: root.commentId,
    }), 201);
    expect(reply.threadId).toBe(root.threadId);

    const neighbor = await responseData(await routes.create({ ...creation, creationOperationId: randomUUID() }), 201);
    expect((await routes.post(neighbor.conversationId, { ...messageInput(), parentCommentId: root.commentId })).status).toBe(404);
    const otherTicket = await createTicket(tenant, clientId);
    const otherRoutes = await routesFor(otherTicket.ownerId, key, tenant);
    expect((await otherRoutes.detail(conversationId)).status).toBe(404);
    expect((await otherRoutes.post(conversationId, messageInput())).status).toBe(404);

    await seedConversationThread(owner, null, null, 'Native message');
    expect(await responseData(await routes.detail(conversationId))).toEqual({
      // One attention event each for the post and the reply; the replayed and refused posts add none.
      conversation: { ...conversation, attentionVersion: 2 },
      messages: [
        expect.objectContaining({ comment_id: root.commentId, parent_comment_id: null, note: rootInput.content, user_id: tech.userId }),
        expect.objectContaining({ comment_id: reply.commentId, parent_comment_id: root.commentId, note: 'Private reply', user_id: tech.userId }),
      ],
    });
    expect(await responseData(await routes.detail(neighbor.conversationId))).toMatchObject({ messages: [] });
    expect((await routes.create({ ...creation, tenant: randomUUID() })).status).toBe(400);
  });

  it('returns neutral 404 before validation when closed and preserves serving when admission ends', async () => {
    const { tenant, owner, tech } = await world();
    const key = await apiKey(tech);
    const routes = await routesFor(owner.ownerId, key);
    setFlag(false);
    await expectClosed(routes);
    await expectClosed(await routesFor('invalid', key));
    expect((await (await routesFor(owner.ownerId)).list()).status).toBe(401);
    expect((await (await routesFor(owner.ownerId, randomUUID())).list()).status).toBe(401);

    setFlag(true);
    const creation = { name: 'Persistent', creationOperationId: randomUUID() };
    const conversation = await responseData(await routes.create(creation), 201);
    const { conversationId } = conversation;

    setFlag(false);
    expect(await responseData(await routes.list())).toEqual([conversation]);
    expect((await routes.create(creation)).status).toBe(404);
    const publication = await responseData(await routes.post(conversationId, messageInput()), 201);
    expect(await responseData(await routes.detail(conversationId))).toMatchObject({
      messages: [{ comment_id: publication.commentId }],
    });

    // Forced off wins even if admission and participation would both be true.
    setFlag(true);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    await expectClosed(routes);
    expect((await routes.detail(conversationId)).status).toBe(404);
    expect((await routes.post(conversationId, messageInput())).status).toBe(404);
    expect(await rows(tenant)).toHaveLength(1);
    delete process.env.FORCE_CAPABILITIES;
    expect(await responseData(await routes.detail(conversationId))).toMatchObject({
      messages: [{ comment_id: publication.commentId }],
    });
  });

  it('limits creation and direct publication to internal kinds while reading stored unavailable kinds', async () => {
    const { owner, tech } = await world();
    const routes = await routesFor(owner.ownerId, await apiKey(tech));
    const creation = { name: 'Vendor', creationOperationId: randomUUID() };
    for (const kind of ['email', 'unknown']) {
      expect((await routes.create({ ...creation, kind })).status).toBe(400);
    }
    expect(await rows(owner.tenant)).toHaveLength(0);
    const conversationId = await storeRow(owner, { kind: 'email' });
    expect(await responseData(await routes.detail(conversationId))).toMatchObject({
      conversation: { kind: 'email', kindRegistered: false, canPost: false }, messages: [],
    });
    expect((await routes.post(conversationId, messageInput())).status).toBe(400);
  });

  it('enforces ticket scope, read and update permissions, and live-seat audience eligibility', async () => {
    const tenant = await createTenant();
    const clientId = await createClient(tenant);
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const tech = await createUser(tenant);
    const routes = await routesFor(owner.ownerId, await apiKey(tech));
    const createShared = { name: 'Shared', audience: 'shared_it', creationOperationId: randomUUID() };
    expect((await routes.create(createShared)).status).toBe(403);

    const seat = await makeSeat(tenant, clientId, boardId);
    const otherSeat = await makeSeat(tenant, await createClient(tenant), boardId);
    const shared = await responseData(await routes.create(createShared), 201);
    const secret = await responseData(await routes.create({ name: 'Private', creationOperationId: randomUUID() }), 201);
    await responseData(await routes.post(secret.conversationId, messageInput('Private content')), 201);

    const seatRoutes = await routesFor(owner.ownerId, await apiKey(seat, 'mobile_session'));
    expect(await responseData(await seatRoutes.list())).toMatchObject([{ conversationId: shared.conversationId }]);
    expect((await seatRoutes.detail(secret.conversationId)).status).toBe(404);
    expect((await seatRoutes.post(secret.conversationId, messageInput())).status).toBe(404);
    await responseData(await seatRoutes.post(shared.conversationId, messageInput('Seat message')), 201);

    const readOnly = await routesFor(owner.ownerId, await apiKey(await createUser(tenant, ['read'])));
    expect(await responseData(await readOnly.detail(secret.conversationId))).toMatchObject({
      conversation: { canPost: false }, messages: [{ note: 'Private content' }],
    });
    expect((await readOnly.post(secret.conversationId, messageInput())).status).toBe(403);
    expect((await readOnly.create({ name: 'Denied', creationOperationId: randomUUID() })).status).toBe(403);

    for (const deniedKey of [
      await apiKey(await createUser(tenant, [])),
      await apiKey(otherSeat, 'mobile_session'),
      await apiKey((await world()).tech),
    ]) {
      const deniedRoutes = await routesFor(owner.ownerId, deniedKey);
      expect(await responseData(await deniedRoutes.list())).toEqual([]);
      const detail = await deniedRoutes.detail(secret.conversationId);
      expect(detail.status).toBe(404);
      expect(await detail.json()).toEqual(notFound);
      expect((await deniedRoutes.post(secret.conversationId, messageInput())).status).toBe(404);
    }
  });
});

const memory: ConversationFileStorage = {
  upload: async (path, content) => { objects.set(path, new Uint8Array(content)); },
  download: async (path) => objects.get(path)!,
  delete: async (path) => { objects.delete(path); },
};

/** A file staged on the conversation by its author, as a later upload control would. */
async function stageFile(actor: ConversationActor, conversationId: string, text = 'file body'): Promise<string> {
  const file = await uploadConversationFile(appDb, actor,
    { ownerType: 'conversation', ownerId: conversationId, conversationId },
    { fileId: randomUUID(), fileName: `${text}.txt`, mimeType: 'text/plain', content: Buffer.from(text) }, memory);
  return file.fileId;
}

const fileState = (tenant: string, connection: Knex | Knex.Transaction = db) => Promise.all([
  connection('conversation_file_publications').where({ tenant }).orderBy('operation_id'),
  connection('conversation_files').where({ tenant }).orderBy('file_id'),
]);
const copiesOf = (tenant: string, operationId: string) =>
  db('conversation_files').where({ tenant, publication_operation_id: operationId }).orderBy('file_name');
const documentTables = ['documents', 'document_associations', 'external_files', 'ticket_comment_attachments'];
const documentRows = (tenant: string) => Promise.all(documentTables.map((table) => db(table).where({ tenant })));

describe('T020: sharing into a private prepared draft', () => {
  const lineage = (tenant: string) => db('conversation_lineage').where({ tenant });

  it('discovers and downloads a main-stream copy for a seat with read scope and no write allocation', async ({ onTestFinished }) => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    const privateConversation = await storeRow(owner);
    const ticketId = owner.ownerId;
    signIn(tech);
    const request = { ...messageInput('Private source'), fileIds: [await stageFile(tech, privateConversation, 'published bytes')] };
    const { commentId: sourceCommentId } = published(await postTicketConversationMessage(ticketId, privateConversation, request));
    const [original] = await copiesOf(tenant, request.operationId);
    const revision = await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId, destinationConversationId: null, selectedFileIds: [original.file_id], expectedRevision: 0,
    }, memory);
    const [copyId] = (await getConversationDraft(appDb, tech, owner, null)).payload!.selectedFileIds;
    const nativeComment = { ticket_id: ticketId, user_id: tech.userId, author_type: 'internal' as const,
      is_internal: false, is_resolution: false, note: 'Public reply' };
    const ordinary = await Comment.insert(db, tenant, { ...nativeComment, note: 'Ordinary comment' });
    const reply = await Comment.insert(db, tenant, nativeComment);
    expect(await findCommentById(reply)).toMatchObject({ has_published_share_files: false });
    expect(await consumePreparedTicketConversationDraft(ticketId, { revision, commentId: reply }))
      .toEqual({ ok: true, result: null });

    // The review fixture has an active client/board assignment without a backing allocation.
    // Install the same mutation gate as the server so read and update authority differ.
    const { registerCoManagedSeatWriteAdmission } = await import('@alga-psa/co-managed/seatWriteAdmission');
    registerCoManagedSeatWriteAdmission();
    onTestFinished(resetMutationAdmissionGate);

    const files = [{ fileId: copyId, fileName: 'published bytes.txt', size: 15 }];
    const readFile = (fileId: string) => downloadConversationFile(new Request('http://localhost/file'),
      { params: Promise.resolve({ fileId }) });
    const expectHints = async () => {
      expect(await findCommentsByTicketId(ticketId)).toEqual([
        expect.objectContaining({ comment_id: ordinary, has_published_share_files: false }),
        expect.objectContaining({ comment_id: reply, has_published_share_files: true }),
      ]);
      expect(await findCommentById(reply)).toMatchObject({ has_published_share_files: true });
    };
    await expectHints();
    expect(await listTicketConversationShareDetails(ticketId, [ordinary, reply])).toEqual({
      ok: true, result: { [reply]: { files, origin: expect.objectContaining({ sourceCommentId, sourceConversationId: privateConversation }) } },
    });
    for (const fileId of [copyId, original.file_id]) {
      const download = await readFile(fileId);
      expect(download.status).toBe(200);
      expect(await download.text()).toBe('published bytes');
    }

    signIn(seat);
    expect(await listTicketConversations(ticketId)).toEqual([]);
    await expectHints();
    const details = await listTicketConversationShareDetails(ticketId, [ordinary, reply, sourceCommentId]);
    const download = await readFile(copyId);
    expect({ details, downloadStatus: download.status }).toEqual({
      details: { ok: true, result: { [reply]: { files, origin: null } } },
      downloadStatus: 200,
    });
    expect(await download.text()).toBe('published bytes');
    expect((await readFile(original.file_id)).status).toBe(404);
    await expect(getConversationDraft(appDb, seat, owner, null))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });

    await db('users').where({ tenant, user_id: seat.userId }).update({ is_inactive: true });
    for (const denied of [seat, await makeSeat(tenant, await createClient(tenant), boardId), (await world()).tech]) {
      signIn(denied);
      expect(await listTicketConversationShareDetails(ticketId, [reply])).toEqual({ ok: true, result: {} });
      expect((await readFile(copyId)).status).toBe(404);
    }

    signIn(tech);
    setFlag(false);
    expect(await listTicketConversations(ticketId)).toHaveLength(1);
    expect(await findCommentById(reply)).not.toHaveProperty('has_published_share_files');
    expect(await listTicketConversationShareDetails(ticketId, [reply]))
      .toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    expect((await readFile(copyId)).status).toBe(404);
  });

  it('preserves ordinary JSON and prose while extracting text from rich messages', async () => {
    const { owner, tech } = await world();
    const conversation = await storeRow(owner);
    const cases = [
      ['{"error":"timeout","code":504}', '{"error":"timeout","code":504}'],
      ['[1,2,3]', '[1,2,3]'],
      ['{"type":"event","content":"<b>literal</b>"}', '{"type":"event","content":"<b>literal</b>"}'],
      ['{"type":"paragraph","content":[1,2,3]}', '{"type":"paragraph","content":[1,2,3]}'],
      ['[{"type":"paragraph","content":"Edited message"}]', 'Edited message'],
      [JSON.stringify([
        { type: 'paragraph', content: [
          { type: 'link', href: 'https://example.com/hidden', content: [{ type: 'text', text: 'Visible link label' }] },
        ] },
        { type: 'divider' },
      ]), 'Visible link label'],
      ['[{"type":"paragraph","content":"Before"},{"type":"horizontalRule"},{"type":"paragraph","content":"After"}]', 'Before\n\nAfter'],
      ['[]', '[]'],
      ['Diagnostic data:12345', 'Diagnostic data:12345'],
      ['Before <strong>bold</strong><br>After', 'Before bold\nAfter'],
      ['Report data:text/plain;charset=utf-8,secret', 'Report'],
      ['Report data:;base64,AAAA', 'Report'],
      ['{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Rich text"}]}]}', 'Rich text'],
    ];
    let revision = 0;
    for (const [note, expected] of cases) {
      const source = await publishConversationMessage(appDb, tech, owner, conversation, messageInput(note), null);
      revision = await prepareConversationShare(appDb, tech, owner, {
        sourceCommentId: source.commentId, destinationConversationId: null,
        expectedRevision: revision, confirmedReplacementRevision: revision,
      });
      expect((await getConversationDraft(appDb, tech, owner, null)).payload?.content).toBe(expected);
    }
  });

  it.each([
    { label: 'an inline username', destination: 'main', username: 'Sam', inline: true, expected: 'Ask @Sam before sending' },
    { label: 'a mention-only paragraph', destination: 'named', username: 'Sam', inline: false, expected: '@Sam' },
    { label: 'a display name without a username', destination: 'named', username: undefined, inline: false, expected: '@[Sam Rivera]' },
  ])('preserves $label as plain text in a $destination draft', async ({ destination, username, inline, expected }) => {
    const { tenant, owner, tech } = await world();
    const sourceConversation = await storeRow(owner);
    const destinationConversationId = destination === 'main' ? null : await storeRow(owner);
    const { userId } = await createUser(tenant);
    const mentionNode = { type: 'mention', attrs: { userId, username, displayName: 'Sam Rivera' } };
    const content = inline
      ? [{ type: 'text', text: 'Ask ' }, mentionNode, { type: 'text', text: ' before sending' }]
      : [mentionNode];
    const note = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content }] });
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, messageInput(note), null);

    expect(await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: source.commentId, destinationConversationId, expectedRevision: 0,
    })).toBe(1);

    const draft = await getConversationDraft(appDb, tech, owner, destinationConversationId);
    expect(draft.payload?.content).toBe(expected);
    expect(draft.payload?.content).not.toContain(userId);
    expect(draft.payload?.content).not.toMatch(/<[^>]+>|"(?:mention|attrs)"/);
  });

  it('prepares a named reply in the main stream and records only its edited native publication', async () => {
    const { tenant, owner, tech } = await world();
    const sourceConversation = await storeRow(owner);
    const root = await publishConversationMessage(appDb, tech, owner, sourceConversation, messageInput(), null);
    const content = JSON.stringify([{ type: 'paragraph', content: [
      { type: 'link', href: 'https://example.com/hidden', content: [{ type: 'text', text: 'Vendor answer', styles: { bold: true } }] },
    ] }]);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, messageInput(content), root.commentId);
    const neighbour = await createUser(tenant);
    const publishedState = () => Promise.all(['comments', 'conversation_message_events',
      'conversation_notification_deliveries', 'conversation_message_publications'].map(table => db(table).where({ tenant }).pluck('comment_id')));
    const snapshot = await publishedState();
    const files = await fileState(tenant);
    signIn(tech);
    const request = { sourceCommentId: source.commentId, destinationConversationId: null, expectedRevision: 0 };
    expect(await prepareTicketConversationShare(owner.ownerId, request)).toEqual({ ok: true, result: 1 });
    expect(await getConversationDraft(appDb, tech, owner, null)).toEqual({ revision: 1, payload: draftInput(1, 'Vendor answer').payload });
    expect(await getConversationDraft(appDb, neighbour, owner, null)).toEqual({ revision: 0, payload: null });
    expect(await publishedState()).toEqual(snapshot);
    expect(await fileState(tenant)).toEqual(files);
    expect(await lineage(tenant)).toEqual([]);
    expect(effects.sendEventEmail).not.toHaveBeenCalled();

    await saveConversationDraft(appDb, tech, owner, null, draftInput(1, 'My edited answer'));
    await expect(consumePreparedConversationDraft(appDb, tech, owner, { revision: 2, commentId: source.commentId }))
      .rejects.toMatchObject({ code: 'CONVERSATION_DRAFT_COMMENT_NOT_FOUND' });
    const commentId = await Comment.insert(db, tenant, {
      ticket_id: owner.ownerId, user_id: tech.userId, author_type: 'internal', is_internal: false,
      is_resolution: false, note: 'My edited answer',
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await consumePreparedConversationDraft(appDb, tech, owner, { revision: 2, commentId });
    }
    expect(await lineage(tenant)).toHaveLength(1);
    const origin = await getConversationShareOrigin(appDb, neighbour, owner, commentId);
    expect(origin).toMatchObject({ sourceCommentId: source.commentId, sourceConversationId: sourceConversation,
      sourceContentHash: createHash('sha256').update(content).digest('hex') });
    const published = await db('comments').where({ tenant, comment_id: commentId }).first();
    expect(published.note).toBe('My edited answer');
    expect(JSON.stringify(published.metadata ?? {})).not.toContain(source.commentId);
    await db('comments').where({ tenant, comment_id: source.commentId }).update({ note: 'Edited source', updated_at: new Date() });
    expect(await getConversationShareOrigin(appDb, neighbour, owner, commentId)).toEqual(origin);
    expect(await db('comments').where({ tenant, comment_id: commentId }).first('note')).toEqual({ note: 'My edited answer' });

    expect(await listTicketConversationShareDetails(owner.ownerId, [commentId])).toMatchObject({
      ok: true, result: { [commentId]: { origin: { sourceCommentId: source.commentId }, files: [] } },
    });
    setFlag(false);
    const unavailable = { ok: false, code: 'CONVERSATION_UNAVAILABLE' };
    expect(await getTicketConversationDraft(owner.ownerId, null)).toEqual(unavailable);
    expect(await prepareTicketConversationShare(owner.ownerId, request)).toEqual(unavailable);
    expect(await listTicketConversationShareDetails(owner.ownerId, [commentId])).toEqual(unavailable);
    expect(await listTicketConversationShareFiles(owner.ownerId, source.commentId)).toEqual(unavailable);
    expect(await consumePreparedTicketConversationDraft(owner.ownerId, { revision: 2, commentId })).toEqual(unavailable);
    expect(await getConversationShareOrigin(appDb, neighbour, owner, commentId)).toEqual(origin);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    invalidateCapability('ticket-conversations');
    expect(await getConversationShareOrigin(appDb, neighbour, owner, commentId)).toBeNull();
  });

  it('fences replacement and named publication, and keeps ordinary and AI provenance separate', async () => {
    const { tenant, owner, tech } = await world();
    const destination = await storeRow(owner);
    const source = await Comment.insert(db, tenant, {
      ticket_id: owner.ownerId, user_id: tech.userId, author_type: 'internal', is_internal: true,
      is_resolution: false, note: '<p>Native message</p><script>hidden()</script>',
    });
    const request = { sourceCommentId: source, destinationConversationId: destination, expectedRevision: 1, selectedFileIds: [] };
    await saveConversationDraft(appDb, tech, owner, destination, draftInput(0, 'Keep my work'));
    await expect(prepareConversationShare(appDb, tech, owner, request)).rejects.toMatchObject(draftConflict);
    expect(await getConversationDraft(appDb, tech, owner, destination)).toEqual({ revision: 1, payload: draftInput(1, 'Keep my work').payload });
    await expect(prepareConversationShare(appDb, tech, owner, { ...request, confirmedReplacementRevision: 0 }))
      .rejects.toMatchObject(draftConflict);

    const confirmed = { ...request, confirmedReplacementRevision: 1 };
    const racers = await Promise.allSettled([prepareConversationShare(appDb, tech, owner, confirmed),
      prepareConversationShare(appDb, tech, owner, confirmed)]);
    expect(racers.filter(result => result.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: 2 }]);
    expect(racers.find(result => result.status === 'rejected')).toMatchObject({ reason: draftConflict });
    expect(await getConversationDraft(appDb, tech, owner, destination)).toEqual({ revision: 2, payload: draftInput(2, 'Native message').payload });

    await saveConversationDraft(appDb, tech, owner, destination, draftInput(2, ''));
    const post = { revision: 3, operationId: randomUUID() };
    await expect(publishConversationDraft(appDb, tech, owner, destination, post)).rejects.toMatchObject({ code: 'INVALID_CONVERSATION_MESSAGE' });
    expect(await lineage(tenant)).toHaveLength(0);
    expect((await getConversationDraft(appDb, tech, owner, destination)).revision).toBe(3);
    await saveConversationDraft(appDb, tech, owner, destination, draftInput(3, 'Reviewed message'));
    const published = await publishConversationDraft(appDb, tech, owner, destination, { ...post, revision: 4 });
    expect(await publishConversationDraft(appDb, tech, owner, destination, { ...post, revision: 4 })).toEqual(published);
    await expect(publishConversationDraft(appDb, tech, owner, destination, post)).rejects.toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });
    expect(await lineage(tenant)).toHaveLength(1);
    expect(await db('comments').where({ tenant, comment_id: published.commentId }).first('note')).toEqual({ note: 'Reviewed message' });
    expect(await getConversationShareOrigin(appDb, tech, owner, published.commentId))
      .toMatchObject({ sourceCommentId: source, sourceConversationId: null });
    expect(await fileState(tenant)).toEqual([[], []]);

    await prepareConversationShare(appDb, tech, owner, { ...request, expectedRevision: 5 });
    await discardConversationDraft(appDb, tech, owner, destination, 6);
    await savePreparedConversationDraft(appDb, tech, owner, destination, { content: 'AI preparation', expectedRevision: 7 }, { kind: 'ai', sourceCommentId: source });
    await publishConversationDraft(appDb, tech, owner, destination, { revision: 8, operationId: randomUUID() });
    await saveConversationDraft(appDb, tech, owner, destination, draftInput(9, 'Ordinary draft'));
    await publishConversationDraft(appDb, tech, owner, destination, { revision: 10, operationId: randomUUID() });
    expect(await lineage(tenant)).toHaveLength(1);
  });

  it('moves selected bytes between native attachments and protected copies without creating documents', async () => {
    const { tenant, owner, tech } = await world();
    const destination = await storeRow(owner);
    const body = Buffer.from('Document attachment');
    const fileId = randomUUID();
    const path = `test/${tenant}/${fileId}`;
    const documentId = randomUUID();
    const commentId = await Comment.insert(db, tenant, {
      ticket_id: owner.ownerId, user_id: tech.userId, author_type: 'internal', is_internal: true,
      is_resolution: false, note: 'Original native message',
    });
    const { role_id } = await db('user_roles').where({ tenant, user_id: tech.userId }).first();
    const permissionId = randomUUID();
    await insert('permissions', { tenant, permission_id: permissionId, resource: 'document', action: 'read', msp: true, client: false });
    await insert('role_permissions', { tenant, role_id, permission_id: permissionId });
    await insert('external_files', {
      tenant, file_id: fileId, file_name: 'source.txt', original_name: 'source.txt', mime_type: 'text/plain',
      file_size: body.length, storage_path: path, uploaded_by_id: tech.userId,
    });
    objects.set(path, body);
    await insert('documents', {
      tenant, document_id: documentId, document_name: 'source.txt', file_id: fileId, user_id: tech.userId, created_by: tech.userId,
    });
    await insert('document_associations', { tenant, document_id: documentId, entity_type: 'ticket', entity_id: owner.ownerId });
    await insert('ticket_comment_attachments', {
      tenant, ticket_id: owner.ownerId, comment_id: commentId, created_by: tech.userId, document_id: documentId,
      state: 'attached', expires_at: new Date(),
    });
    signIn(tech);
    expect(await listTicketConversationShareFiles(owner.ownerId, commentId)).toEqual({
      ok: true, result: [{ fileId, fileName: 'source.txt', size: body.length }],
    });
    const colleague = await createUser(tenant);
    signIn(colleague);
    expect(await listTicketConversationShareFiles(owner.ownerId, commentId)).toEqual({ ok: true, result: [] });
    signIn(tech);
    const before = await documentRows(tenant);

    const prepare = { sourceCommentId: commentId, destinationConversationId: destination, expectedRevision: 0, selectedFileIds: [fileId] };
    const interrupted: ConversationFileStorage = { ...memory, async upload(path, content, mimeType) {
      await memory.upload(path, content, mimeType);
      throw new Error('Storage interrupted');
    } };
    await expect(prepareConversationShare(appDb, tech, owner, prepare, interrupted)).rejects.toThrow('Storage interrupted');
    expect(await getConversationDraft(appDb, tech, owner, destination)).toEqual({ revision: 0, payload: null });
    expect(await lineage(tenant)).toEqual([]);
    const [[expired], [oldFile]] = await fileState(tenant);
    expect(objects.has(oldFile.storage_path)).toBe(true);
    await expect(prepareConversationShare(appDb, tech, owner, prepare, interrupted)).rejects.toThrow('Storage interrupted');
    expect((await fileState(tenant)).map(rows => rows.length)).toEqual([1, 1]);

    const afterRetention = new Date(Date.now() + (CONVERSATION_FILE_RETENTION_DAYS + 1) * 86_400_000);
    expect(await cleanupConversationFiles(appDb, tenant, memory.delete, 100, afterRetention))
      .toMatchObject({ abandonedReceipts: 1, purgedFiles: 1, completedReceipts: 1 });
    expect(objects.has(oldFile.storage_path)).toBe(false);
    expect(await getConversationDraft(appDb, tech, owner, destination)).toEqual({ revision: 0, payload: null });

    const attempts = await Promise.allSettled([
      prepareConversationShare(appDb, tech, owner, prepare, memory),
      prepareConversationShare(appDb, tech, owner, prepare, memory),
    ]);
    expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: 1 }]);
    expect(attempts.find(attempt => attempt.status === 'rejected')).toMatchObject({ reason: draftConflict });
    expect((await fileState(tenant)).map(rows => rows.length)).toEqual([2, 2]);
    const [namedFile] = (await getConversationDraft(appDb, tech, owner, destination)).payload!.selectedFileIds;
    expect(namedFile).not.toBe(oldFile.file_id);
    expect(await getTicketConversationDraft(owner.ownerId, destination)).toMatchObject({
      ok: true, result: { revision: 1, contentFormat: 'plain-text' },
    });
    expect(await describeTicketConversationFiles(owner.ownerId, destination, [namedFile])).toEqual([
      { fileId: namedFile, fileName: 'source.txt', size: body.length },
    ]);
    signIn(colleague);
    expect(await describeTicketConversationFiles(owner.ownerId, destination, [namedFile])).toEqual([]);
    signIn(tech);
    const operation = { revision: 1, operationId: randomUUID() };
    const named = await publishConversationDraft(appDb, tech, owner, destination, operation);
    expect(await publishConversationDraft(appDb, tech, owner, destination, operation)).toEqual(named);
    const [receipts, copies] = await fileState(tenant);
    const published = receipts.filter(receipt => receipt.status === 'published');
    expect(published).toHaveLength(1);
    expect(published[0].operation_id).not.toBe(expired.operation_id);
    expect(copies.filter(copy => copy.publication_operation_id === published[0].operation_id))
      .toEqual([expect.objectContaining({ file_id: namedFile, purged_at: null })]);
    expect(await lineage(tenant)).toHaveLength(1);

    await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: named.commentId, destinationConversationId: null, expectedRevision: 0, selectedFileIds: [namedFile],
    }, memory);
    const [mainFile] = (await getConversationDraft(appDb, tech, owner, null)).payload!.selectedFileIds;
    await expect(readConversationFile(appDb, tech, mainFile, memory)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    const mainComment = await Comment.insert(db, tenant, {
      ticket_id: owner.ownerId, user_id: tech.userId, author_type: 'internal', is_internal: true,
      is_resolution: false, note: 'Reposted to main stream',
    });
    await consumePreparedConversationDraft(appDb, tech, owner, { revision: 1, commentId: mainComment });
    expect(Buffer.from((await readConversationFile(appDb, tech, mainFile, memory)).content)).toEqual(body);
    expect(await listTicketConversationShareDetails(owner.ownerId, [mainComment])).toMatchObject({
      ok: true, result: { [mainComment]: { files: [{ fileId: mainFile, fileName: 'source.txt', size: body.length }] } },
    });
    expect(await documentRows(tenant)).toEqual(before);
    expect(await lineage(tenant)).toHaveLength(2);
  });

  it('publishes a shared draft with its shared files, or with the author’s own instead', async () => {
    const { owner, tech } = await world();
    signIn(tech);
    const sourceConversation = await storeRow(owner);
    const destination = await storeRow(owner);
    const sourceRequest = { ...messageInput('Note with a file'), fileIds: [await stageFile(tech, sourceConversation, 'shared')] };
    await prepareConversationMessageFiles(appDb, tech, owner, sourceConversation, sourceRequest, memory);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, sourceRequest, null);
    const [sourceCopy] = await copiesOf(owner.tenant, sourceRequest.operationId);
    const share = { sourceCommentId: source.commentId, destinationConversationId: destination, selectedFileIds: [sourceCopy.file_id] };
    const filesOf = async (commentId: string) => (await getTicketConversation(owner.ownerId, destination))
      ?.messages.find((message) => message.comment_id === commentId)?.files?.map((file) => file.fileId);

    let revision = await prepareConversationShare(appDb, tech, owner, { ...share, expectedRevision: 0 }, memory);
    const [shared] = (await getConversationDraft(appDb, tech, owner, destination)).payload!.selectedFileIds;
    const first = await publishConversationDraft(appDb, tech, owner, destination, { revision, operationId: randomUUID() }, memory);
    expect(await filesOf(first.commentId)).toEqual([shared]);

    revision = await prepareConversationShare(appDb, tech, owner, { ...share, expectedRevision: revision + 1 }, memory);
    const upload = await stageFile(tech, destination, 'own');
    revision = await saveConversationDraft(appDb, tech, owner, destination, {
      expectedRevision: revision,
      payload: { ...draftInput(revision, 'Replaced the file').payload, selectedFileIds: [upload] },
    });
    const operationId = randomUUID();
    const second = await publishConversationDraft(appDb, tech, owner, destination, { revision, operationId }, memory);
    expect(await filesOf(second.commentId)).toEqual((await copiesOf(owner.tenant, operationId)).map((copy) => copy.file_id));
    expect(await filesOf(second.commentId)).toHaveLength(1);
    expect(await db('conversation_lineage').where({ tenant: owner.tenant, destination_comment_id: second.commentId })
      .first('file_operation_id')).toEqual({ file_operation_id: null });
  });

  it('publishes an untouched file-only prepared draft with the empty editor content', async () => {
    const { owner, tech, tenant } = await world();
    signIn(tech);
    const sourceConversation = await storeRow(owner);
    const destination = await storeRow(owner);
    const emptyEditor = '[{"type":"paragraph","content":[]}]';
    const request = { ...messageInput(emptyEditor), fileIds: [await stageFile(tech, sourceConversation, 'file-only')] };
    await prepareConversationMessageFiles(appDb, tech, owner, sourceConversation, request, memory);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, request, null);
    const [sourceCopy] = await copiesOf(tenant, request.operationId);
    const revision = await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: source.commentId, destinationConversationId: destination, expectedRevision: 0,
      selectedFileIds: [sourceCopy.file_id],
    }, memory);
    const draft = await getConversationDraft(appDb, tech, owner, destination);
    expect(draft.payload?.content).toBe('');
    const [fileId] = draft.payload!.selectedFileIds;
    const publication = { revision, operationId: randomUUID() };
    const result = await publishConversationDraft(appDb, tech, owner, destination, publication, memory);
    expect(await publishConversationDraft(appDb, tech, owner, destination, publication, memory)).toEqual(result);
    expect((await getTicketConversation(owner.ownerId, destination))?.messages).toMatchObject([
      { comment_id: result.commentId, note: emptyEditor, files: [{ fileId }] },
    ]);
    expect(await readConversationFile(appDb, tech, fileId, memory)).toMatchObject({ file: { fileName: 'file-only.txt' } });
  });

  it.each([false, true])('publishes only the edited share selection (new upload: %s)', async (withUpload) => {
    const { owner, tenant } = await world();
    const tech = await createUser(tenant, ['read', 'update', 'delete']);
    signIn(tech);
    const sourceConversation = await storeRow(owner);
    const destination = await storeRow(owner);
    const request = { ...messageInput('With files'), fileIds: [
      await stageFile(tech, sourceConversation, 'keep'),
      await stageFile(tech, sourceConversation, 'remove'),
    ] };
    await prepareConversationMessageFiles(appDb, tech, owner, sourceConversation, request, memory);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, request, null);
    const revision = await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: source.commentId, destinationConversationId: destination, expectedRevision: 0,
      selectedFileIds: (await copiesOf(tenant, request.operationId)).map(copy => copy.file_id),
    }, memory);
    const draft = await getConversationDraft(appDb, tech, owner, destination);
    const [kept, removed] = draft.payload!.selectedFileIds;
    const upload = withUpload ? await stageFile(tech, destination, 'new') : null;
    const editedRevision = await saveConversationDraft(appDb, tech, owner, destination, {
      expectedRevision: revision,
      payload: { ...draft.payload!, selectedFileIds: upload ? [kept, upload] : [kept] },
    });
    const publication = { revision: editedRevision, operationId: randomUUID() };
    const result = await publishConversationDraft(appDb, tech, owner, destination, publication, memory);
    expect(await publishConversationDraft(appDb, tech, owner, destination, publication, memory)).toEqual(result);
    const uploadedCopies = await copiesOf(tenant, publication.operationId);
    expect(uploadedCopies.map(copy => copy.source_file_id)).toEqual(upload ? [upload] : []);
    const expectedIds = [kept, ...uploadedCopies.map(copy => copy.file_id)].sort();
    const message = (await getTicketConversation(owner.ownerId, destination))?.messages.find(
      message => message.comment_id === result.commentId);
    expect(message?.files?.map(file => file.fileId).sort()).toEqual(expectedIds);
    await expect(readConversationFile(appDb, tech, removed, memory)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect(await db('conversation_files').where({ tenant, file_id: removed }).first()).toMatchObject({
      discarded_at: expect.any(Date), cleanup_next_attempt_at: expect.any(Date),
    });
    const share = await lineage(tenant).where({ destination_comment_id: result.commentId }).first();
    const receipt = await db('conversation_file_publications').where({ tenant, operation_id: share.file_operation_id }).first();
    expect(receipt.manifest.map((entry: { fileId: string }) => entry.fileId)).toEqual([kept]);
    const listed = await listTicketConversationShareFiles(owner.ownerId, result.commentId);
    expect(listed.ok && listed.result.map(file => file.fileId).sort()).toEqual(expectedIds);
    const another = await storeRow(owner);
    await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: result.commentId, destinationConversationId: another, expectedRevision: 0,
      selectedFileIds: expectedIds,
    }, memory);
    expect((await getConversationDraft(appDb, tech, owner, another)).payload?.selectedFileIds).toHaveLength(expectedIds.length);

    const originalIds = (await copiesOf(tenant, request.operationId)).map(copy => copy.file_id);
    expect(await deleteComment(result.commentId)).toBeUndefined();
    expect(await db('conversation_files').where({ tenant }).whereIn('file_id', [removed, ...expectedIds, ...(upload ? [upload] : [])])).toEqual([]);
    expect((await copiesOf(tenant, request.operationId)).map(copy => copy.file_id)).toEqual(originalIds);
  });

  it('copies only files of the selected message and guards the origin separately from the copy', async () => {
    const { tenant, tech, clientId } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const sourceConversation = await storeRow(owner);
    const destination = await storeRow(owner, { audience: 'shared_it' });
    const seat = await makeSeat(tenant, clientId, boardId);
    const colleague = await createUser(tenant);
    const upload = await stageFile(tech, sourceConversation, 'chosen');
    const omitted = await stageFile(tech, sourceConversation, 'omitted');
    const sourceRequest = { ...messageInput('Original note'), fileIds: [upload, omitted] };
    await prepareConversationMessageFiles(appDb, tech, owner, sourceConversation, sourceRequest, memory);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, sourceRequest, null);
    const [selected] = await copiesOf(tenant, sourceRequest.operationId);
    await saveConversationDraft(appDb, tech, owner, destination, draftInput(0, 'Keep this'));
    const request = { sourceCommentId: source.commentId, destinationConversationId: destination,
      expectedRevision: 1, confirmedReplacementRevision: 1 };
    const before = await fileState(tenant);
    await expect(prepareConversationShare(appDb, tech, owner, { ...request, selectedFileIds: [selected.file_id, upload] }, memory))
      .rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect(await fileState(tenant)).toEqual(before);
    expect(await getConversationDraft(appDb, tech, owner, destination)).toEqual({ revision: 1, payload: draftInput(1, 'Keep this').payload });
    for (const actor of [seat, await createUser(tenant, []), (await world()).tech]) {
      await expect(prepareConversationShare(appDb, actor, owner, { ...request, selectedFileIds: [selected.file_id] }, memory))
        .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    }
    await prepareConversationShare(appDb, tech, owner, { ...request, selectedFileIds: [selected.file_id] }, memory);
    const draft = await getConversationDraft(appDb, tech, owner, destination);
    const [copyId] = draft.payload!.selectedFileIds;
    expect(draft.payload!.selectedFileIds).toHaveLength(1);
    expect(copyId).not.toBe(selected.file_id);
    await expect(readConversationFile(appDb, tech, copyId, memory)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect(await documentRows(tenant)).toEqual(documentTables.map(() => []));
    const operation = { revision: 2, operationId: randomUUID() };
    await db.transaction(async trx => {
      await trx.raw('ALTER TABLE conversation_lineage ADD CONSTRAINT reject_test_share CHECK (false) NOT VALID');
      const messagesBefore = await trx('comments').where({ tenant }).pluck('comment_id');
      await expect(publishConversationDraft(trx, tech, owner, destination, operation)).rejects.toMatchObject({ code: '23514' });
      expect(await trx('comments').where({ tenant }).pluck('comment_id')).toEqual(messagesBefore);
      expect(await trx('conversation_lineage').where({ tenant })).toEqual([]);
      expect(await getConversationDraft(trx, tech, owner, destination)).toEqual(draft);
      expect(await trx('conversation_file_publications').where({ tenant }).pluck('status')).toEqual(expect.arrayContaining(['prepared', 'published']));
      await trx.raw('ALTER TABLE conversation_lineage DROP CONSTRAINT reject_test_share');
    });
    const copy = await publishConversationDraft(appDb, tech, owner, destination, operation);
    const origin = await getConversationShareOrigin(appDb, colleague, owner, copy.commentId);
    expect(origin).toMatchObject({ sourceCommentId: source.commentId });
    signIn(seat);
    const seatView = await getTicketConversation(owner.ownerId, destination);
    expect(seatView?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ note: 'Original note' })]));
    expect(JSON.stringify(seatView)).not.toContain(source.commentId);
    expect(await getConversationShareOrigin(appDb, seat, owner, copy.commentId)).toBeNull();
    await expect(readConversationFile(appDb, seat, selected.file_id, memory)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect(Buffer.from((await readConversationFile(appDb, seat, copyId, memory)).content).toString()).toBe('chosen');
    await db('comments').where({ tenant, comment_id: source.commentId }).update({ note: 'Updated private source', updated_at: new Date() });
    expect(await getConversationShareOrigin(appDb, colleague, owner, copy.commentId)).toEqual(origin);
    expect((await db('comments').where({ tenant, comment_id: copy.commentId }).first('note')).note).toBe('Original note');
    await db('comments').where({ tenant, comment_id: source.commentId }).update({ deleted_at: new Date() });
    expect(await getConversationShareOrigin(appDb, colleague, owner, copy.commentId)).toBeNull();
    expect(Buffer.from((await readConversationFile(appDb, seat, copyId, memory)).content).toString()).toBe('chosen');
  });
});

describe('files on named messages', () => {
  async function conversationWorld() {
    const base = await world();
    signIn(base.tech);
    const { conversationId } = await createViaAction(base.owner.ownerId);
    return { ...base, ticketId: base.owner.ownerId, conversationId };
  }

  it('publishes a post and a reply with their files, and creates no document rows', async () => {
    const { tenant, ticketId, conversationId, tech } = await conversationWorld();
    const first = await stageFile(tech, conversationId, 'alpha');
    const second = await stageFile(tech, conversationId, 'bravo');
    const request = { ...messageInput(), fileIds: [first, second] };
    const root = published(await postTicketConversationMessage(ticketId, conversationId, request));
    const replyRequest = { ...messageInput('Reply'), fileIds: [first], parentCommentId: root.commentId };
    published(await replyToTicketConversationMessage(ticketId, conversationId, replyRequest));

    expect(await db('conversation_file_publications').where({ tenant, operation_id: request.operationId }).first())
      .toMatchObject({ status: 'published', owner_type: 'conversation', owner_id: conversationId, actor_user_id: tech.userId });
    expect((await copiesOf(tenant, request.operationId)).map((copy) => copy.source_file_id)).toEqual([first, second]);
    expect(await copiesOf(tenant, replyRequest.operationId)).toHaveLength(1);
    // The message and its files share the operation id.
    expect(await db('conversation_message_publications').where({ tenant, operation_id: request.operationId }).first('comment_id'))
      .toEqual({ comment_id: root.commentId });
    expect(await documentRows(tenant)).toEqual(documentTables.map(() => []));
  });

  it('keeps the request hash of a message without files, and writes no file row for it', async () => {
    const { tenant, ticketId, conversationId, tech } = await conversationWorld();
    const request = { ...messageInput(), fileIds: [] };
    published(await postTicketConversationMessage(ticketId, conversationId, request));

    const legacy = createHash('sha256').update(JSON.stringify([
      tenant, tech.userId, 'ticket', ticketId, conversationId, 'internal', 'organization_private', null, request.content,
    ])).digest('hex');
    expect(await db('conversation_message_publications').where({ tenant }).pluck('request_hash')).toEqual([legacy]);
    expect(await fileState(tenant)).toEqual([[], []]);
  });

  it('returns the first message to sequential and concurrent retries without a second copy', async () => {
    const { tenant, ticketId, conversationId, tech } = await conversationWorld();
    const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId)] };
    const post = () => postTicketConversationMessage(ticketId, conversationId, request);
    const results = await Promise.all([post(), post(), post()]);
    published(results[0]);
    expect(results).toEqual(Array(3).fill(results[0]));
    expect(await post()).toEqual(results[0]);
    expect(await copiesOf(tenant, request.operationId)).toHaveLength(1);
    expect((await publicationState(tenant)).map((records) => records.length)).toEqual([1, 1, 1]);
  });

  it('conflicts when the same operation names different files', async () => {
    const { tenant, ticketId, conversationId, tech } = await conversationWorld();
    const file = await stageFile(tech, conversationId, 'alpha');
    const other = await stageFile(tech, conversationId, 'bravo');
    const request = { ...messageInput(), fileIds: [file] };
    published(await postTicketConversationMessage(ticketId, conversationId, request));
    const before = [await publicationState(tenant), await fileState(tenant)];

    for (const [changed, code] of [
      [{ ...request, fileIds: [other] }, 'FILE_OPERATION_CONFLICT'],
      [{ ...request, fileIds: [file, other] }, 'FILE_OPERATION_CONFLICT'],
      [{ ...request, fileIds: [] }, 'CONVERSATION_OPERATION_CONFLICT'],
      [{ ...request, content: 'Changed' }, 'CONVERSATION_OPERATION_CONFLICT'],
    ] as const) {
      expect(await postTicketConversationMessage(ticketId, conversationId, changed)).toEqual({ ok: false, code });
    }
    expect([await publicationState(tenant), await fileState(tenant)]).toEqual(before);
  });

  it('refuses a publication of another author or conversation, or for other files, and writes nothing', async () => {
    const { tenant, owner, ticketId, conversationId, tech } = await conversationWorld();
    const colleague = await createUser(tenant);
    const other = (await createViaAction(ticketId, actionInput({ name: 'Other' }))).conversationId;
    const file = await stageFile(tech, conversationId, 'alpha');
    const spare = await stageFile(tech, conversationId, 'bravo');
    const request = { ...messageInput(), fileIds: [file] };
    await prepareConversationMessageFiles(appDb, tech, owner, conversationId, request, memory);
    const before = [await publicationState(tenant), await fileState(tenant)];

    for (const [actor, destination, attempt, code] of [
      [colleague, conversationId, request, 'FILE_NOT_FOUND'],
      [tech, other, request, 'FILE_NOT_FOUND'],
      [tech, conversationId, { ...request, fileIds: [spare] }, 'FILE_OPERATION_CONFLICT'],
      [tech, conversationId, { ...messageInput(), fileIds: [file] }, 'FILE_NOT_FOUND'],
      [tech, conversationId, { ...request, fileIds: [file, file] }, 'INVALID_CONVERSATION_MESSAGE'],
    ] as const) {
      await expect(publishConversationMessage(appDb, actor, owner, destination, attempt, null)).rejects.toMatchObject({ code });
    }
    expect([await publicationState(tenant), await fileState(tenant)]).toEqual(before);
  });

  it('rolls the file publication back with a failed message, then accepts the same operation', async () => {
    const { tenant, owner, ticketId, conversationId, tech } = await conversationWorld();
    const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId)] };
    await prepareConversationMessageFiles(appDb, tech, owner, conversationId, request, memory);
    const before = [await publicationState(tenant), await fileState(tenant)];

    await db.transaction(async (trx) => {
      // The files are published before the message insert, which this constraint rejects.
      await trx.raw('ALTER TABLE comments ADD CONSTRAINT reject_s9_fixture CHECK (false) NOT VALID');
      await expect(publishConversationMessage(trx, tech, owner, conversationId, request, null))
        .rejects.toMatchObject({ code: '23514', constraint: 'reject_s9_fixture' });
      expect([await publicationState(tenant, trx), await fileState(tenant, trx)]).toEqual(before);
      await trx.raw('ALTER TABLE comments DROP CONSTRAINT reject_s9_fixture');
    });
    expect((await fileState(tenant))[0]).toMatchObject([{ status: 'prepared' }]);

    published(await postTicketConversationMessage(ticketId, conversationId, request));
    expect((await fileState(tenant))[0]).toMatchObject([{ status: 'published' }]);
  });

  it('returns expected file errors as codes, after the conversation checks', async () => {
    const { tenant, ticketId, conversationId, tech } = await conversationWorld();
    const colleague = await createUser(tenant);
    const theirs = await stageFile(colleague, conversationId);
    const before = await publicationState(tenant);
    const post = (fileIds: string[]) => postTicketConversationMessage(ticketId, conversationId, { ...messageInput(), fileIds });

    signIn(tech);
    expect(await post([randomUUID()])).toEqual({ ok: false, code: 'FILE_NOT_FOUND' });
    expect(await post([theirs])).toEqual({ ok: false, code: 'FILE_NOT_FOUND' });
    expect(await post(['nope'])).toEqual({ ok: false, code: 'INVALID_FILE' });
    expect(await post(Array.from({ length: 21 }, () => randomUUID()))).toEqual({ ok: false, code: 'FILE_LIMIT_EXCEEDED' });
    signIn(await createUser(tenant, ['read']));
    expect(await post([theirs])).toEqual({ ok: false, code: 'CONVERSATION_FORBIDDEN' });
    expect(await publicationState(tenant)).toEqual(before);
  });

  it('refuses a source from another conversation, on this ticket or another, and writes nothing', async () => {
    const { tenant, clientId, owner, ticketId, conversationId, tech } = await conversationWorld();
    const sibling = (await createViaAction(ticketId, actionInput({ name: 'Sibling' }))).conversationId;
    const elsewhereTicket = await createTicket(tenant, clientId);
    const elsewhere = (await createViaAction(elsewhereTicket.ownerId)).conversationId;
    // Staged by the same author, and published: readable to them, still not this conversation's.
    const staged = await stageFile(tech, sibling, 'sibling staged');
    const request = { ...messageInput(), fileIds: [await stageFile(tech, elsewhere, 'elsewhere published')] };
    published(await postTicketConversationMessage(elsewhereTicket.ownerId, elsewhere, request));
    const copy = (await copiesOf(tenant, request.operationId))[0].file_id as string;
    const before = [await publicationState(tenant), await fileState(tenant)];
    const stored = [...objects.keys()].sort();

    for (const source of [staged, request.fileIds[0], copy]) {
      expect(await postTicketConversationMessage(ticketId, conversationId, { ...messageInput(), fileIds: [source] }))
        .toEqual({ ok: false, code: 'FILE_NOT_FOUND' });
      await expect(prepareConversationFilePublication(appDb, tech,
        { ownerType: 'conversation', ownerId: conversationId, conversationId }, randomUUID(), [source], memory))
        .rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    }
    expect([await publicationState(tenant), await fileState(tenant)]).toEqual(before);
    expect([...objects.keys()].sort()).toEqual(stored);

    // Checked again as the message publishes, so a source that moved after preparing is refused too.
    const own = await stageFile(tech, conversationId, 'own');
    const prepared = { ...messageInput(), fileIds: [own] };
    await prepareConversationMessageFiles(appDb, tech, owner, conversationId, prepared, memory);
    await db('conversation_files').where({ tenant, file_id: own }).update({ owner_id: sibling });
    await expect(publishConversationMessage(appDb, tech, owner, conversationId, prepared, null))
      .rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
  });

  it('leaves no object behind when the conversation is deleted while its upload is running', async () => {
    const { tenant, ticketId, conversationId, tech } = await conversationWorld();
    const fileId = randomUUID();
    const path = `conversations/${tenant}/${fileId}`;
    const destination = { ownerType: 'conversation', ownerId: conversationId, conversationId };
    const source = { fileId, fileName: 'late.txt', mimeType: 'text/plain', content: Buffer.from('late bytes') };
    // The ticket goes while the bytes are in flight, and the object lands afterwards.
    const overtaken: ConversationFileStorage = {
      ...memory,
      upload: async (at, content) => {
        const remove = await db.transaction(async (trx) => {
          await trx('conversations').where({ tenant, conversation_id: conversationId }).forUpdate();
          const sessions = await deleteConversationFileRows(trx, tenant, [conversationId]);
          await trx('conversation_participants').where({ tenant, conversation_id: conversationId }).delete();
          await trx('conversations').where({ tenant, conversation_id: conversationId }).delete();
          return () => removeDeletedConversationFiles(db, tenant, sessions);
        });
        await remove();
        await memory.upload(at, content);
      },
    };

    await expect(uploadConversationFile(appDb, tech, destination, source, overtaken)).rejects.toThrow();
    expect(objects.has(path)).toBe(false);
    expect(await db('conversation_files').where({ tenant })).toEqual([]);
    // Nor can a later upload reserve a file for the conversation that is gone.
    await expect(uploadConversationFile(appDb, tech, destination, { ...source, fileId: randomUUID() }, memory)).rejects.toThrow();
    expect(await db('conversation_files').where({ tenant })).toEqual([]);
    expect(await db('tickets').where({ tenant, ticket_id: ticketId })).toHaveLength(1);
  });

  it('removes stored files after a ticket delete commits, and keeps them when it rolls back', async () => {
    const { tenant, ticketId, conversationId } = await conversationWorld();
    const tech = await createUser(tenant, ['read', 'update', 'delete']);
    // Unlike the conversation actions, delete decides from the session user itself.
    harness.session = { tenant, user_id: tech.userId, user_type: 'internal' } as typeof harness.session;
    const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId)] };
    published(await postTicketConversationMessage(ticketId, conversationId, request));
    const paths: string[] = await db('conversation_files').where({ tenant }).pluck('storage_path');
    expect(paths).toHaveLength(2);
    const before = await fileState(tenant);

    // The delete event is published inside the transaction, after the file rows are gone.
    effects.publishEvent.mockRejectedValueOnce(new Error('event bus down'));
    expect(await deleteTicket(ticketId)).toMatchObject({ success: false });
    expect(await fileState(tenant)).toEqual(before);
    expect(paths.every((path) => objects.has(path))).toBe(true);

    expect(await deleteTicket(ticketId)).toMatchObject({ success: true });
    expect(await fileState(tenant)).toEqual([[], []]);
    expect(paths.filter((path) => objects.has(path))).toEqual([]);
  });

  it('removes a deleted message\'s files, and each upload once no other message was made from it', async () => {
    const { tenant, ticketId, conversationId } = await conversationWorld();
    const tech = await createUser(tenant, ['read', 'update', 'delete']);
    signIn(tech);
    const shared = await stageFile(tech, conversationId, 'reused');
    const own = await stageFile(tech, conversationId, 'only-on-root');
    const rootRequest = { ...messageInput(), fileIds: [shared, own] };
    const root = published(await postTicketConversationMessage(ticketId, conversationId, rootRequest));
    const replyRequest = { ...messageInput('Reply'), fileIds: [shared], parentCommentId: root.commentId };
    const reply = published(await replyToTicketConversationMessage(ticketId, conversationId, replyRequest));
    const rootCopies = await copiesOf(tenant, rootRequest.operationId);
    const [replyCopy] = await copiesOf(tenant, replyRequest.operationId);
    const paths = async (): Promise<string[]> => (await db('conversation_files').where({ tenant }).pluck('storage_path')).sort();
    const stored = () => [...objects.keys()].filter((path) => path.startsWith(`conversations/${tenant}/`)).sort();
    const ids = async () => (await db('conversation_files').where({ tenant }).pluck('file_id')).sort();
    expect(stored()).toHaveLength(5);

    const GET = createConversationFileDownloadHandler({
      guard: () => null, resolveActor: async () => tech, getDb: async () => appDb, storage: () => memory,
    });
    const status = async (fileId: string) => (await GET(new Request('http://localhost/file'), { params: { fileId } })).status;

    // The root has a reply, so its row stays as a tombstone. Its files do not.
    expect(await deleteComment(root.commentId)).toBeUndefined();
    expect(await db('comments').where({ tenant, comment_id: root.commentId }).first('note')).toEqual({ note: '[deleted]' });
    expect(await ids()).toEqual([shared, replyCopy.file_id].sort());
    expect(stored()).toEqual(await paths());
    for (const fileId of [own, ...rootCopies.map((copy) => copy.file_id)]) expect(await status(fileId)).toBe(404);
    expect(await status(replyCopy.file_id)).toBe(200);
    const receipt = await db('conversation_file_publications').where({ tenant, operation_id: rootRequest.operationId }).first();
    expect(receipt.manifest.map((entry: { fileName: string }) => entry.fileName)).toEqual(['Removed file', 'Removed file']);
    // A retried post still answers with the first message, and brings nothing back.
    expect(published(await postTicketConversationMessage(ticketId, conversationId, rootRequest))).toEqual(root);
    expect(await ids()).toEqual([shared, replyCopy.file_id].sort());

    expect(await deleteComment(reply.commentId)).toBeUndefined();
    expect(await ids()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('keeps a message\'s files when its deletion rolls back', async () => {
    const { tenant, ticketId, conversationId } = await conversationWorld();
    const tech = await createUser(tenant, ['read', 'update', 'delete']);
    signIn(tech);
    const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId)] };
    const message = published(await postTicketConversationMessage(ticketId, conversationId, request));
    const before = await fileState(tenant);
    const paths: string[] = await db('conversation_files').where({ tenant }).pluck('storage_path');

    // Refuses the comment delete itself, after the file rows are already gone.
    try {
      await db.raw(`CREATE FUNCTION reject_s9_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'reject_s9'; END $$`);
      await db.raw('CREATE TRIGGER reject_s9_delete BEFORE DELETE ON comments FOR EACH ROW EXECUTE FUNCTION reject_s9_delete()');
      await expect(deleteComment(message.commentId)).rejects.toThrow('reject_s9');
    } finally {
      await db.raw('DROP TRIGGER IF EXISTS reject_s9_delete ON comments');
      await db.raw('DROP FUNCTION IF EXISTS reject_s9_delete()');
    }
    expect(await fileState(tenant)).toEqual(before);
    expect(paths.every((path) => objects.has(path))).toBe(true);
  });

  it('T010: serves a published file to the conversation audience only, and refuses like a missing file', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    const colleague = await createUser(tenant);
    const nobody = await createUser(tenant, []);
    const stranger = await world();
    await storeRow(stranger.owner);
    signIn(tech);
    const secret = (await createViaAction(owner.ownerId)).conversationId;
    const shared = (await createViaAction(owner.ownerId, actionInput({ audience: 'shared_it' }))).conversationId;

    const attach = async (conversationId: string, text: string) => {
      const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId, text)] };
      published(await postTicketConversationMessage(owner.ownerId, conversationId, request));
      return { upload: request.fileIds[0], copy: (await copiesOf(tenant, request.operationId))[0].file_id as string };
    };
    const privateFile = await attach(secret, 'private bytes');
    const sharedFile = await attach(shared, 'shared bytes');
    const pendingUpload = await stageFile(tech, shared, 'pending bytes');
    const prepared = await prepareConversationFilePublication(appDb, tech,
      { ownerType: 'conversation', ownerId: shared, conversationId: shared }, randomUUID(), [pendingUpload], memory);

    let actor: ConversationActor | null = tech;
    const GET = createConversationFileDownloadHandler({
      guard: () => null, resolveActor: async () => actor, getDb: async () => appDb, storage: () => memory,
    });
    const get = async (as: ConversationActor | null, fileId: string) => {
      actor = as;
      const response = await GET(new Request('http://localhost/file'), { params: { fileId } });
      return { status: response.status, body: await response.text() };
    };
    const missing = await get(tech, randomUUID());
    expect(missing.status).toBe(404);

    expect(await get(tech, privateFile.copy)).toEqual({ status: 200, body: 'private bytes' });
    expect(await get(colleague, privateFile.copy)).toEqual({ status: 200, body: 'private bytes' });
    expect(await get(seat, sharedFile.copy)).toEqual({ status: 200, body: 'shared bytes' });
    for (const [as, fileId] of [
      [seat, privateFile.copy], [nobody, privateFile.copy], [nobody, sharedFile.copy],
      [stranger.tech, sharedFile.copy], [null, sharedFile.copy],
      // Not yet part of a message: the staged originals and the prepared copy.
      [colleague, pendingUpload], [seat, pendingUpload], [colleague, sharedFile.upload],
      [colleague, prepared.manifest[0].fileId], [tech, prepared.manifest[0].fileId],
    ] as const) {
      expect(await get(as, fileId)).toEqual(missing);
    }
    expect(await documentRows(tenant)).toEqual(documentTables.map(() => []));
  });
});

describe('T014: attention and saved drafts', () => {
  it('records nothing for a saved or discarded draft, and one event when the draft is published', async () => {
    const w = await attentionWorld();
    await setConversationStatus(db, w.tech, w.owner, w.conversationId, 'done');
    const before = await attentionState(w.tenant);
    const saved = await saveConversationDraft(db, w.peer, w.owner, w.conversationId, draftInput(0));
    const discarded = await discardConversationDraft(db, w.peer, w.owner, w.conversationId, saved);
    const revision = await saveConversationDraft(db, w.peer, w.owner, w.conversationId, draftInput(discarded));
    expect(await attentionState(w.tenant)).toEqual(before);

    const request = { operationId: randomUUID(), revision };
    const { commentId } = await publishConversationDraft(db, w.peer, w.owner, w.conversationId, request);
    await publishConversationDraft(db, w.peer, w.owner, w.conversationId, request);
    expect(await events(w.tenant, w.conversationId)).toMatchObject([{ position: 1, comment_id: commentId, origin: 'internal_post' }]);
    expect(await viewerState(w, w.peer)).toMatchObject({ unreadCount: 0, follow: 'on', status: 'done' });
    expect(await viewerState(w, w.tech)).toMatchObject({ unreadCount: 1, status: 'done' });
  });
});

describe('S13: named conversation notification delivery (T014 and T015)', () => {
  const origin = 'https://notifications.example.test';
  type EmailParams = Parameters<TenantEmailService['sendEmail']>[0];
  const immediate = new Map<string, Promise<void>>();
  const registerImmediateDelivery = () => registerConversationNotificationDispatcher((connection, key) => {
    const attempt = dispatchConversationNotification(connection, key);
    immediate.set(key.commentId, attempt);
    return attempt;
  });
  const awaitImmediateDelivery = async (commentId: string) => {
    await vi.waitFor(() => expect(immediate.has(commentId)).toBe(true), { timeout: 5000 });
    await immediate.get(commentId);
  };

  let transport: ReturnType<typeof vi.fn<(params: EmailParams) => Promise<EmailSendResult>>>;

  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    await require('../../../seeds/dev/87_internal_notification_templates.cjs').seed(db);
    const { upsertEmailCategoriesAndSubtypes } = require('../../../migrations/utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
    await upsertEmailCategoriesAndSubtypes(db);
  });

  beforeEach(async () => {
    immediate.clear();
    vi.stubEnv('NEXTAUTH_URL', origin);
    vi.stubEnv('EMAIL_ENABLE', 'true');
    const real = await vi.importActual<typeof import('../../lib/notifications/sendEventEmail')>('../../lib/notifications/sendEventEmail');
    effects.sendEventEmail.mockImplementation(real.sendEventEmail);
    transport = vi.fn<(params: EmailParams) => Promise<EmailSendResult>>(async () => ({ success: true, rfcMessageId: '<named-message@example.test>' }));
    vi.spyOn(TenantEmailService.prototype, 'sendEmail').mockImplementation(transport);
  });

  afterEach(() => {
    registerConversationNotificationDispatcher(undefined);
    effects.sendEventEmail.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const inbox = (tenant: string) => db('internal_notifications').where({ tenant });
  const delivery = (tenant: string, commentId: string) => db('conversation_notification_deliveries').where({ tenant, comment_id: commentId });
  const due = (tenant: string, commentId: string) => db('conversation_message_events').where({ tenant, comment_id: commentId });
  const assign = (w: AttentionWorld, userId: string) => db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId })
    .update({ assigned_to: userId });

  async function follow(w: AttentionWorld, actor: ConversationActor, following = true, conversationId = w.conversationId) {
    await setConversationFollowing(db, actor, w.owner, conversationId, following);
  }

  it('deduplicates recipients across reasons and renders absolute token-free email and in-app links', async () => {
    const w = await attentionWorld();
    const follower = await createUser(w.tenant);
    const assignee = await createUser(w.tenant);
    const mentioned = await createUser(w.tenant);
    const additional = await createUser(w.tenant);
    const optedOut = await createUser(w.tenant);
    await assign(w, assignee.userId);
    const board = await createBoard(w.tenant);
    await db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId }).update({ board_id: board });
    await db('users').where({ tenant: w.tenant, user_id: assignee.userId }).update({ first_name: 'Ada', last_name: 'Assignee' });
    await insert('ticket_resources', { tenant: w.tenant, ticket_id: w.owner.ownerId, assigned_to: assignee.userId, additional_user_id: additional.userId });
    await follow(w, follower);
    await follow(w, w.peer);
    await follow(w, mentioned, false);
    await follow(w, optedOut);
    const emailSubtype = await db('notification_subtypes').where({ name: 'Ticket Comment Added' }).first('id');
    const inboxSubtype = await db('internal_notification_subtypes').where({ name: 'ticket-comment-added' }).first('internal_notification_subtype_id');
    await insert('user_notification_preferences', { tenant: w.tenant, user_id: optedOut.userId, subtype_id: emailSubtype.id, is_enabled: false });
    await insert('user_internal_notification_preferences', { tenant: w.tenant, user_id: optedOut.userId, subtype_id: inboxSubtype.internal_notification_subtype_id, is_enabled: false });

    const ticketMetadata = () => db('tickets').where({ ticket_id: w.owner.ownerId, tenant: w.tenant }).first('email_metadata');
    const before = await ticketMetadata();
    registerImmediateDelivery();
    const request = messageInput(mention(w.peer.userId, mentioned.userId, w.tech.userId));
    let releaseMail!: () => void;
    const mailDelay = new Promise<void>(resolve => { releaseMail = resolve; });
    transport.mockImplementationOnce(async () => {
      await mailDelay;
      return { success: true };
    });
    const publication = await post(w, w.tech, w.conversationId, db, request);
    releaseMail();
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledOnce();
    const key = { tenant: w.tenant, commentId: publication.commentId };
    await Promise.all([post(w, w.tech, w.conversationId, db, request),
      dispatchConversationNotification(appDb, key), reconcileConversationNotifications(appDb, w.tenant)]);
    await awaitImmediateDelivery(publication.commentId);
    const expected = [w.peer, follower, assignee, mentioned, additional].map(actor => actor.userId).sort();
    const notifications = await inbox(w.tenant).orderBy('user_id');
    expect(notifications.map(row => row.user_id)).toEqual(expected);
    expect(transport.mock.calls.map(([mail]) => mail.userId).sort()).toEqual(expected);
    const link = `/msp/tickets/${w.owner.ownerId}?conversation=${w.conversationId}#comment-${publication.commentId}`;
    for (const row of notifications) expect(row.link).toBe(link);
    for (const [mail] of transport.mock.calls) {
      expect(mail.replyContext).toBeUndefined();
      expect(mail.entityType).toBe('conversation_message');
      expect(mail.entityId).toBe(publication.commentId);
      expect(mail.revalidateCommentOnRetry).toBe(true);
      const actual = await mail.templateProcessor!.process({ tenantId: w.tenant });
      expect(actual.html).toContain(`href="${Handlebars.escapeExpression(origin + link)}"`);
      expect(actual.html).not.toMatch(/data-alga-reply|please reply above this line|tc1:/i);
      // The native comment template lists ticket details; none of them may be left blank.
      if (mail.userId === follower.userId) {
        for (const text of [`Board ${board.slice(0, 8)}`, 'Not categorized', 'Ada Assignee', 'Unspecified']) expect(actual.html).toContain(text);
      }
    }
    expect(await db('email_reply_tokens').where({ tenant: w.tenant })).toHaveLength(0);
    expect(await ticketMetadata()).toEqual(before);
    expect(await due(w.tenant, publication.commentId).first()).toMatchObject({ notification_due_at: null });
    expect(effects.enqueue).not.toHaveBeenCalled();
    expect(effects.publishStoredWorkflowEvent).toHaveBeenCalledOnce();
    expect(effects.publishStoredWorkflowEvent.mock.calls[0][0].eventType).toBe('TICKET_CONVERSATION_MESSAGE_ADDED');
  });

  it('recovers through the recurring job with current assignments, follow choices and access', async () => {
    const w = await attentionWorld();
    const revoked = await createUser(w.tenant);
    const scopeRevoked = await createUser(w.tenant);
    const oldAssignee = await createUser(w.tenant);
    const newAssignee = await createUser(w.tenant);
    const newFollower = await createUser(w.tenant);
    const unfollowedAssignee = await createUser(w.tenant);
    const board = await createBoard(w.tenant);
    await db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId }).update({ board_id: board });
    await follow(w, w.peer);
    await follow(w, revoked);
    await follow(w, scopeRevoked);
    await follow(w, unfollowedAssignee, false);
    await assign(w, oldAssignee.userId);
    const first = await post(w, w.tech, w.conversationId, db, messageInput(mention(revoked.userId, scopeRevoked.userId)));
    expect(transport).not.toHaveBeenCalled();
    await assign(w, newAssignee.userId);
    await insert('ticket_resources', { tenant: w.tenant, ticket_id: w.owner.ownerId, assigned_to: newAssignee.userId, additional_user_id: unfollowedAssignee.userId });
    await follow(w, newFollower);
    await follow(w, w.peer, false);
    await db('users').where({ tenant: w.tenant, user_id: revoked.userId }).update({ is_inactive: true });
    await db('user_roles').where({ tenant: w.tenant, user_id: scopeRevoked.userId }).delete();
    setFlag(false);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    const marker = await due(w.tenant, first.commentId).first('notification_due_at');
    await dispatchConversationNotification(appDb, { tenant: w.tenant, commentId: first.commentId });
    await reconcileConversationNotifications(appDb);
    expect(await due(w.tenant, first.commentId).first('notification_due_at')).toEqual(marker);
    expect(await inbox(w.tenant)).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
    delete process.env.FORCE_CAPABILITIES;

    const factory = await import('../../lib/jobs/JobRunnerFactory');
    vi.spyOn(factory, 'getJobRunner').mockResolvedValue({} as Awaited<ReturnType<typeof factory.getJobRunner>>);
    const { reconcileScheduledCommentPublications } = await import('../../lib/jobs/handlers/publishScheduledCommentHandler');
    await Promise.all([reconcileScheduledCommentPublications(false, w.tenant), reconcileConversationNotifications(appDb, w.tenant)]);
    const expected = [newAssignee.userId, newFollower.userId].sort();
    expect((await inbox(w.tenant).orderBy('user_id')).map(row => row.user_id)).toEqual(expected);
    expect(transport.mock.calls.map(([mail]) => mail.userId).sort()).toEqual(expected);
    expect(await due(w.tenant, first.commentId).first()).toMatchObject({ notification_due_at: null });
  });

  it('admits shared IT seat readers and excludes other clients, inactive seats, portal users and other tenants', async () => {
    const w = await attentionWorld();
    const board = await createBoard(w.tenant);
    await db('tickets').where({ tenant: w.tenant, ticket_id: w.owner.ownerId }).update({ board_id: board });
    const ineligible = await makeSeat(w.tenant, w.clientId, board);
    const otherClient = await makeSeat(w.tenant, await createClient(w.tenant), board);
    const portal = await createUser(w.tenant, ['read'], 'client');
    const outsider = await createUser(await createTenant());
    const shared = await createConversation(db, w.tech, w.owner, input({ audience: 'shared_it' }));
    await follow(w, ineligible, true, shared.conversationId);
    const { arrangement_id } = await db('co_managed_seat_assignments').where({ tenant: w.tenant, user_id: ineligible.userId }).first();
    await db('co_managed_seat_arrangements').where({ tenant: w.tenant, arrangement_id }).update({ state: 'ended', ended_at: new Date() });
    const seat = await makeSeat(w.tenant, w.clientId, board);
    await follow(w, seat, true, shared.conversationId);
    // Simulate stale participation data from before access was narrowed.
    for (const actor of [otherClient, portal, outsider]) {
      await insert('conversation_participants', {
        tenant: w.tenant, conversation_id: shared.conversationId, owner_type: 'ticket', owner_id: w.owner.ownerId,
        user_id: actor.userId, follow_state: 'on', created_at: new Date(), updated_at: new Date(),
      });
    }
    await assign(w, seat.userId);
    registerImmediateDelivery();
    const privatePost = await post(w, w.tech);
    await awaitImmediateDelivery(privatePost.commentId);
    expect(transport).not.toHaveBeenCalled();
    const publication = await post(w, w.tech, shared.conversationId);
    await awaitImmediateDelivery(publication.commentId);
    expect((await inbox(w.tenant)).map(row => row.user_id)).toEqual([seat.userId]);
    expect(transport.mock.calls.map(([mail]) => mail.userId)).toEqual([seat.userId]);
    expect(await delivery(w.tenant, publication.commentId)).toHaveLength(2);
    expect(await inbox(outsider.tenant)).toHaveLength(0);
  });

  it('retries confirmed failures independently, suppresses revoked retries and leaves unknown outcomes terminal', async () => {
    const w = await attentionWorld();
    const revoked = await createUser(w.tenant);
    const unknown = await createUser(w.tenant);
    const sent = await createUser(w.tenant);
    for (const recipient of [w.peer, revoked, unknown, sent]) await follow(w, recipient);
    const mails = () => transport.mock.calls.map(([mail]) => mail).filter(mail => mail.tenantId === w.tenant);
    const attempted = new Set<string>();
    transport.mockImplementation(async (mail) => {
      const id = mail.userId!;
      if (attempted.has(id) || id === sent.userId) return { success: true };
      attempted.add(id);
      return id === unknown.userId
        ? { success: false, error: 'Provider connection lost' }
        : { success: false, error: 'rate limited', metadata: { definitelyNotSent: true, retryable: true, status: 429 } };
    });
    registerImmediateDelivery();
    const { commentId } = await post(w, w.tech);
    await awaitImmediateDelivery(commentId);
    expect(await inbox(w.tenant)).toHaveLength(4);
    expect(mails().map(mail => mail.userId).sort()).toEqual([w.peer, revoked, unknown, sent].map(actor => actor.userId).sort());
    expect(await delivery(w.tenant, commentId).where({ user_id: unknown.userId, delivery_kind: 'email' }).first())
      .toMatchObject({ state: 'sending', requires_reconciliation: true, attempts: 1 });
    expect(await delivery(w.tenant, commentId).where({ user_id: w.peer.userId, delivery_kind: 'email' }).first())
      .toMatchObject({ state: 'failed', attempts: 1 });

    await db('users').where({ tenant: w.tenant, user_id: revoked.userId }).update({ is_inactive: true });
    await due(w.tenant, commentId).update({ notification_due_at: new Date(0) });
    await reconcileConversationNotifications(appDb, w.tenant);
    await reconcileConversationNotifications(appDb, w.tenant);
    expect(await inbox(w.tenant)).toHaveLength(4);
    expect(mails()).toHaveLength(5);
    expect(mails().at(-1)?.userId).toBe(w.peer.userId);
    expect(await delivery(w.tenant, commentId).where({ user_id: w.peer.userId, delivery_kind: 'email' }).first())
      .toMatchObject({ state: 'sent', attempts: 2 });
    expect(await due(w.tenant, commentId).first()).toMatchObject({ notification_due_at: null });
    expect(effects.enqueue).not.toHaveBeenCalled();
  });

  it('retires a permanent provider rejection even when the message is swept again', async () => {
    const w = await attentionWorld();
    await follow(w, w.peer);
    transport.mockResolvedValue({
      success: false,
      error: 'Email service is disabled or not configured',
      metadata: { definitelyNotSent: true, retryable: false, errorCode: 'PROVIDER_DISABLED' },
    });

    const { commentId } = await post(w, w.tech);
    await reconcileConversationNotifications(appDb, w.tenant);
    expect(await due(w.tenant, commentId).first()).toMatchObject({ notification_due_at: null });
    expect(await delivery(w.tenant, commentId).where({ delivery_kind: 'email' }).first()).toMatchObject({
      state: 'sent', error_code: 'PROVIDER_DISABLED', requires_reconciliation: false, attempts: 1,
    });

    // A sibling failure can keep the same event in recovery. The ledger must suppress the rejection.
    await due(w.tenant, commentId).update({ notification_due_at: new Date(0) });
    await reconcileConversationNotifications(appDb, w.tenant);
    expect(transport).toHaveBeenCalledOnce();
    expect(await inbox(w.tenant)).toHaveLength(1);
    expect(await due(w.tenant, commentId).first()).toMatchObject({ notification_due_at: null });
  });

  it('flags abandoned email claims on due and closed events when recovery is enabled', async () => {
    const w = await attentionWorld();
    await follow(w, w.peer);
    const pending = await post(w, w.tech);
    const closed = await post(w, w.tech);
    const fresh = await post(w, w.tech);
    const staleAt = new Date(Date.now() - 60 * 60_000);
    for (const message of [pending, closed, fresh]) {
      await insert('conversation_notification_deliveries', {
        tenant: w.tenant, comment_id: message.commentId, user_id: w.peer.userId,
        delivery_kind: 'email', state: 'sending', updated_at: message === fresh ? new Date() : staleAt,
      });
    }
    await due(w.tenant, closed.commentId).update({ notification_due_at: null });
    await due(w.tenant, fresh.commentId).update({ notification_due_at: null });

    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
    await reconcileConversationNotifications(appDb, w.tenant);
    expect(await delivery(w.tenant, pending.commentId).first()).toMatchObject({ requires_reconciliation: false });
    expect(await delivery(w.tenant, closed.commentId).first()).toMatchObject({ requires_reconciliation: false });
    expect(await inbox(w.tenant)).toHaveLength(0);

    vi.stubEnv('FORCE_CAPABILITIES', '');
    await reconcileConversationNotifications(appDb, w.tenant);
    for (const message of [pending, closed]) {
      expect(await delivery(w.tenant, message.commentId).where({ delivery_kind: 'email' }).first()).toMatchObject({
        state: 'sending', requires_reconciliation: true, error_code: 'unknown_outcome', attempts: 1,
      });
    }
    expect(await delivery(w.tenant, fresh.commentId).first()).toMatchObject({ requires_reconciliation: false });
    expect(await due(w.tenant, pending.commentId).first()).toMatchObject({ notification_due_at: null });
    expect(await inbox(w.tenant)).toHaveLength(1);

    // The global job must find stale claims even after the due-event scan has nothing to do.
    await delivery(w.tenant, fresh.commentId).update({ updated_at: staleAt });
    await reconcileConversationNotifications(appDb);
    expect(await delivery(w.tenant, fresh.commentId).first()).toMatchObject({
      state: 'sending', requires_reconciliation: true, error_code: 'unknown_outcome', attempts: 1,
    });
    expect(transport.mock.calls.filter(([mail]) => mail.tenantId === w.tenant)).toHaveLength(0);
  });

  it('delivers only committed roots, replies, published drafts and accepted outside replies', async () => {
    const w = await attentionWorld();
    await follow(w, w.peer);
    registerImmediateDelivery();
    await expect(withTransaction(db, async (trx) => {
      await post(w, w.tech, w.conversationId, trx);
      expect(transport).not.toHaveBeenCalled();
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    await withTransaction(db, async trx => {
      await expect(trx.transaction(async savepoint => {
        await post(w, w.tech, w.conversationId, savepoint);
        throw new Error('nested rollback');
      })).rejects.toThrow('nested rollback');
    });
    const revision = await saveConversationDraft(db, w.tech, w.owner, w.conversationId, draftInput(0));
    for (const kind of ['automated_mail', 'ai', 'system'] as const) await record(w, await storeMessage(w), kind);
    const deleted = await storeMessage(w, { deleted_at: new Date() });
    await record(w, deleted, 'external_reply');
    await reconcileConversationNotifications(appDb, w.tenant);
    expect(transport).not.toHaveBeenCalled();
    expect(await events(w.tenant, w.conversationId)).toEqual([]);

    const root = await db.transaction(async (trx) => {
      const result = await post(w, w.tech, w.conversationId, trx);
      expect(transport).not.toHaveBeenCalled();
      return result;
    });
    await awaitImmediateDelivery(root.commentId);
    expect(transport).toHaveBeenCalledTimes(1);
    const reply = await post(w, w.tech, w.conversationId, db, messageInput('Named reply'), root.commentId);
    const request = { operationId: randomUUID(), revision };
    const publishedDraft = await publishConversationDraft(db, w.tech, w.owner, w.conversationId, request);
    await publishConversationDraft(db, w.tech, w.owner, w.conversationId, request);
    await Promise.all([awaitImmediateDelivery(reply.commentId), awaitImmediateDelivery(publishedDraft.commentId)]);
    const outside = await storeMessage(w);
    await record(w, outside, 'external_reply');
    await awaitImmediateDelivery(outside);
    const outsideRecipients = transport.mock.calls.filter(([mail]) => mail.entityId === outside).map(([mail]) => mail.userId);
    expect(outsideRecipients.sort()).toEqual([w.tech.userId, w.peer.userId].sort());
    expect(transport).toHaveBeenCalledTimes(5);
    expect(await inbox(w.tenant)).toHaveLength(5);
  });
});

describe('S18 attention and close warning projections', () => {
  it('projects only active personal draft presence for readable named destinations', async () => {
    const w = await attentionWorld();
    const peerDraft = await storeRow(w.owner);
    const discarded = await storeRow(w.owner);
    const published = await storeRow(w.owner);
    await saveConversationDraft(db, w.peer, w.owner, peerDraft, draftInput(0, 'Other author private text'));
    await saveConversationDraft(db, w.tech, w.owner, null, draftInput(0, 'Main stream private text'));
    await saveConversationDraft(db, w.tech, w.owner, w.conversationId, draftInput(0, 'Active private text'));
    const discardedDraft = await saveConversationDraft(db, w.tech, w.owner, discarded, draftInput(0));
    await discardConversationDraft(db, w.tech, w.owner, discarded, discardedDraft);
    const publishedDraft = await saveConversationDraft(db, w.tech, w.owner, published, draftInput(0));
    await publishConversationDraft(db, w.tech, w.owner, published, { revision: publishedDraft, operationId: randomUUID() });

    signIn(w.tech);
    const statements: string[] = [];
    const capture = ({ sql }: { sql: string }) => statements.push(sql);
    appDb.on('query', capture);
    const projection = await getTicketConversationAttention(w.owner.ownerId)
      .finally(() => appDb.removeListener('query', capture));
    expect(projection.map(({ conversationId, hasDraft }) => [conversationId, hasDraft])).toEqual(
      expect.arrayContaining([[w.conversationId, true], [peerDraft, false], [discarded, false], [published, false]]),
    );
    expect(projection).toHaveLength(4);
    expect(JSON.stringify(projection)).not.toContain('Active private text');
    const draftReads = statements.filter((sql) => sql.includes('"conversation_drafts"'));
    expect(draftReads).toHaveLength(1);
    expect(draftReads[0]).toMatch(/^select "conversation_id"/);
  });

  it('counts open email on this ticket using the authenticated audience, including with rollout off', async () => {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    await storeRow(owner, { kind: 'email' });
    const shared = await storeRow(owner, { kind: 'email', audience: 'shared_it' });
    await storeRow(owner, { kind: 'email', status: 'done' });
    await storeRow(owner, { kind: 'internal', audience: 'shared_it' });
    const otherTicket = await createTicket(tenant, clientId, boardId);
    await storeRow(otherTicket, { kind: 'email', audience: 'shared_it' });

    signIn(tech);
    const response = await getOpenEmailConversationCount(
      new Request(`http://localhost/api/tickets/${owner.ownerId}/open-email-conversations`),
      { params: Promise.resolve({ id: owner.ownerId }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ count: 2 });
    flagOn = false;
    invalidateCapability('ticket-conversations');
    signIn(seat);
    expect(await countOpenTicketEmailConversations(owner.ownerId)).toBe(1);
    await db('conversations').where({ tenant, conversation_id: shared }).update({ status: 'done' });
    expect(await countOpenTicketEmailConversations(owner.ownerId)).toBe(0);
    const stranger = await world();
    signIn(stranger.tech);
    expect(await countOpenTicketEmailConversations(owner.ownerId)).toBe(0);
  });

  it.each(['admitted', 'flag off', 'kill switch'])('skips the count for an unserved tenant (%s)', async (mode) => {
    const w = await world();
    if (mode === 'flag off') flagOn = false;
    if (mode === 'kill switch') {
      await storeRow(w.owner, { kind: 'email' });
      process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    }
    invalidateCapability('ticket-conversations');
    signIn(w.tech);
    const statements: string[] = [];
    const capture = ({ sql }: { sql: string }) => statements.push(sql);
    appDb.on('query', capture);
    db.on('query', capture);
    try {
      expect(await countOpenTicketEmailConversations(w.owner.ownerId)).toBe(0);
      expect(await getTicketConversationAttention(w.owner.ownerId)).toEqual([]);
      expect(statements.some((sql) => /count.*from "conversations"/i.test(sql))).toBe(false);
      expect(statements.some((sql) => /conversation_drafts|conversation_message_events/.test(sql))).toBe(false);
      if (mode === 'kill switch') expect(statements.some((sql) => /from "conversations"/.test(sql))).toBe(false);
    } finally {
      appDb.removeListener('query', capture);
      db.removeListener('query', capture);
    }
  });
});

describe('S16: what the named composer reads', () => {
  const rename = (actor: ConversationActor, first: string, last = 'Person') =>
    db('users').where({ tenant: actor.tenant, user_id: actor.userId }).update({ first_name: first, last_name: last });

  async function composerWorld() {
    const { tenant, clientId, tech } = await world();
    const boardId = await createBoard(tenant);
    const owner = await createTicket(tenant, clientId, boardId);
    const seat = await makeSeat(tenant, clientId, boardId);
    const otherSeat = await makeSeat(tenant, await createClient(tenant), boardId);
    const colleague = await createUser(tenant);
    signIn(tech);
    const secret = (await createViaAction(owner.ownerId, actionInput({ name: 'Private' }))).conversationId;
    const shared = (await createViaAction(owner.ownerId, actionInput({ audience: 'shared_it' }))).conversationId;
    await rename(tech, 'Terry');
    await rename(seat, 'Sam');
    await rename(otherSeat, 'Oscar');
    await rename(colleague, 'Casey');
    return { tenant, owner, ticketId: owner.ownerId, tech, seat, otherSeat, colleague, secret, shared };
  }
  const found = async (ticketId: string, conversationId: string, query = '') =>
    (await searchTicketConversationMentions(ticketId, conversationId, query)).map((user) => user.user_id).sort();

  it('offers only readers as mentions, before the limit, to staff', async () => {
    const { tenant, ticketId, tech, seat, colleague, secret, shared } = await composerWorld();
    // More non-readers than the limit, all sorting ahead of the readers.
    for (let index = 0; index < 12; index += 1) await rename(await createUser(tenant, []), `Aaron${index}`);
    signIn(tech);
    expect(await found(ticketId, secret)).toEqual([tech.userId, colleague.userId].sort());
    expect(await found(ticketId, shared)).toEqual([tech.userId, colleague.userId, seat.userId].sort());
    expect(await found(ticketId, secret, 'casey')).toEqual([colleague.userId]);
    expect(await found(ticketId, secret, 'sam')).toEqual([]);
    expect(await found(ticketId, randomUUID())).toEqual([]);
  });

  it('gives a seat technician only readers from their people projection', async () => {
    registerCoManagedSeatPeopleProjector();
    const { tenant, ticketId, tech, seat, otherSeat, colleague, secret, shared } = await composerWorld();
    // The projection releases the MSP staff working the client's tickets, not every colleague.
    await db('tickets').where({ tenant, ticket_id: ticketId }).update({ assigned_to: tech.userId });
    signIn(seat);
    const people = await searchTicketConversationMentions(ticketId, shared, '');
    const ids = people.map((user) => user.user_id);
    expect(ids.sort()).toEqual([tech.userId, seat.userId].sort());
    expect(ids).not.toContain(colleague.userId);
    expect(ids).not.toContain(otherSeat.userId);
    // MSP staff are released by name only.
    expect(people.find((user) => user.user_id === tech.userId)).toMatchObject({ email: '', username: '' });
    expect(await found(ticketId, secret)).toEqual([]);
  });

  it('refuses files, reactions and file names outside the audience', async () => {
    const { tenant, ticketId, tech, seat, otherSeat, secret, shared } = await composerWorld();
    signIn(tech);
    const attach = async (conversationId: string) => {
      const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId, 'bytes')] };
      const { commentId } = published(await postTicketConversationMessage(ticketId, conversationId, request));
      await toggleCommentReaction(commentId, '👍');
      return { commentId, upload: request.fileIds[0],
        copy: (await copiesOf(tenant, request.operationId))[0].file_id as string };
    };
    const hidden = await attach(secret);
    const visible = await attach(shared);

    expect(await getTicketConversation(ticketId, secret)).toMatchObject({
      composer: 'internal',
      messages: [{
        authorName: 'Terry Person', isOwn: true, files: [{ fileId: hidden.copy, fileName: 'bytes.txt', size: 5 }],
        reactions: [{ emoji: '👍', count: 1, currentUserReacted: true }],
      }],
    });
    expect(await describeTicketConversationFiles(ticketId, secret, [hidden.upload, randomUUID(), visible.upload]))
      .toEqual([{ fileId: hidden.upload, fileName: 'bytes.txt', size: 5 }]);

    signIn(seat);
    expect(await getTicketConversation(ticketId, secret)).toBeNull();
    await expect(describeTicketConversationFiles(ticketId, secret, [hidden.upload])).rejects.toThrow();
    expect(await getCommentsReactionsBatch([hidden.commentId])).toEqual({ reactions: {}, userNames: {} });
    expect(await getTicketConversation(ticketId, shared)).toMatchObject({
      messages: [{ isOwn: false, files: [{ fileId: visible.copy }] }],
    });
    // Another author's staged upload is not described.
    expect(await describeTicketConversationFiles(ticketId, shared, [visible.upload])).toEqual([]);

    signIn(otherSeat);
    expect(await getTicketConversation(ticketId, shared)).toBeNull();
  });

  it('lists each named message’s own files in All activity, within the reader’s audience', async () => {
    const { tenant, owner, ticketId, tech, seat, secret, shared } = await composerWorld();
    signIn(tech);
    // What the composer posts when a message has attachments and no text.
    const noText = JSON.stringify([{ type: 'paragraph', content: [] }]);
    const attach = async (conversationId: string, name: string, content = noText) => {
      const request = { ...messageInput(content), fileIds: [await stageFile(tech, conversationId, name)] };
      const { commentId } = published(await postTicketConversationMessage(ticketId, conversationId, request));
      return { commentId, operationId: request.operationId,
        fileId: (await copiesOf(tenant, request.operationId))[0].file_id as string };
    };
    const hidden = await attach(secret, 'private-notes');
    const visible = await attach(shared, 'shared-notes');
    const file = (fileId: string, name: string) => ({ fileId, fileName: `${name}.txt`, size: name.length });
    const activityFiles = async () => Object.fromEntries(
      (await getTicketConversationActivity(ticketId))!.map((entry) => [entry.commentId, entry.files]));
    const expected = {
      [hidden.commentId]: [file(hidden.fileId, 'private-notes')],
      [visible.commentId]: [file(visible.fileId, 'shared-notes')],
    };

    expect(await activityFiles()).toEqual(expected);
    for (const [conversationId, { commentId }] of [[secret, hidden], [shared, visible]] as const) {
      expect((await getTicketConversation(ticketId, conversationId))!.messages)
        .toEqual([expect.objectContaining({ comment_id: commentId, note: noText, files: expected[commentId] })]);
    }

    // A manifest naming another conversation's file does not move that file onto this message.
    await db('conversation_file_publications').where({ tenant, operation_id: visible.operationId })
      .update({ manifest: JSON.stringify([{ fileId: hidden.fileId }, { fileId: visible.fileId }]) });
    expect(await activityFiles()).toEqual(expected);

    signIn(seat);
    expect(await activityFiles()).toEqual({ [visible.commentId]: expected[visible.commentId] });
    expect(JSON.stringify(await getTicketConversationActivity(ticketId))).not.toContain('private-notes');

    // A file that arrived through a share is listed on the destination message.
    signIn(tech);
    const source = await attach(secret, 'handover', 'Handover note');
    const revision = await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: source.commentId, destinationConversationId: shared,
      expectedRevision: 0, selectedFileIds: [source.fileId],
    }, memory);
    const [copyId] = (await getConversationDraft(appDb, tech, owner, shared)).payload!.selectedFileIds;
    const copy = await publishConversationDraft(appDb, tech, owner, shared, { revision, operationId: randomUUID() }, memory);
    signIn(seat);
    expect(await activityFiles()).toEqual({
      [visible.commentId]: expected[visible.commentId],
      [copy.commentId]: [file(copyId, 'handover')],
    });
  });

  describe('files on main-conversation messages in All activity', () => {
    async function grant(actor: ConversationActor, resource: string, action = 'read') {
      const { tenant, userId } = actor;
      let permission = await db('permissions').where({ tenant, resource, action, msp: true }).first('permission_id');
      if (!permission) {
        permission = { permission_id: randomUUID() };
        await insert('permissions', { tenant, permission_id: permission.permission_id, resource, action, msp: true, client: false });
      }
      const { role_id } = await db('user_roles').where({ tenant, user_id: userId }).first();
      await insert('role_permissions', { tenant, role_id, permission_id: permission.permission_id });
    }

    /** A ticket document with bytes, as the ticket composer's upload leaves it. */
    async function upload(owner: ConversationOwnerRef, uploader: ConversationActor, name: string, mimeType = 'application/pdf') {
      const { tenant } = owner;
      const fileId = randomUUID(), documentId = randomUUID(), path = `test/${tenant}/${fileId}`;
      const body = `bytes of ${name}`;
      await insert('external_files', {
        tenant, file_id: fileId, file_name: name, original_name: name, mime_type: mimeType,
        file_size: body.length, storage_path: path, uploaded_by_id: uploader.userId,
      });
      objects.set(path, Buffer.from(body));
      await insert('documents', {
        tenant, document_id: documentId, document_name: name, file_id: fileId, mime_type: mimeType,
        user_id: uploader.userId, created_by: uploader.userId,
      });
      await insert('document_associations', { tenant, document_id: documentId, entity_type: 'ticket', entity_id: owner.ownerId });
      return { fileId, documentId, name, body, size: body.length,
        url: `/api/documents/download/${fileId}`, viewUrl: `/api/documents/view/${fileId}` };
    }
    type Upload = Awaited<ReturnType<typeof upload>>;

    async function mainMessage(owner: ConversationOwnerRef, author: ConversationActor, note: string,
      options: { attached?: Upload[]; internal?: boolean; markdown?: string } = {}) {
      const { tenant } = owner;
      const commentId = await Comment.insert(db, tenant, {
        ticket_id: owner.ownerId, user_id: author.userId, author_type: 'internal',
        is_internal: options.internal ?? false, is_resolution: false, note,
      });
      await db('comments').where({ tenant, comment_id: commentId })
        .update({ note, markdown_content: options.markdown ?? null });
      for (const file of options.attached ?? []) {
        await insert('ticket_comment_attachments', {
          tenant, ticket_id: owner.ownerId, comment_id: commentId, created_by: author.userId,
          document_id: file.documentId, state: 'attached', expires_at: new Date(),
        });
      }
      return commentId;
    }

    const text = (value: string) => ({ type: 'text', text: value, styles: {} });
    const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
    const fileBlock = (file: Upload) => ({ type: 'file', props: { url: file.url, name: file.name } });
    const listed = (file: Upload) => ({ fileId: file.fileId, fileName: file.name, size: file.size, source: 'document' });
    const activity = async (ticketId: string) => (await getTicketConversationActivity(ticketId))!;
    const entry = async (ticketId: string, commentId: string) =>
      (await activity(ticketId)).find((row) => row.commentId === commentId)!;
    const fetchDocument = async (actor: ConversationActor, fileId: string) => {
      signIn(actor);
      const response = await downloadDocumentRoute(new NextRequest(`http://localhost/api/documents/download/${fileId}`),
        { params: Promise.resolve({ fileId }) });
      return { status: response.status, body: await response.text() };
    };

    it('lists an attachment-only message’s file once and serves its bytes', async () => {
      const { owner, ticketId, tech } = await composerWorld();
      await grant(tech, 'document');
      const file = await upload(owner, tech, 'quarterly-report.pdf');
      const note = JSON.stringify([fileBlock(file), paragraph()]);
      const commentId = await mainMessage(owner, tech, note, { attached: [file], markdown: `[${file.name}](${file.url})` });

      signIn(tech);
      const message = await entry(ticketId, commentId);
      expect(message.files).toEqual([listed(file)]);
      expect(JSON.parse(message.note!)).toEqual([paragraph()]);
      expect(message.markdownContent).toBeNull();
      expect(await fetchDocument(tech, file.fileId)).toEqual({ status: 200, body: file.body });
      // The stored message keeps its block.
      expect((await db('comments').where({ tenant: owner.tenant, comment_id: commentId }).first()).note).toBe(note);
    });

    it('lists older uploads named only by their URL, keeps readable images inline and follows ticket attachment access', async () => {
      const { owner, ticketId, tech } = await composerWorld();
      await grant(tech, 'ticket_attachment');
      const older = await upload(owner, tech, 'older-upload.log', 'text/plain');
      const picture = await upload(owner, tech, 'screenshot.png', 'image/png');
      const olderId = await mainMessage(owner, tech, `[log](${older.url})\n\n![](${picture.viewUrl})`);
      const image = { type: 'image', props: { url: picture.viewUrl, name: picture.name } };
      const imageId = await mainMessage(owner, tech, JSON.stringify([image]), { attached: [picture] });

      signIn(tech);
      expect(await entry(ticketId, olderId)).toMatchObject({
        note: `[log](${older.url})\n\n![](${picture.viewUrl})`, files: [listed(older)],
      });
      const inline = await entry(ticketId, imageId);
      expect(inline.files).toEqual([]);
      expect(JSON.parse(inline.note!)).toEqual([image]);
    });

    it('lists nothing for a removed attachment or a deleted message', async () => {
      const { tenant, owner, ticketId, tech } = await composerWorld();
      await grant(tech, 'document');
      const removed = await upload(owner, tech, 'withdrawn.pdf');
      const gone = await upload(owner, tech, 'deleted-with-message.pdf');
      const removedId = await mainMessage(owner, tech, JSON.stringify([paragraph(text('Kept'))]), { attached: [removed] });
      await db('ticket_comment_attachments').where({ tenant, document_id: removed.documentId }).update({ state: 'removed' });
      const deletedId = await mainMessage(owner, tech, JSON.stringify([fileBlock(gone)]), { attached: [gone] });
      await db('comments').where({ tenant, comment_id: deletedId }).update({ deleted_at: new Date() });

      signIn(tech);
      expect((await entry(ticketId, removedId)).files).toEqual([]);
      expect(await entry(ticketId, deletedId)).toBeUndefined();
      expect(JSON.stringify(await activity(ticketId))).not.toContain('deleted-with-message');
    });

    it('never names a file to a reader who cannot open it', async () => {
      const { tenant, owner, ticketId, tech, seat, otherSeat } = await composerWorld();
      const author = await createUser(tenant);
      await grant(author, 'document');
      const names = ['block', 'byid', 'image', 'link', 'markdown', 'html', 'internal'];
      const files = Object.fromEntries(await Promise.all(names.map(async (name) =>
        [name, await upload(owner, author, `sekrit-${name}.pdf`)] as const)));
      const rich = await mainMessage(owner, author, JSON.stringify([
        paragraph(text('Visible words')),
        fileBlock(files.block),
        // The URL form workspace transfers write, naming the document instead of its file.
        { type: 'file', props: { url: `/api/documents/${files.byid.documentId}/download`, name: files.byid.name } },
        { type: 'image', props: { url: files.image.viewUrl, name: files.image.name, caption: 'sekrit-caption' } },
        paragraph({ type: 'link', href: files.link.url, content: [text(files.link.name)] }),
      ]), { attached: [files.block, files.byid, files.image, files.link], markdown: `[${files.block.name}](${files.block.url})` });
      const markdown = await mainMessage(owner, author, `Also visible\n\n[${files.markdown.name}](${files.markdown.url})`);
      const html = await mainMessage(owner, author, `<a href="${files.html.url}">${files.html.name}</a>`);
      const internal = await mainMessage(owner, author, JSON.stringify([fileBlock(files.internal)]),
        { attached: [files.internal], internal: true });
      const expectNoFiles = async (actor: ConversationActor) => {
        signIn(actor);
        const serialized = JSON.stringify(await getTicketConversationActivity(ticketId));
        expect(serialized).not.toContain('sekrit');
        for (const file of Object.values(files)) {
          expect(serialized).not.toContain(file.fileId);
          expect(serialized).not.toContain(file.documentId);
          expect((await fetchDocument(actor, file.fileId)).status).not.toBe(200);
        }
      };

      // Reads the ticket, holds no document permission.
      await expectNoFiles(tech);
      signIn(tech);
      expect((await activity(ticketId)).map((row) => row.commentId)).toEqual(expect.arrayContaining([rich, markdown, html, internal]));
      expect((await entry(ticketId, rich)).note).toContain('Visible words');
      expect((await entry(ticketId, markdown)).note).toContain('Also visible');

      // A reader with access gets each file of the message once.
      signIn(author);
      const offered = (await entry(ticketId, rich)).files!;
      expect(offered.filter((file) => file.fileId === files.byid.fileId)).toEqual([listed(files.byid)]);
      expect((await entry(ticketId, rich)).note).not.toContain(files.byid.documentId);

      // A seat technician with document access still reads no internal-only message.
      await grant(seat, 'document');
      signIn(seat);
      const seen = JSON.stringify(await activity(ticketId));
      expect(seen).not.toContain(internal);
      expect(seen).not.toContain('sekrit-internal');
      expect(seen).not.toContain(files.internal.fileId);
      expect((await fetchDocument(seat, files.internal.fileId)).status).not.toBe(200);

      // A seat of another client and a user of another tenant read nothing at all.
      await grant(otherSeat, 'document');
      await expectNoFiles(otherSeat);
      const foreign = (await world()).tech;
      await grant(foreign, 'document');
      await expectNoFiles(foreign);
    });

    it('lists a protected file shared into the main conversation', async () => {
      const { tenant, owner, ticketId, tech, seat, secret } = await composerWorld();
      signIn(tech);
      const request = { ...messageInput('Private handover'), fileIds: [await stageFile(tech, secret, 'handover')] };
      const source = published(await postTicketConversationMessage(ticketId, secret, request));
      const sourceFileId = (await copiesOf(tenant, request.operationId))[0].file_id as string;
      const revision = await prepareConversationShare(appDb, tech, owner, {
        sourceCommentId: source.commentId, destinationConversationId: null,
        expectedRevision: 0, selectedFileIds: [sourceFileId],
      }, memory);
      const [copyId] = (await getConversationDraft(appDb, tech, owner, null)).payload!.selectedFileIds;
      // Posted with no text.
      const commentId = await mainMessage(owner, tech, '');
      await consumePreparedConversationDraft(appDb, tech, owner, { revision, commentId });
      const shared = { fileId: copyId, fileName: 'handover.txt', size: 'handover'.length };

      for (const reader of [tech, seat]) {
        signIn(reader);
        expect((await entry(ticketId, commentId)).files).toEqual([shared]);
        const response = await downloadConversationFile(new Request('http://localhost/file'),
          { params: Promise.resolve({ fileId: copyId }) });
        expect(await response.text()).toBe('handover');
      }
      const seen = JSON.stringify(await activity(ticketId));
      expect(seen).not.toContain(source.commentId);
      expect(seen).not.toContain(sourceFileId);

      // More messages than one share read takes.
      for (let index = 0; index < 101; index += 1) await mainMessage(owner, tech, `Filler ${index}`);
      signIn(tech);
      expect((await entry(ticketId, commentId)).files).toEqual([shared]);

      // The main conversation hides shared files with rollout off, so All activity does too.
      setFlag(false);
      expect((await entry(ticketId, commentId)).files).toEqual([]);
    });
  });

  it('returns the same 404 from the mounted download route for denied and missing files', async () => {
    const { tenant, ticketId, tech, seat, otherSeat, secret, shared } = await composerWorld();
    signIn(tech);
    const attach = async (conversationId: string) => {
      const request = { ...messageInput(), fileIds: [await stageFile(tech, conversationId, 'bytes')] };
      published(await postTicketConversationMessage(ticketId, conversationId, request));
      return (await copiesOf(tenant, request.operationId))[0].file_id as string;
    };
    const hidden = await attach(secret);
    const visible = await attach(shared);
    const get = async (actor: ConversationActor | null, fileId: string) => {
      if (actor) signIn(actor); else harness.session = null;
      const response = await downloadConversationFile(new Request('http://localhost/file'),
        { params: Promise.resolve({ fileId }) });
      return { status: response.status, body: await response.text() };
    };

    const missing = await get(tech, randomUUID());
    expect(missing.status).toBe(404);
    expect(await get(tech, hidden)).toEqual({ status: 200, body: 'bytes' });
    expect(await get(seat, visible)).toEqual({ status: 200, body: 'bytes' });
    for (const [actor, fileId] of [[seat, hidden], [otherSeat, visible], [null, visible]] as const) {
      expect(await get(actor, fileId)).toEqual(missing);
    }
    harness.apiKeyOverride = { user_id: tech.userId };
    expect(await get(tech, visible)).toEqual(missing);
    harness.apiKeyOverride = undefined;
    // A tenant with conversations is served with the flag off; the kill switch closes the route.
    setFlag(false);
    expect((await get(tech, visible)).status).toBe(200);
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    invalidateCapability('ticket-conversations');
    expect((await get(tech, visible)).status).toBe(404);
  });

  it('uploads for a draft only into a conversation of this ticket that the author may write', async () => {
    const { tenant, ticketId, tech, seat, secret } = await composerWorld();
    const form = () => {
      const data = new FormData();
      data.set('fileId', randomUUID());
      data.set('file', new File(['notes'], 'notes.txt', { type: 'text/plain' }));
      return data;
    };
    signIn(tech);
    const data = form();
    const stored = await uploadTicketConversationFile(ticketId, secret, data);
    expect(stored).toEqual({ ok: true, file: { fileId: data.get('fileId'), fileName: 'notes.txt', size: 5 } });
    expect(await uploadTicketConversationFile(ticketId, secret, data)).toEqual(stored);
    const elsewhere = await createTicket(tenant, await createClient(tenant));
    expect(await uploadTicketConversationFile(elsewhere.ownerId, secret, form()))
      .toEqual({ ok: false, code: 'CONVERSATION_NOT_FOUND' });
    signIn(seat);
    expect(await uploadTicketConversationFile(ticketId, secret, form()))
      .toEqual({ ok: false, code: 'CONVERSATION_NOT_FOUND' });
    expect(await documentRows(tenant)).toEqual(documentTables.map(() => []));
  });
});

describe('conversation file cleanup and saved drafts', () => {
  // The draft retention hook is registered by importing the server entry; nothing here registers it.
  const afterRetention = () => new Date(Date.now() + (CONVERSATION_FILE_RETENTION_DAYS + 1) * 86_400_000);
  const clean = (tenant: string, limit = 100) => cleanupConversationFiles(appDb, tenant, memory.delete, limit, afterRetention());
  const fileRow = (tenant: string, fileId: string) => db('conversation_files').where({ tenant, file_id: fileId }).first();
  const saveSelecting = (actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string | null,
    selectedFileIds: string[], revision = 0) => saveConversationDraft(appDb, actor, owner, conversationId, {
    expectedRevision: revision, payload: { ...draftInput(revision, 'With files').payload, selectedFileIds },
  });
  async function expectKept(tenant: string, fileId: string) {
    const row = await fileRow(tenant, fileId);
    expect(row).toMatchObject({ discarded_at: null, purged_at: null });
    expect(objects.has(row.storage_path)).toBe(true);
  }
  async function expectRemoved(tenant: string, fileId: string) {
    const row = await fileRow(tenant, fileId);
    expect(row.discarded_at).not.toBeNull();
    expect(row.purged_at).not.toBeNull();
    expect(objects.has(row.storage_path)).toBe(false);
  }

  it('keeps a file selected in a saved draft and removes an abandoned one, until the draft is discarded', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const held = await stageFile(tech, conversationId, 'held');
    const abandoned = await stageFile(tech, conversationId, 'abandoned');
    const revision = await saveSelecting(tech, owner, conversationId, [held]);

    expect(await clean(tenant)).toMatchObject({ discardedFiles: 1, purgedFiles: 1, failedFiles: 0 });
    await expectKept(tenant, held);
    await expectRemoved(tenant, abandoned);

    await discardConversationDraft(appDb, tech, owner, conversationId, revision);
    expect(await clean(tenant)).toMatchObject({ discardedFiles: 1, purgedFiles: 1, failedFiles: 0 });
    await expectRemoved(tenant, held);
  });

  it('confines a draft and a cleanup run to their own tenant', async () => {
    const first = await world();
    const second = await world();
    // The same file id in both tenants: only the first tenant has a draft naming it.
    const fileId = randomUUID();
    const conversations: string[] = [];
    for (const { owner, tech } of [first, second]) {
      const conversationId = await storeRow(owner);
      conversations.push(conversationId);
      await uploadConversationFile(appDb, tech, { ownerType: 'conversation', ownerId: conversationId, conversationId },
        { fileId, fileName: 'same.txt', mimeType: 'text/plain', content: Buffer.from('same') }, memory);
    }
    await saveSelecting(first.tech, first.owner, conversations[0], [fileId]);

    expect(await clean(first.tenant)).toMatchObject({ discardedFiles: 0, purgedFiles: 0 });
    await expectKept(first.tenant, fileId);
    await expectKept(second.tenant, fileId);

    expect(await clean(second.tenant)).toMatchObject({ discardedFiles: 1, purgedFiles: 1 });
    await expectRemoved(second.tenant, fileId);
    await expectKept(first.tenant, fileId);
  });

  it('keeps a prepared share while its draft is saved and cleans it up after the discard', async () => {
    const { tenant, owner, tech } = await world();
    const sourceConversation = await storeRow(owner);
    const destination = await storeRow(owner);
    const request = { ...messageInput('Note with a file'), fileIds: [await stageFile(tech, sourceConversation, 'source')] };
    await prepareConversationMessageFiles(appDb, tech, owner, sourceConversation, request, memory);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, request, null);
    const [published] = await copiesOf(tenant, request.operationId);
    const revision = await prepareConversationShare(appDb, tech, owner, {
      sourceCommentId: source.commentId, destinationConversationId: destination, expectedRevision: 0,
      selectedFileIds: [published.file_id],
    }, memory);
    const [copy] = (await getConversationDraft(appDb, tech, owner, destination)).payload!.selectedFileIds;
    const receipt = async () => db('conversation_file_publications')
      .where({ tenant, operation_id: (await fileRow(tenant, copy)).publication_operation_id }).first();

    expect(await clean(tenant)).toMatchObject({ abandonedReceipts: 0 });
    expect(await receipt()).toMatchObject({ status: 'prepared' });
    await expectKept(tenant, copy);

    await discardConversationDraft(appDb, tech, owner, destination, revision);
    expect(await clean(tenant)).toMatchObject({ abandonedReceipts: 1, purgedFiles: 1, completedReceipts: 1 });
    expect(await receipt()).toMatchObject({ status: 'abandoned' });
    await expectRemoved(tenant, copy);
    await expectKept(tenant, published.file_id);
  });

  it('protects a file whose id the draft stored in uppercase', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const held = await stageFile(tech, conversationId, 'uppercase');
    await saveSelecting(tech, owner, null, [held.toUpperCase()]);
    expect(await db('conversation_drafts').where({ tenant }).first('selected_files'))
      .toEqual({ selected_files: [held.toUpperCase()] });

    expect(await clean(tenant)).toMatchObject({ discardedFiles: 0, purgedFiles: 0 });
    await expectKept(tenant, held);
  });

  it('reaches abandoned uploads behind more held files than one batch takes', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const held: string[] = [];
    for (let index = 0; index < 5; index++) held.push(await stageFile(tech, conversationId, `held-${index}`));
    const abandoned = await stageFile(tech, conversationId, 'behind');
    await saveSelecting(tech, owner, conversationId, held);
    const activity = () => db('conversation_files').where({ tenant }).whereIn('file_id', held)
      .orderBy('file_id').pluck('last_activity_at');
    const before = await activity();

    // Two files a run: the sixth upload is examined by the third.
    for (let run = 0; run < 3; run++) await clean(tenant, 2);
    await expectRemoved(tenant, abandoned);
    for (const fileId of held) await expectKept(tenant, fileId);
    // Re-queueing a held file does not restart its retention window.
    expect(await activity()).toEqual(before);
  });

  it('runs from the registered maintenance job for ordinary and suspended tenants', async () => {
    registerServerMaintenanceJobs();
    const expired = new Date(Date.now() - (CONVERSATION_FILE_RETENTION_DAYS + 1) * 86_400_000);
    const stale = async () => {
      const { tenant, owner, tech } = await world();
      const conversationId = await storeRow(owner);
      const held = await stageFile(tech, conversationId, 'held');
      const abandoned = await stageFile(tech, conversationId, 'abandoned');
      await saveSelecting(tech, owner, conversationId, [held]);
      await db('conversation_files').where({ tenant }).update({ last_activity_at: expired });
      return { tenant, held, abandoned };
    };
    const active = await stale();
    const suspended = await stale();
    await db('tenants').where({ tenant: suspended.tenant }).update({ suspended_at: new Date() });

    expect(await runMaintenanceJob('conversation-file-cleanup')).toMatchObject({ scope: 'tenant', failed: 0 });
    for (const { tenant, held, abandoned } of [active, suspended]) {
      await expectKept(tenant, held);
      await expectRemoved(tenant, abandoned);
    }
  });

  const fileGone = { code: 'FILE_NOT_FOUND' };
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { open, opened };
  };
  const awaitLockWaiter = () => vi.waitFor(async () => {
    const { rows } = await db.raw("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
    expect(rows).not.toHaveLength(0);
  }, { timeout: 10_000, interval: 20 });

  it('skips a file that an uncommitted save selects', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const held = await stageFile(tech, conversationId, 'saving');

    await appDb.transaction(async trx => {
      await saveConversationDraft(trx, tech, owner, conversationId, {
        expectedRevision: 0, payload: { ...draftInput(0, 'With files').payload, selectedFileIds: [held] },
      });
      // Another connection, which cannot see the draft yet.
      expect(await clean(tenant)).toMatchObject({ discardedFiles: 0, purgedFiles: 0, failedFiles: 0 });
      await expectKept(tenant, held);
    });
    await expectKept(tenant, held);
    expect(await clean(tenant)).toMatchObject({ discardedFiles: 0, purgedFiles: 0 });
    await expectKept(tenant, held);
  });

  it('refuses a save that waited for cleanup to discard its file', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const fileId = await stageFile(tech, conversationId, 'discarding');
    await saveSelecting(tech, owner, conversationId, []);
    const before = await getConversationDraft(appDb, tech, owner, conversationId);
    const claimsRead = gate();
    const resume = gate();
    let cleaning: ReturnType<typeof clean> | undefined;
    let saving: Promise<unknown> | undefined;
    try {
      // Registered after the draft hook, so the drafts have been read when this one pauses.
      registerConversationFileRetention('pause', async () => {
        claimsRead.open();
        await resume.opened;
        return new Set();
      });
      cleaning = clean(tenant);
      await claimsRead.opened;
      saving = saveSelecting(tech, owner, conversationId, [fileId], before.revision).then(() => 'saved', error => error);
      await awaitLockWaiter();
    } finally {
      resume.open();
      unregisterConversationFileRetention('pause');
    }

    expect(await cleaning).toMatchObject({ discardedFiles: 1, purgedFiles: 1 });
    expect(await saving).toMatchObject(fileGone);
    expect(await getConversationDraft(appDb, tech, owner, conversationId)).toEqual(before);
    await expectRemoved(tenant, fileId);
  });

  it('refuses to select a file cleanup has already discarded', async () => {
    const { tenant, owner, tech } = await world();
    const conversationId = await storeRow(owner);
    const fileId = await stageFile(tech, conversationId, 'gone');
    await clean(tenant);
    await expectRemoved(tenant, fileId);

    await expect(saveSelecting(tech, owner, conversationId, [fileId.toUpperCase()])).rejects.toMatchObject(fileGone);
    expect(await db('conversation_drafts').where({ tenant })).toEqual([]);
    // Discarded but not yet purged is refused too.
    await db('conversation_files').where({ tenant, file_id: fileId }).update({ purged_at: null });
    await expect(saveSelecting(tech, owner, conversationId, [fileId])).rejects.toMatchObject(fileGone);
  });

  /** Share drafts whose copies the author has removed, leaving their receipts stale. */
  async function deselectedShares(count: number) {
    const { tenant, owner, tech } = await world();
    const sourceConversation = await storeRow(owner);
    const request = { ...messageInput('Note with a file'), fileIds: [await stageFile(tech, sourceConversation, 'source')] };
    await prepareConversationMessageFiles(appDb, tech, owner, sourceConversation, request, memory);
    const source = await publishConversationMessage(appDb, tech, owner, sourceConversation, request, null);
    const [published] = await copiesOf(tenant, request.operationId);
    const shares = [];
    for (let index = 0; index < count; index++) {
      const destination = await storeRow(owner);
      const revision = await prepareConversationShare(appDb, tech, owner, {
        sourceCommentId: source.commentId, destinationConversationId: destination, expectedRevision: 0,
        selectedFileIds: [published.file_id],
      }, memory);
      const [copy] = (await getConversationDraft(appDb, tech, owner, destination)).payload!.selectedFileIds;
      const operationId: string = (await fileRow(tenant, copy)).publication_operation_id;
      // Oldest first, so cleanup takes the shares in this order.
      await db('conversation_file_publications').where({ tenant, operation_id: operationId })
        .update({ last_activity_at: new Date(Date.now() - (count - index) * 1000) });
      shares.push({ destination, copy, operationId, revision: await saveSelecting(tech, owner, destination, [], revision) });
    }
    const status = async (operationId: string) =>
      (await db('conversation_file_publications').where({ tenant, operation_id: operationId }).first('status')).status;
    return { tenant, owner, tech, shares, status };
  }

  it('leaves a prepared share whose copy an uncommitted save selects again', async () => {
    const { tenant, owner, tech, shares: [share], status } = await deselectedShares(1);

    await appDb.transaction(async trx => {
      await saveConversationDraft(trx, tech, owner, share.destination, {
        expectedRevision: share.revision,
        payload: { ...draftInput(share.revision, 'Again').payload, selectedFileIds: [share.copy] },
      });
      expect(await clean(tenant)).toMatchObject({ abandonedReceipts: 0, failedFiles: 0 });
    });
    expect(await clean(tenant)).toMatchObject({ abandonedReceipts: 0 });
    expect(await status(share.operationId)).toBe('prepared');
    await expectKept(tenant, share.copy);
  });

  it('keeps a share copy selected again after cleanup read it as unclaimed', async () => {
    const { tenant, owner, tech, shares: [first, second], status } = await deselectedShares(2);
    let cleaning: ReturnType<typeof clean> | undefined;
    // Pauses cleanup as it abandons the first receipt, after it has read both.
    await db.raw(`create function pause_abandon() returns trigger language plpgsql as
      $$ begin perform pg_advisory_xact_lock(5235); return new; end $$`);
    try {
      await db.raw(`create trigger pause_abandon before update on conversation_file_publications
        for each row when (old.tenant = '${tenant}') execute function pause_abandon()`);
      await db.transaction(async blocker => {
        await blocker.raw('select pg_advisory_xact_lock(5235)');
        cleaning = clean(tenant);
        await awaitLockWaiter();
        await saveSelecting(tech, owner, second.destination, [second.copy], second.revision);
      });
      expect(await cleaning).toMatchObject({ abandonedReceipts: 1, failedFiles: 0 });
    } finally {
      await db.raw('drop function pause_abandon() cascade');
    }
    expect(await status(first.operationId)).toBe('abandoned');
    await expectRemoved(tenant, first.copy);
    expect(await status(second.operationId)).toBe('prepared');
    await expectKept(tenant, second.copy);
  });

  /** Discarding clears the draft's share provenance, which an ordinary save does not restore. */
  async function reselectAfterDiscard(actor: ConversationActor, owner: ConversationOwnerRef,
    share: { destination: string; revision: number }, selectedFileId: string) {
    const discarded = await discardConversationDraft(appDb, actor, owner, share.destination, share.revision);
    return saveSelecting(actor, owner, share.destination, [selectedFileId], discarded);
  }

  it.each([
    ['as stored', (fileId: string) => fileId],
    ['in uppercase', (fileId: string) => fileId.toUpperCase()],
  ])('keeps a share copy that a draft without share provenance selects %s', async (_, spell) => {
    const { tenant, owner, tech, shares: [share], status } = await deselectedShares(1);
    const revision = await reselectAfterDiscard(tech, owner, share, spell(share.copy));
    expect(await db('conversation_drafts').where({ tenant, conversation_id: share.destination })
      .first('provenance', 'selected_files')).toEqual({ provenance: null, selected_files: [spell(share.copy)] });

    const first = await clean(tenant);
    await expectKept(tenant, share.copy);
    expect(await status(share.operationId)).toBe('prepared');
    expect(first).toMatchObject({ abandonedReceipts: 0, failedFiles: 0 });

    await discardConversationDraft(appDb, tech, owner, share.destination, revision);
    expect(await clean(tenant)).toMatchObject({ abandonedReceipts: 1, purgedFiles: 1, completedReceipts: 1 });
    expect(await status(share.operationId)).toBe('abandoned');
    await expectRemoved(tenant, share.copy);
  });

  it('reaches an abandoned share behind more held shares without provenance than one batch takes', async () => {
    const { tenant, owner, tech, shares, status } = await deselectedShares(4);
    const held = shares.slice(0, 3);
    const abandoned = shares[3];
    for (const share of held) await reselectAfterDiscard(tech, owner, share, share.copy);

    expect(await clean(tenant, 2)).toMatchObject({ abandonedReceipts: 1, failedFiles: 0 });
    expect(await status(abandoned.operationId)).toBe('abandoned');
    await expectRemoved(tenant, abandoned.copy);
    for (const share of held) {
      expect(await status(share.operationId)).toBe('prepared');
      await expectKept(tenant, share.copy);
    }
  });
});
