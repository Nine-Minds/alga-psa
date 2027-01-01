/**
 * T003 (ticket conversations): every existing reader of ticket comments shows the main stream only,
 * against a really migrated Community database (CE migrations; FAILS when it is unreachable).
 *
 * Nothing writes named conversations yet, so the fixture inserts one. Its comment is the newest on
 * the ticket and public by every `is_internal` flag, so no older internal-note filter can hide it:
 * only the main-stream predicate keeps it out. Each case calls the real reader, and each asserts
 * both that the named comment is absent and that a main-stream comment is still there.
 * The Pro readers (AI chat context, MCP events, workflow picker) run here on the same database.
 * Teams has no case: it writes ticket comments and reads none, so the reader contract lists none.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { TICKET_STATUS_FILTER_ALL } from '@alga-psa/tickets/lib';
import Comment from '@alga-psa/tickets/models/comment';
import { resolveReactionTargets } from '@alga-psa/tickets/lib/commentReactionAccess';
import { findReactionComment } from '@alga-psa/tickets/lib/commentReactionResolver';
import { evaluateTicketCloseRules } from '@alga-psa/tickets/lib/validateTicketClosure';
import { ticketCommentIndexer } from '@alga-psa/search/indexers/ticket_comment';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { prepareSearchVisibility, resolveSearchAclPrincipal, verifyResultVisibility } from '@alga-psa/search/acl';
import { runSearchQuery } from '@alga-psa/search/query';
import { buildUnifiedTicketTimeline, readTicketActivity, writeTicketActivity } from '@alga-psa/shared/lib/ticketActivity';
import { getTicketOneOffRecipients } from '@alga-psa/shared/lib/tickets/commentEmailRecipients';
import { canReadCommentAttachment, isPublicAttachmentComment } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { readTicketCommentAudience } from '@alga-psa/shared/lib/notificationAudience';
import { isTicketUntouched } from '@alga-psa/shared/rmm/alerts/untouched';
import { buildGhostTicketInputs } from '@alga-psa/inventory/lib/ghostUsage';
import { ticketStatusAgeSource } from '@alga-psa/jobs/lib/dateTriggers/sources/ticketStatusAge';
import { useNativeCoManagedVerdict } from '../../../../shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';
import { BaseEmailService } from '@alga-psa/email/BaseEmailService';
import { getBundleMasterClosedContext } from '@alga-psa/tickets/actions/ticketBundleUtils';
import { resolveVoicemailComments } from '@alga-psa/shared/lib/ticketCallArtifacts';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const harness = vi.hoisted(() => ({
  db: null as any,
  user: null as any,
  tenant: '' as string,
  sent: [] as Array<Record<string, any>>,
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
// A declaration, not a const: vi.mock factories are hoisted above it.
function asHarnessUser(action: any) {
  return (...args: any[]) => action(harness.user, { tenant: harness.tenant }, ...args);
}
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: asHarnessUser,
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/withAuth')>()),
  withAuth: asHarnessUser,
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/user-composition/actions')>()),
  getCurrentUser: async () => harness.user,
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: harness.db, tenant: harness.tenant }),
  getConnection: async () => harness.db,
}));
vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: async () => harness.db,
}));
vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  createTenantKnex: async () => ({ knex: harness.db, tenant: harness.tenant }),
}));
vi.mock('../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: Record<string, any>) => { harness.sent.push(params); }),
}));
vi.mock('@alga-psa/formatting/avatarUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/formatting/avatarUtils')>()),
  getClientLogoUrl: vi.fn(async () => null),
  getContactAvatarUrl: vi.fn(async () => null),
  getUserAvatarUrl: vi.fn(async () => null),
  getClientLogoUrlsBatch: vi.fn(async () => new Map()),
  getEntityImageUrlsBatch: vi.fn(async () => new Map()),
}));
// The route's subject here is which comment it may resolve, not the archived .eml.
vi.mock('@shared/services/email/renderInboundEmailHtml', () => ({ renderInboundEmailHtml: vi.fn(async () => '<p>original</p>') }));

const RUN = randomUUID().slice(0, 8);
const MAIN = `mainline${RUN}`;
const NAMED = `namedsecret${RUN}`;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

let db: Knex;
let tenant: string;
let clientId: string;
let contactId: string;
let boardId: string;
let openStatusId: string;
let closedStatusId: string;
let priorityId: string;
let msp: any;
let vendorUser: any;
let portal: any;
/** Ticket with a client's main comment and a newer named one. */
let ticketId: string;
let mainComment: string;
let namedComment: string;
/** Older ticket whose main comment is newer than the first ticket's: sort order tells them apart. */
let rivalTicketId: string;
/** Ticket whose only comment is named: automation and close rules must see none. */
let quietTicketId: string;
const t = (table: string) => tenantDb(db, tenant).table(table);

async function insertTicket(title: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await t('tickets').insert({
    tenant, ticket_id: id, ticket_number: `T-${id.slice(0, 8)}`, title, client_id: clientId, contact_name_id: contactId,
    board_id: boardId, status_id: openStatusId, priority_id: priorityId, entered_by: msp.user_id,
    entered_at: ago(90), updated_at: ago(90), status_changed_at: ago(90), ...extra,
  });
  return id;
}

async function insertComment(input: {
  ticket: string; text: string; at: Date; conversationId?: string; author?: any; authorType?: string; isResolution?: boolean;
  /** Overrides on the comment row. */
  row?: Record<string, unknown>;
}): Promise<string> {
  const commentId = randomUUID();
  const threadId = randomUUID();
  const author = input.author ?? msp;
  await t('comment_threads').insert({
    tenant, thread_id: threadId, ticket_id: input.ticket, root_comment_id: commentId,
    conversation_id: input.conversationId ?? null, is_internal: false, last_activity_at: input.at,
  });
  await t('comments').insert({
    tenant, comment_id: commentId, thread_id: threadId, ticket_id: input.ticket, user_id: author.user_id,
    note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: input.text, styles: {} }] }]),
    markdown_content: input.text, author_type: input.authorType ?? 'internal', is_internal: false,
    is_resolution: input.isResolution ?? false, publish_state: 'published', created_at: input.at, updated_at: input.at,
    metadata: JSON.stringify({
      email: { messageId: `<${commentId}@example.com>`, providerId: randomUUID() },
      email_recipients: { cc: [{ email: `${input.text}@cc.example`, name: input.text }], bcc: [] },
    }),
    ...input.row,
  });
  return commentId;
}

async function deleteComment(commentId: string): Promise<void> {
  const { thread_id: threadId } = await t('comments').where({ comment_id: commentId }).first('thread_id');
  await t('comments').where({ comment_id: commentId }).delete();
  await t('comment_threads').where({ thread_id: threadId }).delete();
}

async function insertConversation(ticket: string): Promise<string> {
  const conversationId = randomUUID();
  await t('conversations').insert({
    tenant, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticket, name: 'Vendor: case 4471',
    kind: 'internal', audience: 'organization_private', created_by: msp.user_id, creation_operation_id: randomUUID(),
  });
  return conversationId;
}

/** The reader's whole answer shows the main-stream comment and nothing of the named one. */
function expectMainOnly(answer: unknown): void {
  const text = JSON.stringify(answer);
  expect(text).toContain(MAIN);
  expect(text).not.toContain(NAMED);
}

/** One main-stream comment and one newer named comment on a ticket of the case's own. */
async function insertPair(ticket: string, input: Partial<Parameters<typeof insertComment>[0]> = {}): Promise<{ main: string; named: string }> {
  return {
    main: await insertComment({ ticket, text: MAIN, at: ago(5), ...input }),
    named: await insertComment({ ticket, text: NAMED, at: ago(1), conversationId: await insertConversation(ticket), ...input }),
  };
}

/** Real role grant, for readers that check permissions themselves. */
async function grantTicketRead(userId: string): Promise<void> {
  const grant = { resource: 'ticket', action: 'read', msp: true, client: false };
  let permission = await t('permissions').where(grant).first('permission_id');
  if (!permission) await t('permissions').insert({ tenant, permission_id: randomUUID(), ...grant });
  permission ??= await t('permissions').where(grant).first('permission_id');
  const roleId = randomUUID();
  await t('roles').insert({ tenant, role_id: roleId, role_name: `Reader ${roleId.slice(0, 8)}`, msp: true, client: false });
  await t('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
  await t('user_roles').insert({ tenant, role_id: roleId, user_id: userId });
}

async function loadUser(userId: string) {
  return { ...(await t('users').where({ user_id: userId }).first()), roles: [] };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  harness.db = db;
  tenant = await createTenant(db, `Main stream ${RUN}`);
  harness.tenant = tenant;
  clientId = await createClient(db, tenant, 'Northwind');
  contactId = randomUUID();
  await t('contacts').insert({ tenant, contact_name_id: contactId, full_name: 'Jordan Customer', email: `jordan-${RUN}@northwind.example`, client_id: clientId });
  msp = await loadUser(await createUser(db, tenant, { email: `tech-${RUN}@msp.example`, first_name: 'Mona', last_name: 'Tech' }));
  vendorUser = await loadUser(await createUser(db, tenant, { email: `hidden-${RUN}@msp.example`, first_name: NAMED, last_name: 'Author' }));
  portal = await loadUser(await createUser(db, tenant, { email: `jordan-${RUN}@northwind.example`, user_type: 'client', contact_id: contactId }));
  portal.clientId = clientId;
  harness.user = msp;

  [boardId, openStatusId, closedStatusId, priorityId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await t('boards').insert({ tenant, board_id: boardId, board_name: 'Support', is_default: true });
  await t('statuses').insert([
    { tenant, status_id: openStatusId, board_id: boardId, name: 'Waiting', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false },
    { tenant, status_id: closedStatusId, board_id: boardId, name: 'Closed', status_type: 'ticket', item_type: 'ticket', order_number: 2, is_default: false, is_closed: true },
  ]);
  await t('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', order_number: 1, color: '#f00', created_by: msp.user_id });

  ticketId = await insertTicket(`Printer ${RUN}`);
  rivalTicketId = await insertTicket(`Rival ${RUN}`);
  quietTicketId = await insertTicket(`Quiet ${RUN}`);
  mainComment = await insertComment({ ticket: ticketId, text: MAIN, at: ago(30), author: portal, authorType: 'client' });
  await insertComment({ ticket: rivalTicketId, text: `rival-${RUN}`, at: ago(20) });
  namedComment = await insertComment({
    ticket: ticketId, text: NAMED, at: ago(1), author: vendorUser, conversationId: await insertConversation(ticketId), isResolution: true,
  });
  await insertComment({
    ticket: quietTicketId, text: NAMED, at: ago(1), conversationId: await insertConversation(quietTicketId), isResolution: true,
  });
}, 900_000);

afterAll(async () => {
  await db?.destroy();
});

/** For tickets a case makes for itself: the portal dashboard lists only the client's most recent few. */
const anotherClient = async () => ({ client_id: await createClient(db, tenant, `Other ${randomUUID().slice(0, 8)}`), contact_name_id: null });

const inTenant = <T>(work: () => Promise<T>) => runWithTenant(tenant, work);

describe('ticket screen (MSP)', () => {
  it('the comment model lists and fetches the main stream only', async () => {
    expectMainOnly(await Comment.getAllbyTicketId(db, tenant, ticketId));
    expectMainOnly(await Comment.getAllbyTicketId(db, tenant, ticketId, msp.user_id));
    expect(await Comment.get(db, tenant, namedComment)).toBeUndefined();
    expect((await Comment.get(db, tenant, mainComment))?.comment_id).toBe(mainComment);
  });

  it('the consolidated ticket load', async () => {
    const { getConsolidatedTicketData } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    harness.user = msp;
    const data = await inTenant(() => getConsolidatedTicketData(ticketId));
    expect(data.comments.map((c: any) => c.comment_id)).toEqual([mainComment]);
    expectMainOnly(data.comments);
  });

  it('comment actions and reactions', async () => {
    const { findCommentsByTicketId } = await import('@alga-psa/tickets/actions/comment-actions/commentActions');
    expectMainOnly(await inTenant(() => findCommentsByTicketId(ticketId)));
    const targets = await inTenant(() => db.transaction((trx) =>
      resolveReactionTargets(trx, tenant, msp, [mainComment, namedComment], 'read')));
    expect([...targets.authorized.keys()]).toEqual([mainComment]);
    expect([...targets.denied]).toEqual([namedComment]);
    expect(await findReactionComment(db, tenant, namedComment)).toBeUndefined();
    expect(await findReactionComment(db, tenant, mainComment)).toBeDefined();
  });

  it('activity list and unified timeline', async () => {
    for (const [id, marker] of [[mainComment, MAIN], [namedComment, NAMED]]) {
      await writeTicketActivity(db, { tenant, ticketId, eventType: 'TICKET_COMMENT_ADDED', entityType: 'comment', entityId: id,
        actor: { actorType: 'user', userId: msp.user_id }, source: 'ui', details: { marker } } as any);
    }
    expectMainOnly(await readTicketActivity(db, tenant, ticketId));
    expectMainOnly(await readTicketActivity(db, tenant, ticketId, { internalReaderId: msp.user_id }));
    expectMainOnly(await buildUnifiedTicketTimeline(db, tenant, ticketId));
  });
});

describe('list sort and latest activity', () => {
  const filters = () => ({ statusId: TICKET_STATUS_FILTER_ALL, boardId, boardFilterState: 'all', sortBy: 'latest_activity_at', sortDirection: 'desc' });

  it('the web list orders by the newest main-stream comment and names its author', async () => {
    const { getTicketsForList } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    harness.user = msp;
    const { tickets: rows } = await inTenant(() => getTicketsForList(filters() as any)) as any;
    const ours = rows.filter((row: any) => [ticketId, rivalTicketId].includes(row.ticket_id));
    expect(ours.map((row: any) => row.ticket_id)).toEqual([rivalTicketId, ticketId]);
    expect(JSON.stringify(rows)).not.toContain(NAMED);
    const mainAt = (await t('comments').where({ comment_id: mainComment }).first('created_at')).created_at;
    expect(new Date(ours[1].latest_activity_at).getTime()).toBe(new Date(mainAt).getTime());
  });

  it('the REST list, for staff and for a portal caller', async () => {
    const { TicketService } = await import('../../lib/api/services/TicketService');
    for (const user of [msp, portal]) {
      const result = await inTenant(() => new TicketService().list(
        { page: 1, limit: 50, sort: 'latest_activity_at', order: 'desc' } as any,
        { tenant, userId: user.user_id, user } as any,
      ));
      const ids = result.data.map((row: any) => row.ticket_id).filter((id: string) => [ticketId, rivalTicketId].includes(id));
      expect(ids, user.user_type).toEqual([rivalTicketId, ticketId]);
    }
  });
});

describe('client portal', () => {
  it('ticket detail shows neither the named comment nor its author name', async () => {
    const { getClientTicketDetails } = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
    harness.user = portal;
    const detail = await inTenant(() => getClientTicketDetails(ticketId)) as any;
    harness.user = msp;
    expect(detail.conversations.map((c: any) => c.comment_id)).toEqual([mainComment]);
    expectMainOnly(detail);
  });

  it('dashboard recent activity', async () => {
    const { getRecentActivity } = await import('@alga-psa/client-portal/actions/client-portal-actions/dashboard');
    harness.user = portal;
    const activity = await inTenant(() => getRecentActivity());
    harness.user = msp;
    expectMainOnly(activity);
  });
});

describe('REST and mobile comment reads', () => {
  it('for staff and for a portal caller', async () => {
    const { TicketService } = await import('../../lib/api/services/TicketService');
    for (const user of [msp, portal]) {
      const comments = await inTenant(() => new TicketService().getTicketComments(ticketId,
        { tenant, userId: user.user_id, user } as any, { order: 'desc', limit: 1 }));
      // Even the newest page of one is the main-stream comment: the predicate precedes pagination.
      expect(comments.map((c: any) => c.comment_id), user.user_type).toEqual([mainComment]);
    }
  });
});

describe('search', () => {
  it('the indexer loads no named comment, one by one or in a batch', async () => {
    expect(await ticketCommentIndexer.loadOne(db, tenant, namedComment)).toBeNull();
    expectMainOnly(await ticketCommentIndexer.loadBatch(db, tenant, null, 100));
  });

  it('the ACL hides even a stale index row, for every reader', async () => {
    const doc = (await ticketCommentIndexer.loadOne(db, tenant, mainComment))!;
    await upsertSearchDoc(db, doc);
    // What an index built without the predicate would hold.
    await upsertSearchDoc(db, { ...doc, objectId: namedComment, body: `${MAIN} ${NAMED}`, title: NAMED });
    for (const user of [msp, portal]) {
      const principal = await inTenant(() => resolveSearchAclPrincipal(db, user, { mode: 'all' }));
      const acl = { ...principal, permissions: [...new Set([...principal.permissions, 'ticket:read'])] };
      for (const scoped of [acl, { ...acl, clientAccess: { mode: 'all' as const, boardIds: [boardId] } }]) {
        // As the app search runs it: compile the source-record visibility, then query the index.
        const prepared = { ...scoped } as any;
        await inTenant(() => prepareSearchVisibility(db, prepared, user, ['ticket_comment'] as any));
        const result = await runSearchQuery({ knex: db, tenant, query: MAIN, allowedTypes: ['ticket_comment'] as any, acl: prepared, limit: 50 });
        const ids = result.map((row: any) => row.objectId ?? row.object_id ?? row.id);
        expect(ids, user.user_type).toEqual([mainComment]);
      }
      // The per-hit verifier, which the AI chat search and the fallback path use.
      const hits = [namedComment, mainComment].map((id) => ({ type: 'ticket_comment', id }));
      expect((await verifyResultVisibility(db, acl, hits as any)).map((hit: any) => hit.id), user.user_type).toEqual([mainComment]);
    }
  });
});

describe('email', () => {
  it('the formatted-email export resolves no named comment', async () => {
    const { GET } = await import('../../app/api/tickets/[id]/email-html/route');
    const get = (commentId: string) => inTenant(async () => (await GET(
      new NextRequest(`http://localhost/api/tickets/${ticketId}/email-html?commentId=${commentId}`),
      { params: Promise.resolve({ id: ticketId }) },
    )).status);
    for (const user of [msp, portal]) {
      harness.user = user;
      expect(await get(namedComment), user.user_type).not.toBe(200);
      expect(await get(mainComment), user.user_type).toBe(200);
    }
    harness.user = msp;
  });

  it('the comment email subscriber sends nothing for a named comment', async () => {
    const { ticketEmailSubscriberTestHarness } = await import('../../lib/eventBus/subscribers/ticketEmailSubscriber');
    const deliver = async (commentId: string, content: string) => {
      harness.sent.length = 0;
      await inTenant(() => ticketEmailSubscriberTestHarness.handleTicketCommentAdded({
        id: randomUUID(), eventType: 'TICKET_COMMENT_ADDED', timestamp: new Date().toISOString(),
        payload: { tenantId: tenant, ticketId, userId: msp.user_id, actorUserId: msp.user_id, actorType: 'USER',
          comment: { id: commentId, content, author: 'Mona Tech', isInternal: false } },
      } as any));
      return harness.sent;
    };
    expect(await deliver(namedComment, NAMED)).toEqual([]);
    // The requester's own comment emails nobody here, so the positive control is a technician reply.
    const reply = await insertComment({ ticket: ticketId, text: `${MAIN} reply`, at: ago(10) });
    const sent = await deliver(reply, `${MAIN} reply`);
    expect(sent.length).toBeGreaterThan(0);
    expectMainOnly(sent.map((email) => email.context));
    await deleteComment(reply);
  });

  it('the close email quotes no named resolution', async () => {
    const { ticketEmailSubscriberTestHarness } = await import('../../lib/eventBus/subscribers/ticketEmailSubscriber');
    const resolution = await insertComment({ ticket: ticketId, text: `${MAIN} resolved`, at: ago(10), isResolution: true });
    harness.sent.length = 0;
    await inTenant(() => ticketEmailSubscriberTestHarness.handleTicketClosed({
      id: randomUUID(), eventType: 'TICKET_CLOSED', timestamp: new Date().toISOString(),
      payload: { tenantId: tenant, ticketId, userId: msp.user_id, actorUserId: msp.user_id, actorType: 'USER',
        closingCommentIds: [namedComment] },
    } as any));
    expect(harness.sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(harness.sent.map((email) => email.context))).toContain(`${MAIN} resolved`);
    expect(JSON.stringify(harness.sent)).not.toContain(NAMED);
    await deleteComment(resolution);
  });

  it('recipients, audiences, attachments and the description fallback', async () => {
    const { resolveCommentEmailAudience } = await import('../../lib/notifications/ticketCommentEmailAudience');
    const { resolveTicketRawDescription } = await import('../../lib/eventBus/subscribers/ticketDescriptionEmail');
    const to = `jordan-${RUN}@northwind.example`;
    expect((await resolveCommentEmailAudience(db, tenant, ticketId, namedComment, to)).admitted).toBe(false);
    expect((await resolveCommentEmailAudience(db, tenant, ticketId, mainComment, to)).admitted).toBe(true);
    expect([...await getTicketOneOffRecipients(db, tenant, ticketId)]).toEqual([`${MAIN}@cc.example`]);
    expect(await isPublicAttachmentComment(db, tenant, namedComment, ticketId)).toBe(false);
    expect(await isPublicAttachmentComment(db, tenant, mainComment, ticketId)).toBe(true);
    expect(await readTicketCommentAudience(db, tenant, namedComment)).toBe('organization_private');
    expect(await readTicketCommentAudience(db, tenant, mainComment)).toBe('requester');
    const fallback = { db, tenantId: tenant };
    expect(await resolveTicketRawDescription({ ticket_id: quietTicketId }, fallback)).toBeFalsy();
    expect(await resolveTicketRawDescription({ ticket_id: ticketId }, fallback)).toContain(MAIN);

    const documents: Record<string, string> = {};
    for (const commentId of [mainComment, namedComment]) {
      const documentId = documents[commentId] = randomUUID();
      await t('documents').insert({ tenant, document_id: documentId, document_name: 'file.png', user_id: msp.user_id, created_by: msp.user_id });
      await t('ticket_comment_attachments').insert({ tenant, ticket_id: ticketId, document_id: documentId, created_by: msp.user_id,
        comment_id: commentId, state: 'attached', expires_at: new Date(Date.now() + DAY) });
    }
    expect(await canReadCommentAttachment(db, tenant, msp.user_id, documents[namedComment])).toBe(false);
    expect(await canReadCommentAttachment(db, tenant, msp.user_id, documents[mainComment])).toBe(true);
  });
});

describe('webhooks, AI context and reports', () => {
  it('the webhook comment thread', async () => {
    const { fetchTicketCommentsForWebhook } = await import('../../lib/eventBus/subscribers/webhook/webhookTicketPayload');
    expectMainOnly(await fetchTicketCommentsForWebhook(db, tenant, ticketId));
  });

  it('document-assist AI context', async () => {
    const { resolveDocumentEntityContext } = await import('@alga-psa/ee-stubs/services/documentAssistContextService');
    const documentId = randomUUID();
    await t('documents').insert({ tenant, document_id: documentId, document_name: 'note', user_id: msp.user_id, created_by: msp.user_id });
    await t('document_associations').insert({ tenant, association_id: randomUUID(), document_id: documentId, entity_id: ticketId, entity_type: 'ticket' });
    expectMainOnly(await resolveDocumentEntityContext(db, documentId, tenant));
  });

  it('ghost-usage classifier input', async () => {
    const inputs = await db.transaction((trx) => buildGhostTicketInputs(trx, tenant, [ticketId]));
    expectMainOnly(inputs);
  });

  it('client pulse still counts the client as waiting after a newer named reply', async () => {
    const { getClientPulse } = await import('@alga-psa/clients/actions/clientPulseActions');
    harness.user = msp;
    const pulse = await inTenant(() => getClientPulse(clientId)) as any;
    const waiting = pulse.attention.find((flag: any) => flag.kind === 'client_waiting');
    expect(waiting).toMatchObject({ count: 1, refId: ticketId });
  });
});

describe('automation', () => {
  it('close rules, untouched alerts and status age see no named comment', async () => {
    await t('board_close_rules').insert({ tenant, board_id: boardId, is_enabled: true, require_resolution_comment: true });
    const ticket = { ticket_id: quietTicketId, board_id: boardId } as any;
    expect((await evaluateTicketCloseRules(db, tenant, ticket)).map((failure) => failure.rule)).toEqual(['resolution_comment']);
    expect(await isTicketUntouched(db, tenant, quietTicketId)).toBe(true);
    expect(await isTicketUntouched(db, tenant, ticketId)).toBe(false);

    const occurrences = await ticketStatusAgeSource.findOccurrences(db, tenant, '', '', {
      today: new Date().toISOString().slice(0, 10), timezone: 'UTC',
      params: { statusName: 'Waiting', days: 7, requireNoActivity: true, boardId },
    } as any);
    // The activity rows written above are today's, so only the quiet ticket proves this one.
    expect(occurrences.map((occurrence) => occurrence.entityId)).toContain(quietTicketId);
    await t('board_close_rules').where({ board_id: boardId }).delete();
  });

  it('auto-close counts inactivity from the main stream', async () => {
    const { autoCloseTicketsHandler } = await import('@alga-psa/jobs/lib/handlers/autoCloseTicketsHandler');
    // Its own board: closing writes to tickets, and cases run in shuffled order.
    const [ownBoard, waiting, closed] = [randomUUID(), randomUUID(), randomUUID()];
    await t('boards').insert({ tenant, board_id: ownBoard, board_name: 'Auto close', is_default: false });
    await t('statuses').insert([
      { tenant, status_id: waiting, board_id: ownBoard, name: 'Idle', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false },
      { tenant, status_id: closed, board_id: ownBoard, name: 'Done', status_type: 'ticket', item_type: 'ticket', order_number: 2, is_default: false, is_closed: true },
    ]);
    // Idle for months on the main stream; only a named conversation was busy yesterday.
    const idle = await insertTicket(`Idle ${RUN}`, { board_id: ownBoard, status_id: waiting, ...await anotherClient() });
    await insertComment({ ticket: idle, text: NAMED, at: ago(1), conversationId: await insertConversation(idle) });
    await t('board_auto_close_rules').insert({ tenant, rule_id: randomUUID(), board_id: ownBoard, trigger_status_id: waiting,
      inactivity_days: 5, warning_days_before: null, close_to_status_id: closed, is_enabled: true });
    await inTenant(() => autoCloseTicketsHandler({ tenantId: tenant }));
    expect((await t('tickets').where({ ticket_id: idle }).first('status_id')).status_id).toBe(closed);
  });
});

describe('live updates', () => {
  it('recovery badges a ticket for a new main-stream comment, not for a newer named one', async () => {
    const { getTicketChangeCounts } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    harness.user = msp;
    const id = await insertTicket(`Recovery ${RUN}`, await anotherClient());
    const since = ago(2).getTime();
    const changed = () => inTenant(() => getTicketChangeCounts(
      { statusId: TICKET_STATUS_FILTER_ALL, boardId, boardFilterState: 'all' } as any, [id], since,
    )) as Promise<any>;
    const written = [await insertComment({ ticket: id, text: NAMED, at: ago(0.01), author: vendorUser, conversationId: await insertConversation(id) })];
    const afterNamed = await changed();
    expect(afterNamed.loadedChanged).toEqual([false]);
    written.push(await insertComment({ ticket: id, text: MAIN, at: ago(0.02), author: portal, authorType: 'client' }));
    expect((await changed()).loadedChanged).toEqual([true]);
    // Other cases count this client's tickets and comments.
    for (const comment of written) await deleteComment(comment);
  });
});

describe('workflow', () => {
  useNativeCoManagedVerdict();

  it('tickets.find returns the latest comment, the comments and their count from the main stream', async () => {
    const { registerTicketActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/tickets');
    const { getActionRegistryV2 } = await import('../../../../shared/workflow/runtime/registries/actionRegistry');
    registerTicketActions();
    const workflowId = randomUUID();
    const runId = randomUUID();
    const now = new Date().toISOString();
    await t('workflow_definitions').insert({
      workflow_id: workflowId, tenant, name: 'Find ticket', payload_schema_ref: 'schema://test', trigger: {},
      draft_definition: { id: workflowId }, draft_version: 1, status: 'published', created_by: msp.user_id,
      updated_by: msp.user_id, created_at: now, updated_at: now,
    });
    await t('workflow_definition_versions').insert({
      version_id: randomUUID(), workflow_id: workflowId, tenant, version: 1, definition_json: { id: workflowId },
      payload_schema_json: {}, published_by: msp.user_id, published_at: now, created_at: now, updated_at: now,
    });
    await t('workflow_runs').insert({
      run_id: runId, workflow_id: workflowId, workflow_version: 1, tenant, status: 'running',
      trigger_metadata_json: '{}', started_at: now, updated_at: now,
    });
    // The action authorizes the run's actor against real role grants.
    await grantTicketRead(msp.user_id);
    const action = getActionRegistryV2().get('tickets.find', 1)!;
    const result = action.outputSchema.parse(await action.handler(
      action.inputSchema.parse({ ticket_id: ticketId, include: { comments: true } }),
      { runId, stepPath: 'steps.find', idempotencyKey: randomUUID(), attempt: 1, nowIso: () => now, env: {}, tenantId: tenant, knex: db } as any,
    )) as any;
    expect(result.latest_comment.comment_id).toBe(mainComment);
    expect(result.latest_customer_comment.comment_id).toBe(mainComment);
    expect(result.comments.map((c: any) => c.comment_id)).toEqual([mainComment]);
    expect(result.comments_meta.total_count).toBe(1);
    expectMainOnly(result);
  });

  it('the picker reports the latest main-stream reply', async () => {
    const { getWorkflowTicketReplySummaryAction } = await import('@ee/components/workflow-designer/workflowPickerServerActions');
    expect(await inTenant(() => getWorkflowTicketReplySummaryAction(ticketId))).toMatchObject({ comment_id: mainComment, is_customer_reply: true });
    expect(await inTenant(() => getWorkflowTicketReplySummaryAction(quietTicketId))).toBeNull();
  });
});

describe('AI chat', () => {
  // The two ways ticket comments reach the model: a mentioned ticket, and the business-data search tool.
  it('the context of a mentioned ticket', async () => {
    const { ChatCompletionsService } = await import('@ee/services/chatCompletionsService');
    const context = await inTenant(() => (ChatCompletionsService as any).resolveMentionedEntities([{ type: 'ticket', id: ticketId }]));
    expect(JSON.stringify(context)).toContain('comments (1 total)');
    expectMainOnly(context);
  });

  it('the business search tool, even over a stale index row', async () => {
    const { ChatCompletionsService } = await import('@ee/services/chatCompletionsService');
    // Search needs the type permission; grant it here because tests run in shuffled order.
    await grantTicketRead(msp.user_id);
    const own = await insertTicket(`Chat ${RUN}`, await anotherClient());
    const pair = await insertPair(own);
    const word = `chatword${RUN}`;
    for (const id of [pair.main, pair.named]) {
      await upsertSearchDoc(db, { tenant, objectType: 'ticket_comment', objectId: id, parentType: 'ticket', parentId: own, title: word,
        body: word, url: `/msp/tickets/${own}`, sourceUpdatedAt: new Date(), isInternalOnly: false, isPrivate: false,
        visibleToUserIds: [], visibleToRoles: [], requiredPermission: null } as any);
    }
    const answer = await inTenant(() => (ChatCompletionsService as any).searchBusinessData(
      { query: word, types: ['ticket_comment'] }, { tenantId: tenant, userId: msp.user_id, currentUser: msp }));
    expect(answer.results.map((hit: any) => hit.id)).toEqual([pair.main]);
  });
});

describe('MCP events', () => {
  it('a subscriber may receive a main-stream comment and not a named one', async () => {
    const { checkMcpEventOwnerAccess } = await import('@ee/lib/mcp/events/access');
    const ownerUserId = await createUser(db, tenant, { email: `mcp-${RUN}@msp.example` });
    await grantTicketRead(ownerUserId);
    const ownerConnectionId = randomUUID();
    await t('api_keys').insert({ tenant, api_key_id: ownerConnectionId, api_key: randomUUID(), user_id: ownerUserId, active: true });
    await t('tenant_settings').insert({ tenant, settings: JSON.stringify({ mcp: { events: { enabled: true } } }) })
      .onConflict('tenant').merge(['settings']);
    const check = (commentId: string) => checkMcpEventOwnerAccess({ tenant, ownerKind: 'mcp_api_key', ownerUserId, ownerConnectionId,
      eventType: 'ticket.comment.added', payload: { ticket_id: ticketId, comment_id: commentId } } as any);
    expect(await check(mainComment)).toEqual({ outcome: 'allow' });
    expect(await check(namedComment)).toMatchObject({ reason: 'comment_refused' });
  });
});

describe('in-app notifications', () => {
  it('the subscriber takes the author type from a main-stream comment only', async () => {
    const { internalNotificationSubscriberTestHarness } = await import('../../lib/eventBus/subscribers/internalNotificationSubscriber');
    const own = await insertTicket(`Notified ${RUN}`, { ...await anotherClient(), assigned_to: msp.user_id });
    const pair = await insertPair(own, { author: portal, authorType: 'client' });
    // No user in the event, so the stored comment row is the only source of a client author.
    const authorType = async (commentId: string) => {
      await inTenant(() => internalNotificationSubscriberTestHarness.handleTicketCommentAdded({
        id: randomUUID(), eventType: 'TICKET_COMMENT_ADDED', timestamp: new Date().toISOString(),
        payload: { tenantId: tenant, ticketId: own, actorType: 'SYSTEM', comment: { id: commentId, content: 'text', author: 'Someone', isInternal: false } },
      } as any, { db }));
      const rows = await t('internal_notifications').where({ user_id: msp.user_id, template_name: 'ticket-comment-added' }).select('metadata');
      const row = rows.map((r: any) => (typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata)).find((m: any) => m.comment?.id === commentId);
      return row?.authorType;
    };
    expect(await authorType(pair.main)).toBe('client');
    expect(await authorType(pair.named)).toBe('internal');
  });
});

describe('scheduled publication', () => {
  it('announces a main-stream comment and not a named one', async () => {
    const publishers = await import('@alga-psa/event-bus/publishers');
    const { publishScheduledCommentHandler } = await import('../../lib/jobs/handlers/publishScheduledCommentHandler');
    const row = { publish_state: 'scheduled', scheduled_publish_at: ago(1) };
    const own = await insertTicket(`Scheduled ${RUN}`, await anotherClient());
    const { main, named } = await insertPair(own, { row });
    const announce = vi.mocked(publishers.publishBuiltWorkflowPayload);
    announce.mockClear();
    for (const commentId of [main, named]) await inTenant(() => publishScheduledCommentHandler({ tenantId: tenant, ticketId: own, commentId } as any));
    expect(announce).toHaveBeenCalledTimes(1);
    expectMainOnly(announce.mock.calls);
    const dispatched = await t('comments').whereIn('comment_id', [main, named]).whereNotNull('scheduled_publish_dispatched_at').pluck('comment_id');
    expect(dispatched).toEqual([main]);
  });
});

describe('outbound reply headers', () => {
  it('thread a reply in the main stream only, and log no thread for a named one', async () => {
    const wire: any[] = [];
    class Service extends BaseEmailService {
      protected async getEmailProvider() {
        return { providerId: 'test', providerType: 'test', capabilities: { supportsHtml: true, supportsAttachments: true },
          async initialize() {}, async healthCheck() { return { healthy: true }; },
          async sendEmail(message: any) {
            wire.push(message);
            return { success: true, messageId: randomUUID(), providerId: 'test', providerType: 'test', sentAt: new Date() };
          } } as any;
      }
      protected getFromAddress() { return 'support@msp.example'; }
      protected getServiceName() { return 'MainStreamTest'; }
    }
    const own = await insertTicket(`Headers ${RUN}`, await anotherClient());
    const roots = await insertPair(own);
    const send = async (root: string) => {
      const { thread_id: threadId } = await t('comments').where({ comment_id: root }).first('thread_id');
      const earlier = `<${randomUUID()}@msp.example>`;
      await t('email_sending_logs').insert({ tenant, provider_id: 'test', provider_type: 'test', from_address: 'support@msp.example',
        to_addresses: '[]', status: 'sent', sent_at: new Date(), rfc_message_id: earlier, comment_thread_id: threadId });
      const reply = randomUUID();
      await t('comments').insert({ tenant, comment_id: reply, thread_id: threadId, ticket_id: own, parent_comment_id: root, user_id: msp.user_id,
        note: 'reply', author_type: 'internal', is_internal: false, is_resolution: false, publish_state: 'published' });
      expect((await inTenant(() => new Service().sendEmail({ tenantId: tenant, to: 'to@example.com', subject: 'Re', html: '<p>Re</p>',
        replyContext: { commentId: reply } } as any))).success).toBe(true);
      await vi.waitFor(async () => expect(await t('email_sending_logs').where({ comment_id: reply }).first()).toBeDefined());
      const log = await t('email_sending_logs').where({ comment_id: reply }).first();
      return { earlier, threadId, inReplyTo: wire.at(-1).headers?.['In-Reply-To'], loggedThread: log.comment_thread_id };
    };
    const main = await send(roots.main);
    expect(main).toMatchObject({ inReplyTo: main.earlier, loggedThread: main.threadId });
    expect(await send(roots.named)).toMatchObject({ inReplyTo: undefined, loggedThread: null });
  });
});

describe('ticket bundles', () => {
  it('the master shows the main-stream replies of a child and the main-stream resolution', async () => {
    const { getConsolidatedTicketData } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    const client = await anotherClient();
    const master = await insertTicket(`Master ${RUN}`, client);
    const child = await insertTicket(`Child ${RUN}`, { ...client, master_ticket_id: master });
    const replies = await insertPair(child);
    const resolutions = await insertPair(master, { isResolution: true });
    harness.user = msp;
    const data = await inTenant(() => getConsolidatedTicketData(master)) as any;
    expect(data.aggregatedChildClientComments.map((c: any) => c.comment_id)).toEqual([replies.main]);
    expectMainOnly(data.aggregatedChildClientComments);
    const context = await db.transaction((trx) => getBundleMasterClosedContext(trx, tenant, master));
    expect(context?.resolutionComment?.comment_id).toBe(resolutions.main);
    expectMainOnly(context?.resolutionComment);
  });
});

describe('voicemail', () => {
  it('a transcript is read for a main-stream comment only', async () => {
    const client = await anotherClient();
    const own = await insertTicket(`Voicemail ${RUN}`, client);
    const callId = randomUUID();
    const providerArtifactId = randomUUID();
    const documentId = randomUUID();
    await t('telephony_call_records').insert({ tenant, call_record_id: callId, provider: 'teams', provider_call_id: callId,
      direction: 'inbound', matched_client_id: client.client_id });
    await t('documents').insert({ tenant, document_id: documentId, document_name: 'transcript', user_id: msp.user_id, created_by: msp.user_id });
    await t('document_associations').insert({ tenant, association_id: randomUUID(), document_id: documentId, entity_type: 'ticket', entity_id: own });
    await t('document_block_content').insert({ tenant, content_id: randomUUID(), document_id: documentId,
      block_data: JSON.stringify([{ content: [{ text: `${MAIN} transcript` }] }]) });
    await t('telephony_call_artifacts').insert({ tenant, artifact_id: randomUUID(), call_record_id: callId, artifact_type: 'transcript',
      provider_artifact_id: providerArtifactId, document_id: documentId, filed_ticket_ids: [own] });
    const pair = await insertPair(own, { row: { is_internal: true, user_id: null, contact_id: null,
      metadata: JSON.stringify({ source: 'voicemail', call_record_id: callId, provider_artifact_id: providerArtifactId }) } });
    // Handed both rows, so its own query has to tell them apart.
    const rows = await t('comments').whereIn('comment_id', [pair.main, pair.named]);
    const read = await resolveVoicemailComments(db, tenant, rows);
    expect(read.map((row: any) => [row.comment_id, row.note])).toEqual([[pair.main, `${MAIN} transcript`]]);
  });
});
