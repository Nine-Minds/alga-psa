/**
 * alga-2026-0003789: a portal contact cannot edit or delete a comment they can no longer see,
 * including when the thread is made private while the request is in flight.
 *
 * DB-backed: real schema, real portal / ticket actions, real REST service and the real co-managed
 * thread disclosure command. Races are ordered by observing lock contention, never by sleeping:
 * a writer is paused inside its own transaction (disclosure by its afterChange callback, a comment
 * write by a temporary trigger on an advisory lock) until the other side is seen to contend.
 *
 * Stand-ins (as in coManagedConversationAttachments): shared-work admission, session expiry,
 * lifecycle admission, private-participation evidence, event/live-update transport and withAuth.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

let currentUser: any;
let testDb: Knex;

const admit = async (db: Knex, actor: any, resource: any, action: string, work: (context: any) => Promise<unknown>) => {
  const run = async (trx: Knex.Transaction) => {
    // As the real wrappers do: an update command holds its ticket FOR UPDATE before it locks the thread.
    if (action === 'update') await trx('tickets').where({ tenant: resource.tenant, ticket_id: resource.id }).forUpdate().first('ticket_id');
    return work({ trx, actor: { tenant: actor.tenant, userId: actor.userId }, sessionId: actor.sessionId, action, resource, redactedFields: [] });
  };
  return (db as any).isTransaction ? run(db as Knex.Transaction) : db.transaction(run);
};
vi.mock('../../../../packages/co-managed/src/sharedWork', async importOriginal => ({ ...(await importOriginal<any>()), withCoManagedSharedWork: admit }));
vi.mock('../../../../packages/co-managed/src/customerWork', async importOriginal => ({ ...(await importOriginal<any>()), withCoManagedCustomerTicket: admit }));
vi.mock('../../../../packages/co-managed/src/privateParticipationEvidence', () => ({ retainCoManagedPrivateParticipation: async () => {} }));
vi.mock('../../../../packages/co-managed/src/conversationParticipationEvidence', async importOriginal => ({ ...(await importOriginal<any>()), retainCoManagedSharedConversationBeforeReduction: async () => {} }));
vi.mock('../../../../packages/co-managed/src/sharedWorkIdentity', async importOriginal => ({ ...(await importOriginal<any>()), assertCoManagedSessionUnexpired: async () => {} }));
vi.mock('@alga-psa/licensing/lifecycle', async importOriginal => ({ ...(await importOriginal<any>()), assertCoManagedOperationalWrite: async () => {} }));
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({ ...(await importOriginal<any>()), publishEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tickets/lib/liveUpdates', async importOriginal => ({ ...(await importOriginal<any>()), publishTicketUpdate: vi.fn() }));
vi.mock('@alga-psa/auth', async importOriginal => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => async (...args: any[]) => action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', async importOriginal => ({ ...(await importOriginal<any>()), hasPermission: async () => true }));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...(await importOriginal<any>()),
  getConnection: async () => testDb,
  createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant: tenant ?? currentUser?.tenant }),
}));

const EDIT_DENIED = { actionError: 'Comment not found or not authorized to edit' };
const DELETE_DENIED = { actionError: 'Comment not found or not authorized to delete' };
const TICKET_DENIED = { actionError: 'Ticket not found or access denied' };
const ADVISORY_KEY = 3789;

const paragraph = (text: string) => JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

let db: Knex;
let admin: Knex;
let tenant: string;
let clientId: string, contactId: string, portalUserId: string, otherPortalUserId: string, techId: string;
let ticketId: string, hiddenTicketId: string, relationshipId: string;
let techActor: any, resource: any;
let portalUser: any;
/** Held transactions to let go of even when a test fails mid-race; otherwise they block the rest of the file. */
const cleanups: Array<() => Promise<unknown>> = [];
/** Postgres refusals of a NOWAIT lock seen on the app pool. */
let lockRefusals = 0;

const portalActions = () => import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
const commentActions = () => import('@alga-psa/tickets/actions/comment-actions/commentActions');
const disclosure = () => import('../../../../packages/co-managed/src/threadDisclosure');
const commentModel = async () => (await import('@alga-psa/tickets/models/comment')).default;

async function asPortal<T>(work: (actions: Awaited<ReturnType<typeof portalActions>>) => Promise<T>): Promise<T> {
  const actions = await portalActions();
  currentUser = portalUser;
  return work(actions);
}
const editAsPortal = (commentId: string, text = 'edited by portal') =>
  asPortal(a => a.updateClientTicketComment(commentId, { note: paragraph(text) }));
const deleteAsPortal = (commentId: string) => asPortal(a => a.deleteClientTicketComment(commentId));
const replyAsPortal = (parentId: string, text = 'portal reply') =>
  asPortal(a => a.addClientTicketComment(ticketId, paragraph(text), false, false, parentId));

const row = (commentId: string) => db('comments').where({ tenant, comment_id: commentId }).first();

interface Thread { threadId: string; rootId: string; commentId: string }

async function insertComment(input: { author: 'tech' | 'portal' | 'other'; parent?: string; text?: string; ticket?: string }): Promise<string> {
  const Comment = await commentModel();
  const text = input.text ?? `${input.author} comment`;
  const userId = input.author === 'tech' ? techId : input.author === 'portal' ? portalUserId : otherPortalUserId;
  return db.transaction(trx => Comment.insert(trx, tenant, {
    ticket_id: input.ticket ?? ticketId,
    parent_comment_id: input.parent,
    author_type: input.author === 'tech' ? 'internal' : 'client',
    user_id: userId,
    note: paragraph(text),
    markdown_content: text,
    is_internal: false,
    is_resolution: false,
  }));
}

/** A staff-rooted requester thread with one reply owned by the portal contact. */
async function requesterThread(options: { labelled?: boolean; ticket?: string; text?: string } = {}): Promise<Thread> {
  const rootId = await insertComment({ author: 'tech', ticket: options.ticket });
  const commentId = await insertComment({ author: 'portal', parent: rootId, ticket: options.ticket, text: options.text });
  const { thread_id: threadId } = await row(rootId);
  await db('comment_threads').where({ tenant, thread_id: threadId })
    .update({ collaboration_audience: options.labelled === false ? null : 'requester' });
  return { threadId, rootId, commentId };
}

async function attach(commentId: string) {
  const documentId = uuidv4(), fileId = uuidv4();
  await db('external_files').insert({ tenant, file_id: fileId, file_name: 'evidence.txt', original_name: 'evidence.txt', mime_type: 'text/plain', file_size: 1, storage_path: `gate/${fileId}`, uploaded_by_id: portalUserId });
  await db('documents').insert({ tenant, document_id: documentId, document_name: 'evidence.txt', user_id: portalUserId, created_by: portalUserId, file_id: fileId, order_number: 0 });
  const note = paragraph(`see /api/documents/view/${fileId}`);
  await db('comments').where({ tenant, comment_id: commentId }).update({ note });
  const shared = { tenant, document_id: documentId, created_by: portalUserId, comment_id: commentId, state: 'attached', expires_at: db.raw("now() + interval '1 day'") };
  await db('ticket_comment_attachments').insert({ ...shared, ticket_id: ticketId });
  await db('comment_attachment_drafts').insert({ ...shared, entity_type: 'ticket', entity_id: ticketId, file_id: fileId });
  return {
    note,
    states: async () => [
      (await db('ticket_comment_attachments').where({ tenant, document_id: documentId }).first())?.state,
      (await db('comment_attachment_drafts').where({ tenant, document_id: documentId }).first())?.state,
    ],
  };
}

async function replyToken(commentId: string) {
  const token = uuidv4();
  await db('email_reply_tokens').insert({ tenant, token, ticket_id: ticketId, comment_id: commentId, entity_type: 'ticket', expires_at: db.raw("now() + interval '1 day'") });
  return async () => (await db('email_reply_tokens').where({ tenant, token }).first())?.comment_id;
}

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
};

/** Observe a promise without letting an early rejection go unhandled. */
const settle = <T,>(work: Promise<T>) => {
  const state = { done: false, result: work.then(value => ({ value, error: undefined as any }), error => ({ value: undefined as T | undefined, error })) };
  void state.result.then(() => { state.done = true; });
  return state;
};

async function lockWaiters(): Promise<number> {
  const { rows } = await admin.raw(`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event <> 'advisory'`);
  return rows[0].n;
}

/** Resolves once the contender is blocked on a row lock, or was refused one and will try again. */
async function contention(contender: { done: boolean }, refusalsBefore = lockRefusals) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (await lockWaiters() > 0 || lockRefusals > refusalsBefore) return;
    if (contender.done) throw new Error('the contender finished without ever contending');
    if (Date.now() > deadline) throw new Error('no lock contention observed');
    await new Promise(resolve => setImmediate(resolve));
  }
}

/** The real co-managed audience command, by the thread's root author. */
async function disclose(threadId: string, audience: 'requester' | 'shared_it' | 'organization_private', hold?: { reached: () => void; release: Promise<void> }) {
  const { previewCoManagedThreadDisclosure, discloseCoManagedThread } = await disclosure();
  const reference = { storeTenant: tenant, threadId };
  const preview = await previewCoManagedThreadDisclosure(db, techActor, resource, reference);
  return discloseCoManagedThread(db, techActor, resource,
    { ...reference, operationId: uuidv4(), expectedSnapshot: preview.snapshot, audience, confirmed: true },
    async () => { if (hold) { hold.reached(); await hold.release; } });
}

/** Narrowing has locked and updated the thread and its comments but not committed. */
async function holdNarrowing(threadId: string) {
  const reached = gate(), release = gate();
  const narrowing = settle(disclose(threadId, 'shared_it', { reached: reached.open, release: release.opened }));
  cleanups.push(async () => { release.open(); await narrowing.result; });
  await Promise.race([reached.opened, narrowing.result.then(({ error }) => { throw error ?? new Error('narrowing did not pause'); })]);
  return { commit: async () => { release.open(); const { error } = await narrowing.result; if (error) throw error; } };
}

/** Pause whichever transaction next writes a comment containing `marker`, at the given trigger point. */
async function pauseCommentWrite(timing: 'BEFORE INSERT' | 'AFTER INSERT' | 'AFTER UPDATE', marker: string) {
  // Named after the foreign-key triggers ("RI_…"), so an AFTER pause already holds their KEY SHARE locks.
  await admin.raw(`CREATE OR REPLACE FUNCTION zz_gate_pause() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.note LIKE '%${marker}%' THEN PERFORM pg_advisory_xact_lock(${ADVISORY_KEY}); END IF; RETURN NEW; END $$`);
  await admin.raw(`CREATE TRIGGER zz_gate_pause ${timing} ON comments FOR EACH ROW EXECUTE FUNCTION zz_gate_pause()`);
  const holder = await admin.transaction();
  await holder.raw('SELECT pg_advisory_xact_lock(?)', [ADVISORY_KEY]);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await holder.commit();
  };
  const drop = async () => {
    await release();
    await admin.raw('DROP TRIGGER IF EXISTS zz_gate_pause ON comments');
  };
  cleanups.push(drop);
  return {
    release,
    async reached(writer: { done: boolean; result: Promise<{ error: any }> }) {
      for (;;) {
        const { rows } = await admin.raw(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = ? AND NOT granted`, [ADVISORY_KEY]);
        if (rows[0].n > 0) return;
        if (writer.done) throw (await writer.result).error ?? new Error('the writer never paused');
        await new Promise(resolve => setImmediate(resolve));
      }
    },
  };
}

beforeAll(async () => {
  db = await createTestDbConnection();
  testDb = db;
  db.on('query-error', (error: any) => { if (error?.code === '55P03') lockRefusals++; });
  admin = knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER_ADMIN ?? 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
      database: process.env.DB_NAME_SERVER,
    },
    pool: { min: 0, max: 4 },
  });
  (globalThis as any).__algaWriteAdmissionState = undefined;
  // Load the modules under test up front: a first import inside a race would outlast the contention wait.
  await Promise.all([portalActions(), commentActions(), disclosure(), commentModel(), import('../../lib/api/services/TicketService')]);

  tenant = await createTenant(db, 'Gate Owner', { productCode: 'psa' });
  clientId = uuidv4(); contactId = uuidv4(); ticketId = uuidv4(); hiddenTicketId = uuidv4();
  const otherContactId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4();
  techId = await createUser(db, tenant, { first_name: 'Morgan', last_name: 'Tech' });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Gate Client', billing_cycle: 'monthly', is_tax_exempt: false });
  for (const [id, name] of [[contactId, 'Rita Requester'], [otherContactId, 'Olly Other']]) {
    await db('contacts').insert({ tenant, contact_name_id: id, full_name: name, email: `${id}@example.com`, client_id: clientId });
  }
  portalUserId = await createUser(db, tenant, { user_type: 'client', contact_id: contactId, first_name: 'Rita', last_name: 'Requester' });
  otherPortalUserId = await createUser(db, tenant, { user_type: 'client', contact_id: otherContactId, first_name: 'Olly', last_name: 'Other' });
  await db('boards').insert({ tenant, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
  await db('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: techId });
  await db('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: techId });
  const ticket = { tenant, board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: techId, title: 'Gate ticket' };
  await db('tickets').insert({ ...ticket, ticket_id: ticketId, ticket_number: `GATE-${Date.now()}`, client_id: clientId, contact_name_id: contactId });
  // A ticket of another client: invisible to the contact.
  const otherClientId = uuidv4();
  await db('clients').insert({ tenant, client_id: otherClientId, client_name: 'Another Client', billing_cycle: 'monthly', is_tax_exempt: false });
  await db('tickets').insert({ ...ticket, ticket_id: hiddenTicketId, ticket_number: `GATE-H-${Date.now()}`, client_id: otherClientId });
  const roleId = uuidv4();
  await db('roles').insert({ tenant, role_id: roleId, role_name: 'Portal gate', msp: false, client: true });
  for (const action of ['read', 'create', 'update', 'delete']) {
    const permissionId = uuidv4();
    await db('permissions').insert({ tenant, permission_id: permissionId, resource: 'ticket', action, msp: false, client: true });
    await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  }
  await db('user_roles').insert({ tenant, user_id: portalUserId, role_id: roleId });

  const sponsor = await createTenant(db, 'Gate Workspace', { productCode: 'co_managed' });
  relationshipId = uuidv4();
  await db('co_management_relationships').insert({ tenant, relationship_id: relationshipId, sponsor_tenant: sponsor, sponsor_client_id: clientId });
  const sessionId = uuidv4();
  await db('sessions').insert({ tenant, session_id: sessionId, user_id: techId, created_at: db.fn.now(), expires_at: db.raw("now() + interval '1 day'") });
  techActor = { kind: 'session', tenant, userId: techId, sessionId };
  resource = { kind: 'ticket', tenant, relationshipId, id: ticketId };
  portalUser = { ...(await db('users').where({ tenant, user_id: portalUserId }).first()), tenant, contact_id: contactId, clientId };
}, 240_000);

afterAll(async () => {
  await admin?.destroy();
  await db?.destroy();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.clearAllMocks();
});

describe('portal comment mutation gate', () => {
  it('1: an edit racing a narrowing leaves the note and attachments unchanged', async () => {
    const thread = await requesterThread();
    const attachment = await attach(thread.commentId);
    const narrowing = await holdNarrowing(thread.threadId);
    const edit = settle(editAsPortal(thread.commentId));
    await contention(edit);
    await narrowing.commit();

    expect((await edit.result).value).toMatchObject(EDIT_DENIED);
    expect(await row(thread.commentId)).toMatchObject({ note: attachment.note, is_internal: true });
    expect(await attachment.states()).toEqual(['attached', 'attached']);
  });

  it('2: a delete racing a narrowing keeps the comment, its attachments and its reply tokens', async () => {
    const thread = await requesterThread();
    const attachment = await attach(thread.commentId);
    const tokenComment = await replyToken(thread.commentId);
    const narrowing = await holdNarrowing(thread.threadId);
    const removal = settle(deleteAsPortal(thread.commentId));
    await contention(removal);
    await narrowing.commit();

    expect((await removal.result).value).toMatchObject(DELETE_DENIED);
    expect(await row(thread.commentId)).toMatchObject({ note: attachment.note, deleted_at: null });
    expect(await attachment.states()).toEqual(['attached', 'attached']);
    expect(await tokenComment()).toBe(thread.commentId);
  });

  it('3: an edit that got there first makes the narrowing wait, and the edited comment is then hidden', async () => {
    const thread = await requesterThread();
    const pause = await pauseCommentWrite('AFTER UPDATE', 'edit-first');
    const edit = settle(editAsPortal(thread.commentId, 'edit-first'));
    await pause.reached(edit);
    const narrowing = settle(disclose(thread.threadId, 'shared_it'));
    await contention(narrowing);
    await pause.release();

    expect(await edit.result).toEqual({ value: undefined, error: undefined });
    expect((await narrowing.result).error).toBeUndefined();
    expect(await row(thread.commentId)).toMatchObject({ note: paragraph('edit-first'), is_internal: true });
    expect(await editAsPortal(thread.commentId)).toMatchObject(EDIT_DENIED);
  });

  it('4: a private or named-conversation thread refuses, whatever the comment flag says', async () => {
    const thread = await requesterThread();
    await db('comment_threads').where({ tenant, thread_id: thread.threadId }).update({ collaboration_audience: null, is_internal: true });
    const named = await requesterThread();
    const conversationId = uuidv4();
    await db('conversations').insert({ tenant, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId, name: 'Named', kind: 'discussion', audience: 'shared_it', created_by: techId, creation_operation_id: uuidv4() });
    await db('comment_threads').where({ tenant, thread_id: named.threadId }).update({ conversation_id: conversationId });

    for (const { commentId } of [thread, named]) {
      const before = await row(commentId);
      expect(before.is_internal).toBe(false);
      expect.soft(await editAsPortal(commentId)).toMatchObject(EDIT_DENIED);
      expect.soft(await deleteAsPortal(commentId)).toMatchObject(DELETE_DENIED);
      expect.soft((await row(commentId))?.note).toBe(before.note);
    }
  });

  it('5: a scheduled or canceled own comment is refused', async () => {
    for (const [state, deletedAt] of [['scheduled', null], ['canceled', new Date()]] as const) {
      const thread = await requesterThread();
      await db('comments').where({ tenant, comment_id: thread.commentId }).update({ publish_state: state, deleted_at: deletedAt });
      const before = await row(thread.commentId);
      expect.soft(await editAsPortal(thread.commentId), state).toMatchObject(EDIT_DENIED);
      expect.soft(await deleteAsPortal(thread.commentId), state).toMatchObject(DELETE_DENIED);
      expect.soft((await row(thread.commentId))?.note, state).toBe(before.note);
    }
  });

  it('6: a client caller of the ticket actions and REST cannot change a comment in a narrowed thread', async () => {
    const thread = await requesterThread();
    const before = await row(thread.commentId);
    await disclose(thread.threadId, 'shared_it');
    const { updateComment, deleteComment } = await commentActions();
    const { TicketService } = await import('../../lib/api/services/TicketService');
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    const context = { tenant, userId: portalUserId, user: portalUser } as any;
    const missing = uuidv4();
    const refusal = async (work: () => Promise<unknown>) => {
      currentUser = portalUser;
      try { return { returned: await work() }; } catch (error) { return { thrown: (error as Error).message }; }
    };

    const update = (id: string) => refusal(() => updateComment(id, { note: paragraph('generic edit') }));
    const remove = (id: string) => refusal(() => deleteComment(id));
    const rest = (id: string) => refusal(() => service.updateComment(ticketId, id, { comment_text: paragraph('rest edit') } as any, context));
    for (const [name, call] of [['updateComment', update], ['deleteComment', remove], ['REST', rest]] as const) {
      const hidden = await call(thread.commentId);
      expect.soft((await row(thread.commentId))?.note, name).toBe(before.note);
      // Hidden and missing must be indistinguishable, apart from the id the caller sent.
      expect.soft(JSON.stringify(hidden).replaceAll(thread.commentId, 'ID'), name)
        .toBe(JSON.stringify(await call(missing)).replaceAll(missing, 'ID'));
    }

    // The same calls still work for the client on a visible comment.
    const visible = await requesterThread();
    expect(await update(visible.commentId)).toEqual({ returned: undefined });
    expect((await row(visible.commentId)).note).toBe(paragraph('generic edit'));
    expect((await rest(visible.commentId)) as any).not.toHaveProperty('thrown');
    expect((await row(visible.commentId)).note).toBe(paragraph('rest edit'));
    expect(await remove(visible.commentId)).toEqual({ returned: undefined });
    expect(await row(visible.commentId)).toBeUndefined();
  });

  it('7: deleting a comment with a staff reply leaves a tombstone and keeps the reply', async () => {
    const thread = await requesterThread();
    const staffReply = await insertComment({ author: 'tech', parent: thread.commentId });
    expect(await deleteAsPortal(thread.commentId)).toBeUndefined();
    expect(await row(staffReply)).toBeTruthy();
    expect(await row(thread.commentId)).toMatchObject({ note: '[deleted]', markdown_content: '[deleted]' });
    expect((await row(thread.commentId)).deleted_at).not.toBeNull();
  });

  it('8: deleting a comment that has a reaction succeeds', async () => {
    const thread = await requesterThread();
    await db('comment_reactions').insert({ tenant, comment_id: thread.commentId, user_id: techId, emoji: '👍' });
    expect((await settle(deleteAsPortal(thread.commentId)).result)).toEqual({ value: undefined, error: undefined });
    expect(await row(thread.commentId)).toBeUndefined();
    // The thread's bookkeeping follows, and a root comment with no replies takes its thread with it.
    expect(Number((await db('comment_threads').where({ tenant, thread_id: thread.threadId }).first()).reply_count)).toBe(0);
    const own = await insertComment({ author: 'portal' });
    const { thread_id: ownThread } = await row(own);
    expect(await deleteAsPortal(own)).toBeUndefined();
    expect(await db('comment_threads').where({ tenant, thread_id: ownThread }).first()).toBeUndefined();
  });

  it('9a: a portal reply that arrives during a narrowing is refused', async () => {
    const thread = await requesterThread();
    const narrowing = await holdNarrowing(thread.threadId);
    const reply = settle(replyAsPortal(thread.rootId, 'late reply'));
    await contention(reply);
    await narrowing.commit();

    expect((await reply.result).value).toMatchObject({ actionError: 'Parent comment not found' });
    expect(await db('comments').where({ tenant, thread_id: thread.threadId })).toHaveLength(2);
  });

  it('9b: a narrowing that arrives during a portal reply waits without deadlock', async () => {
    // Unlabelled: the reply's audience check takes no thread lock of its own here.
    const thread = await requesterThread({ labelled: false });
    const pause = await pauseCommentWrite('BEFORE INSERT', 'reply-first');
    const reply = settle(replyAsPortal(thread.rootId, 'reply-first'));
    await pause.reached(reply);
    const narrowing = settle(disclose(thread.threadId, 'shared_it'));
    await contention(narrowing);
    await pause.release();
    const replyError = (await reply.result).error;
    const narrowingError = (await narrowing.result).error;
    expect(replyError).toBeUndefined();
    // The reply committed first. Its after-commit publication stamp may land between the preview and the
    // confirmation, which correctly asks for review; a deadlock (40P01) is never acceptable.
    if (narrowingError) {
      expect(narrowingError).toMatchObject({ code: 'THREAD_DISCLOSURE_CONFLICT' });
      await disclose(thread.threadId, 'shared_it');
    }
    expect(await db('comments').where({ tenant, thread_id: thread.threadId, is_internal: false })).toHaveLength(0);
  });

  for (const operation of ['delete', 'edit'] as const) {
    it(`10 (${operation}): racing a staff reply to the same comment, both finish and the reply is kept`, async () => {
      const thread = await requesterThread({ labelled: false });
      // An edit reaches the comment's full row lock through attachment reconciliation.
      const pause = await pauseCommentWrite('AFTER INSERT', 'staff-reply');
      const staff = settle(insertComment({ author: 'tech', parent: thread.commentId, text: 'staff-reply' }));
      await pause.reached(staff);
      const mine = settle(operation === 'delete' ? deleteAsPortal(thread.commentId) : editAsPortal(thread.commentId));
      await contention(mine);
      await pause.release();
      const { value: staffId, error: staffError } = await staff.result;
      expect(staffError).toBeUndefined();
      expect(await mine.result).toEqual({ value: undefined, error: undefined });
      expect(await row(staffId!)).toBeTruthy();
      expect((await row(thread.commentId)).note).toBe(operation === 'delete' ? '[deleted]' : paragraph('edited by portal'));
    }, 30_000);
  }

  it('11: a narrowing that already committed refuses both, for shared_it and organization_private', async () => {
    for (const audience of ['shared_it', 'organization_private'] as const) {
      const thread = await requesterThread();
      const before = await row(thread.commentId);
      await disclose(thread.threadId, audience);
      expect(await editAsPortal(thread.commentId)).toMatchObject(EDIT_DENIED);
      expect(await deleteAsPortal(thread.commentId)).toMatchObject(DELETE_DENIED);
      expect((await row(thread.commentId)).note).toBe(before.note);
    }
  });

  it('12: normal edits and deletes work on labelled and unlabelled threads; others are refused', async () => {
    for (const labelled of [true, false]) {
      const thread = await requesterThread({ labelled });
      const attachment = await attach(thread.commentId);
      expect(await editAsPortal(thread.commentId, 'no more attachment')).toBeUndefined();
      expect(await row(thread.commentId)).toMatchObject({ note: paragraph('no more attachment'), markdown_content: expect.stringContaining('no more attachment') });
      expect(await attachment.states()).toEqual(['removed', 'removed']);

      const tokenComment = await replyToken(thread.commentId);
      expect(await deleteAsPortal(thread.commentId)).toBeUndefined();
      expect(await row(thread.commentId)).toBeUndefined();
      expect(await tokenComment()).toBeNull();
    }

    const rootId = await insertComment({ author: 'tech' });
    const someoneElses = await insertComment({ author: 'other', parent: rootId });
    expect(await editAsPortal(someoneElses)).toMatchObject(EDIT_DENIED);
    expect(await deleteAsPortal(someoneElses)).toMatchObject(DELETE_DENIED);
    expect(await deleteAsPortal(uuidv4())).toMatchObject(DELETE_DENIED);

    const hidden = await requesterThread({ ticket: hiddenTicketId });
    expect(await editAsPortal(hidden.commentId)).toMatchObject(TICKET_DENIED);
    expect(await deleteAsPortal(hidden.commentId)).toMatchObject(TICKET_DENIED);
    expect(await row(hidden.commentId)).toBeTruthy();
  });

  it('13: a malformed id gets the same refusal as a missing comment', async () => {
    expect((await settle(editAsPortal('not-a-uuid')).result).value).toMatchObject(EDIT_DENIED);
    expect((await settle(deleteAsPortal('not-a-uuid')).result).value).toMatchObject(DELETE_DENIED);
  });

  it('14: a contact who reads a ticket only through a contact group can edit and delete their own comment', async () => {
    const source = await db('tickets').where({ tenant, ticket_id: ticketId }).first('board_id', 'status_id', 'priority_id', 'entered_by', 'client_id');
    const { contact_id: otherContactId } = await db('users').where({ tenant, user_id: otherPortalUserId }).first('contact_id');
    const groupId = uuidv4(), sharedTicketId = uuidv4();
    const groupTables = ['client_portal_visibility_group_contacts', 'client_portal_visibility_group_boards', 'client_portal_visibility_groups'];
    await db('client_portal_visibility_groups').insert({ tenant, group_id: groupId, client_id: clientId, name: 'Own tickets', limits_portal_visibility: true, ticket_scope: 'contact' });
    await db('client_portal_visibility_group_boards').insert({ tenant, group_id: groupId, board_id: source.board_id });
    await db('client_portal_visibility_group_contacts').insert({ tenant, group_id: groupId, contact_name_id: contactId });
    cleanups.push(async () => {
      for (const table of groupTables) await db(table).where({ tenant, group_id: groupId }).delete();
    });
    await db('tickets').insert({ ...source, tenant, ticket_id: sharedTicketId, ticket_number: `GATE-G-${Date.now()}`, title: 'Group ticket', contact_name_id: otherContactId });
    const { commentId } = await requesterThread({ ticket: sharedTicketId });

    // Someone else's ticket, not shared with the group: out of reach.
    expect(await editAsPortal(commentId)).toMatchObject(TICKET_DENIED);
    expect(await deleteAsPortal(commentId)).toMatchObject(TICKET_DENIED);

    cleanups.unshift(async () => { await db('tickets').where({ tenant, ticket_id: sharedTicketId }).update({ contact_group_id: null }); });
    await db('tickets').where({ tenant, ticket_id: sharedTicketId }).update({ contact_group_id: groupId });
    expect(await editAsPortal(commentId, 'edited through the group')).toBeUndefined();
    expect(await row(commentId)).toMatchObject({ note: paragraph('edited through the group') });
    expect(await deleteAsPortal(commentId)).toBeUndefined();
    expect(await row(commentId)).toBeUndefined();
  });
});
