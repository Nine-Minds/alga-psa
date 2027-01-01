/**
 * T005 (ticket conversations): every existing writer that accepts a parent comment refuses a reply
 * into a named conversation's thread, inbound mail that natively matches one is quarantined, and a
 * main-stream reply behaves and costs what it did before. Migrated Postgres, real writers; only the
 * session, permission check, event transport and co-managed admission wrappers are stand-ins.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';
import { runWithTenant } from '@alga-psa/db';
import { stampSenderAuth } from '@alga-psa/shared/lib/email/__tests__/senderAuthFixtures';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import Comment from '@alga-psa/tickets/models/comment';
import { createComment } from '@alga-psa/tickets/actions/comment-actions/commentActions';
import { addClientTicketComment, deleteClientTicketComment, updateClientTicketComment } from '@alga-psa/client-portal/actions/client-portal-actions/client-tickets';
import { createCommentFromEmail } from '@alga-psa/shared/workflow/actions/emailWorkflowActions';
import { processInboundEmailInApp } from '@alga-psa/shared/services/email/processInboundEmailInApp';
import { TicketService } from '@/lib/api/services/TicketService';

const session = vi.hoisted(() => ({ user: null as any }));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: session.user.tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/tickets/lib/liveUpdates', async (importOriginal) => ({ ...(await importOriginal<any>()), publishTicketUpdate: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => db, destroyAdminConnection: async () => {} }));

const admit = async (db: Knex, actor: any, resource: any, _action: string, work: (context: any) => Promise<unknown>) => {
  const run = (trx: Knex.Transaction) => work({ trx, action: _action, actor: { tenant: actor.tenant, userId: actor.userId }, sessionId: actor.sessionId, resource, redactedFields: [] });
  return (db as any).isTransaction ? run(db as Knex.Transaction) : db.transaction(run);
};
vi.mock('../../../../packages/co-managed/src/sharedWork', async (importOriginal) => ({ ...(await importOriginal<any>()), withCoManagedSharedWork: admit }));
vi.mock('../../../../packages/co-managed/src/customerWork', async (importOriginal) => ({ ...(await importOriginal<any>()), withCoManagedCustomerTicket: admit }));
vi.mock('../../../../packages/co-managed/src/sharedWorkIdentity', async (importOriginal) => ({ ...(await importOriginal<any>()), assertCoManagedSessionUnexpired: async () => {} }));
vi.mock('../../../../packages/co-managed/src/privateParticipationEvidence', () => ({ retainCoManagedPrivateParticipation: async () => {} }));
vi.mock('@alga-psa/licensing/lifecycle', async (importOriginal) => ({ ...(await importOriginal<any>()), assertCoManagedOperationalWrite: async () => {} }));

const DOMAIN = 'conversations.example.test';
const MAILBOX = `support@${DOMAIN}`;
const BLOCKS = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'reply', styles: {} }] }]);
const SEEDED_AT = '2026-01-01T00:00:00.000Z';

let db: Knex;
let tenant: string;
let agentId: string, clientUserId: string, contactId: string, clientId: string;
let boardId: string, openStatusId: string, closedStatusId: string, priorityId: string, providerId: string;
const agentEmail = `agent@${DOMAIN}`;
const contactEmail = `contact@${DOMAIN}`;

/** Every statement any pg connection runs while `work` is in flight. */
async function statementsOf(work: () => Promise<unknown>): Promise<number> {
  const require = createRequire(import.meta.url);
  const pg = createRequire(require.resolve('knex'))('pg');
  const original = pg.Client.prototype.query;
  let count = 0;
  pg.Client.prototype.query = function counted(this: unknown, ...args: any[]) {
    count += 1;
    return original.apply(this, args);
  };
  try {
    await work();
  } finally {
    pg.Client.prototype.query = original;
  }
  return count;
}

interface Ticket { ticketId: string; ticketNumber: string; conversationId: string }
interface Thread { threadId: string; commentId: string }

async function seedTicket(options: { closed?: boolean } = {}): Promise<Ticket> {
  const ticketId = randomUUID();
  const ticketNumber = `T-${ticketId.slice(0, 12)}`;
  await db('tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: ticketNumber, title: 'T005', client_id: clientId, contact_name_id: contactId,
    board_id: boardId, priority_id: priorityId, entered_by: agentId, status_id: options.closed ? closedStatusId : openStatusId,
    ...(options.closed ? { is_closed: true, closed_at: new Date(Date.now() - 100 * 86_400_000), closed_by: agentId } : {}),
  });
  const conversationId = randomUUID();
  await db('conversations').insert({
    tenant, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId, name: 'Vendor: case 4471',
    kind: 'internal', audience: 'organization_private', created_by: agentId, creation_operation_id: randomUUID(),
  });
  return { ticketId, ticketNumber, conversationId };
}

async function seedThread(ticket: Ticket, options: { named?: boolean; internal?: boolean; empty?: boolean; providerThreadId?: string } = {}): Promise<Thread> {
  const threadId = randomUUID();
  const commentId = randomUUID();
  await db('comment_threads').insert({
    tenant, thread_id: threadId, ticket_id: ticket.ticketId, root_comment_id: commentId, is_internal: options.internal ?? false,
    conversation_id: options.named ? ticket.conversationId : null,
    collaboration_audience: options.named && options.internal ? 'organization_private' : null,
    email_provider_thread_id: options.providerThreadId ?? null,
    reply_count: 0, last_activity_at: SEEDED_AT,
  });
  if (!options.empty) {
    await db('comments').insert({
      tenant, comment_id: commentId, thread_id: threadId, ticket_id: ticket.ticketId, user_id: agentId, author_type: 'internal',
      note: BLOCKS, is_internal: options.internal ?? false, is_resolution: false,
    });
  }
  return { threadId, commentId };
}

/** Everything a refused write must leave alone on a ticket. */
async function ticketState(ticketId: string) {
  return {
    comments: await db('comments').where({ tenant, ticket_id: ticketId }).orderBy('comment_id').pluck('comment_id'),
    threads: await db('comment_threads').where({ tenant, ticket_id: ticketId }).orderBy('thread_id')
      .select('thread_id', 'reply_count', 'last_activity_at', 'is_internal'),
    ticket: await db('tickets').where({ tenant, ticket_id: ticketId }).first('status_id', 'is_closed', 'closed_at', 'response_state', 'attributes'),
    ticketCount: Number((await db('tickets').where({ tenant }).count('* as count').first())!.count),
  };
}

const replyCount = async (threadId: string) =>
  Number((await db('comment_threads').where({ tenant, thread_id: threadId }).first('reply_count')).reply_count);

const userRow = async (userId: string) => ({ ...(await db('users').where({ tenant, user_id: userId }).first()), tenant });

const viaAction = async (userId: string, ticket: Ticket, parent: Thread, isInternal: boolean) => {
  session.user = await userRow(userId);
  return runWithTenant(tenant, () => createComment({
    ticket_id: ticket.ticketId, parent_comment_id: parent.commentId, note: BLOCKS, is_internal: isInternal, is_resolution: false,
  } as any));
};

const viaModel = (userId: string, authorType: 'internal' | 'client', ticket: Ticket, parent: Thread) =>
  runWithTenant(tenant, () => Comment.insert(db, tenant, {
    ticket_id: ticket.ticketId, parent_comment_id: parent.commentId, note: BLOCKS, user_id: userId, author_type: authorType, is_resolution: false,
  } as any));

const viaTicketModel = (authorType: 'internal' | 'contact', ticket: Ticket, parent: Thread) =>
  db.transaction((trx) => TicketModel.createComment({
    ticket_id: ticket.ticketId, parent_comment_id: parent.commentId, content: BLOCKS, author_type: authorType,
    ...(authorType === 'internal' ? { author_id: agentId } : { contact_id: contactId }),
  } as any, tenant, trx));

const viaRest = (ticket: Ticket, parent: Thread) =>
  runWithTenant(tenant, async () => new TicketService().addComment(
    ticket.ticketId, { comment_text: 'reply', parent_comment_id: parent.commentId } as any,
    { tenant, userId: agentId } as any,
  ));

const viaPortal = async (ticket: Ticket, parent: Thread) => {
  session.user = await userRow(clientUserId);
  return runWithTenant(tenant, () => addClientTicketComment(ticket.ticketId, BLOCKS, false, false, parent.commentId));
};

const viaWorkflow = (authorType: 'internal' | 'contact', ticket: Ticket, parent: Thread) =>
  runWithTenant(tenant, () => createCommentFromEmail({
    ticket_id: ticket.ticketId, parent_comment_id: parent.commentId, content: BLOCKS, author_type: authorType,
    ...(authorType === 'internal' ? { author_id: agentId } : { contact_id: contactId }),
  }, tenant));

type Sender = 'contact' | 'agent' | 'owner';
type Match = { token: string } | { inReplyTo: string } | { providerThreadId: string };

async function replyToken(ticket: Ticket, parent: Thread): Promise<Match> {
  const token = `tok-${randomUUID()}`;
  await db('email_reply_tokens').insert({
    tenant, token, ticket_id: ticket.ticketId, comment_id: parent.commentId, entity_type: 'ticket',
    recipient_email: contactEmail, expires_at: new Date(Date.now() + 86_400_000),
  });
  return { token };
}

async function outboundLog(parent: Thread, ticket: Ticket): Promise<Match> {
  const messageId = `<out-${randomUUID()}@${DOMAIN}>`;
  await db('email_sending_logs').insert({
    tenant, message_id: messageId, rfc_message_id: messageId, provider_id: providerId, provider_type: 'smtp',
    from_address: MAILBOX, to_addresses: JSON.stringify([contactEmail]), subject: 'T005', status: 'sent', sent_at: new Date(),
    entity_type: 'ticket', entity_id: ticket.ticketId, comment_thread_id: parent.threadId,
  });
  return { inReplyTo: messageId };
}

function inbound(sender: Sender, match: Match) {
  const email = sender === 'contact' ? contactEmail : sender === 'agent' ? agentEmail : MAILBOX;
  const id = `<in-${randomUUID()}@${DOMAIN}>`;
  const emailData = stampSenderAuth({
    id, provider: 'imap', providerId, tenant, receivedAt: new Date().toISOString(),
    from: { email, name: 'Sender' }, to: [{ email: sender === 'owner' ? contactEmail : MAILBOX }], subject: 'Re: T005',
    body: { text: 'token' in match ? `reply\n\n[ALGA-REPLY-TOKEN ${match.token}]` : 'reply' },
    attachments: [],
    headers: { 'authentication-results': `mx; spf=pass smtp.mailfrom=${DOMAIN}; dkim=pass header.d=${DOMAIN}; dmarc=pass header.from=${DOMAIN}` },
    ...('inReplyTo' in match ? { inReplyTo: match.inReplyTo, references: [match.inReplyTo] } : {}),
    ...('providerThreadId' in match ? { threadId: match.providerThreadId } : {}),
    ...(sender === 'owner' ? { mailboxOrigin: { sentLabel: true, inboundDeliveryTrace: false } } : {}),
  } as any);
  return runWithTenant(tenant, () => processInboundEmailInApp({ tenantId: tenant, providerId, emailData }));
}

const quarantineRows = (ticketId: string) =>
  db('inbound_email_quarantine').where({ tenant, ticket_id: ticketId }).select('reason', 'matched_by');

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  tenant = await createTenant(db, 'T005');
  agentId = await createUser(db, tenant, { user_type: 'internal', email: agentEmail });
  clientId = randomUUID(); contactId = randomUUID(); boardId = randomUUID(); priorityId = randomUUID(); providerId = randomUUID();
  openStatusId = randomUUID(); closedStatusId = randomUUID();
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Acme', billing_cycle: 'monthly', is_tax_exempt: false });
  await db('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Rita Requester', email: contactEmail });
  clientUserId = await createUser(db, tenant, { user_type: 'client', email: contactEmail });
  await db('users').where({ tenant, user_id: clientUserId }).update({ contact_id: contactId });
  await db('boards').insert({ tenant, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false,
    inbound_reply_reopen_enabled: true, inbound_reply_reopen_cutoff_hours: 1 });
  await db('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: agentId });
  await db('statuses').insert([
    { tenant, status_id: openStatusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: agentId },
    { tenant, status_id: closedStatusId, board_id: boardId, name: 'Closed', status_type: 'ticket', is_closed: true, is_default: false, order_number: 20, created_by: agentId },
  ]);
  await db('email_providers').insert({ id: providerId, tenant, provider_type: 'imap', provider_name: 'T005', mailbox: MAILBOX, is_active: true, status: 'connected' });
}, 600_000);

afterAll(async () => { await db?.destroy(); });

// In file order: registering the co-managed provider changes what later native paths run, so the
// statement counts are only comparable when the co-managed block comes last.
describe('T005', { shuffle: false }, () => {
  describe('direct writers refuse a reply into a named thread', () => {
    const refusals: Array<[string, (ticket: Ticket, parent: Thread) => Promise<unknown>]> = [
      ['comment model (staff)', (t, p) => viaModel(agentId, 'internal', t, p)],
      ['comment model (client, would re-root an internal parent)', (t, p) => viaModel(clientUserId, 'client', t, p)],
      ['ticket model (staff)', (t, p) => viaTicketModel('internal', t, p)],
      ['ticket model (contact, would re-root an internal parent)', (t, p) => viaTicketModel('contact', t, p)],
      ['workflow createCommentFromEmail (staff)', (t, p) => viaWorkflow('internal', t, p)],
      ['workflow createCommentFromEmail (contact)', (t, p) => viaWorkflow('contact', t, p)],
      ['REST', viaRest],
    ];

    it.each(refusals)('%s', async (_name, write) => {
      const ticket = await seedTicket();
      const named = await seedThread(ticket, { named: true, internal: true });
      const before = await ticketState(ticket.ticketId);
      await expect(write(ticket, named)).rejects.toThrow('Parent comment not found');
      expect(await ticketState(ticket.ticketId)).toEqual(before);
    });

    it('REST answers 404, before the ticket-mismatch check', async () => {
      const named = await seedThread(await seedTicket(), { named: true, internal: true });
      await expect(viaRest(await seedTicket(), named)).rejects.toMatchObject({ statusCode: 404, message: 'Parent comment not found' });
    });

    // A named thread is always internal. The public-flagged parent gets past the older visibility
    // filters (portal is_internal: false, client "visibility must match"), so only this check refuses.
    it.each([
      ['comment action (staff)', true, (t: Ticket, p: Thread) => viaAction(agentId, t, p, true)],
      ['comment action (staff, public-flagged)', false, (t: Ticket, p: Thread) => viaAction(agentId, t, p, false)],
      ['comment action (client user)', true, (t: Ticket, p: Thread) => viaAction(clientUserId, t, p, false)],
      ['comment action (client user, public-flagged)', false, (t: Ticket, p: Thread) => viaAction(clientUserId, t, p, false)],
      ['portal', true, viaPortal],
      ['portal (public-flagged)', false, viaPortal],
    ] as const)('%s', async (_name, internal, write) => {
      const ticket = await seedTicket();
      const named = await seedThread(ticket, { named: true, internal });
      const before = await ticketState(ticket.ticketId);
      expect(JSON.stringify(await write(ticket, named))).toContain('Parent comment not found');
      expect(await ticketState(ticket.ticketId)).toEqual(before);
    });
  });

  it('keeps direct-ID edits on the legacy REST and portal paths in the main stream', async () => {
    const ticket = await seedTicket();
    const named = await seedThread(ticket, { named: true, internal: true });
    const main = await seedThread(ticket);
    const editViaRest = (id: string) => runWithTenant(tenant, () => new TicketService().updateComment(
      ticket.ticketId, id, { comment_text: 'Edited through REST' }, { tenant, userId: agentId } as any,
    ));
    await expect(editViaRest(named.commentId)).rejects.toMatchObject({ statusCode: 404, message: 'Comment not found' });
    expect(await editViaRest(main.commentId)).toMatchObject({ note: 'Edited through REST' });
    expect(await db('comments').where({ tenant, comment_id: named.commentId }).first('note')).toEqual({ note: BLOCKS });

    // Even a public-flagged legacy row cannot bypass the named-thread exclusion.
    await db('comments').where({ tenant, comment_id: named.commentId })
      .update({ user_id: clientUserId, author_type: 'client', is_internal: false });
    session.user = await userRow(clientUserId);
    await runWithTenant(tenant, async () => {
      expect(JSON.stringify(await updateClientTicketComment(named.commentId, { note: 'Edited through portal' })))
        .toContain('Comment not found or not authorized to edit');
      expect(JSON.stringify(await deleteClientTicketComment(named.commentId)))
        .toContain('Comment not found or not authorized to delete');
    });
    expect(await db('comments').where({ tenant, comment_id: named.commentId }).first('note')).toEqual({ note: BLOCKS });
  });

  describe('main-stream replies are unchanged', () => {
    /**
     * Statement counts measured on the base commit (6d471ce40d) with this same suite. The two
     * client-user paths cost two more since contact groups: resolving portal visibility now reads the
     * contact's group memberships and, for service requests, its reporting tree.
     */
    const paths: Array<[string, number, (ticket: Ticket, parent: Thread) => Promise<unknown>]> = [
      ['comment action (staff)', 29, (t, p) => viaAction(agentId, t, p, false)],
      ['comment action (client user)', 32, (t, p) => viaAction(clientUserId, t, p, false)],
      ['comment model', 9, (t, p) => viaModel(agentId, 'internal', t, p)],
      ['ticket model', 8, (t, p) => viaTicketModel('internal', t, p)],
      ['workflow', 19, (t, p) => viaWorkflow('contact', t, p)],
      ['REST', 21, viaRest],
      // +6 over main's 26 for the reply's lock order (alga-2026-0003789): the thread lookup, ticket key, thread and
      // parent locks, and the savepoint around the last two. The visibility decision replaced the old parent read.
      ['portal', 32, viaPortal],
      ['inbound reply token', 70, async (t, p) => { expect(await inbound('contact', await replyToken(t, p))).toMatchObject({ outcome: 'replied' }); }],
      ['inbound headers', 67, async (t, p) => { expect(await inbound('contact', await outboundLog(p, t))).toMatchObject({ outcome: 'replied' }); }],
    ];

    it.each(paths)('%s', async (name, expected, write) => {
      // The first call warms per-process caches; the second is measured.
      for (const measured of [false, true]) {
        const ticket = await seedTicket();
        const main = await seedThread(ticket);
        let result: unknown;
        const count = await statementsOf(async () => { result = await write(ticket, main); });
        expect(JSON.stringify(result ?? null)).not.toContain('Parent comment not found');
        expect(await replyCount(main.threadId)).toBe(1);
        if (measured) {
          if (process.env.T005_PRINT_COUNTS) process.stdout.write(`T005_COUNT ${name} = ${count}\n`);
          else expect(count).toBe(expected);
        }
      }
    });

    it('still re-roots a client reply to an internal main-stream thread through both models', async () => {
      for (const write of [(t: Ticket, p: Thread) => viaModel(clientUserId, 'client', t, p), (t: Ticket, p: Thread) => viaTicketModel('contact', t, p)]) {
        const ticket = await seedTicket();
        const internal = await seedThread(ticket, { internal: true });
        await write(ticket, internal);
        expect(await db('comment_threads').where({ tenant, ticket_id: ticket.ticketId, is_internal: false })).toHaveLength(1);
        expect(await replyCount(internal.threadId)).toBe(0);
      }
    });
  });

  describe('inbound mail that natively matches a named thread is quarantined', () => {
    const cases = (['contact', 'agent', 'owner'] as const).flatMap((sender) =>
      (['reply_token', 'thread_headers'] as const).flatMap((matchedBy) =>
        [false, true].map((closed) => [sender, matchedBy, closed] as const)));

    it.each(cases)('%s by %s, ticket closed past cutoff: %s', async (sender, matchedBy, closed) => {
      const ticket = await seedTicket({ closed });
      await seedThread(ticket);
      const named = await seedThread(ticket, { named: true, internal: true });
      const match = matchedBy === 'reply_token' ? await replyToken(ticket, named) : await outboundLog(named, ticket);
      const before = await ticketState(ticket.ticketId);

      expect(await inbound(sender, match)).toMatchObject({
        outcome: 'quarantined', reason: 'reply_to_named_conversation', ticketId: ticket.ticketId, matchedBy,
      });

      expect(await ticketState(ticket.ticketId)).toEqual(before);
      expect(await quarantineRows(ticket.ticketId)).toEqual([{ reason: 'reply_to_named_conversation', matched_by: matchedBy }]);
    });

    it('by the provider thread id', async () => {
      const ticket = await seedTicket();
      const providerThreadId = `pt-${randomUUID()}`;
      await seedThread(ticket, { named: true, internal: true, providerThreadId });
      const before = await ticketState(ticket.ticketId);
      expect(await inbound('contact', { providerThreadId })).toMatchObject({ outcome: 'quarantined', reason: 'reply_to_named_conversation' });
      expect(await ticketState(ticket.ticketId)).toEqual(before);
    });

    it('even when the named thread has no comment left', async () => {
      const ticket = await seedTicket();
      const named = await seedThread(ticket, { named: true, internal: true, empty: true });
      const before = await ticketState(ticket.ticketId);
      expect(await inbound('contact', await outboundLog(named, ticket))).toMatchObject({ outcome: 'quarantined', reason: 'reply_to_named_conversation' });
      expect(await ticketState(ticket.ticketId)).toEqual(before);
    });
  });

  describe('co-managed writers', () => {
    let msp: string, customer: string, techId: string, aliceId: string, ticketId: string, relationshipId: string;
    const aliceEmail = `alice@customer.${DOMAIN}`;

    const create = async (request: any) => (await import('@alga-psa/co-managed/sharedTicketCommentWriter')).createSharedTicketComment(
      db, { kind: 'session', tenant: msp, userId: techId, sessionId: randomUUID() } as any,
      { kind: 'ticket', tenant: msp, relationshipId, id: ticketId } as any, request);

    /** A shared_it root written by the real writer, optionally moved into a named conversation. */
    async function sharedThread(named: boolean) {
      const operationId = randomUUID();
      const root = await create({ operationId, audience: 'shared_it', text: 'root' });
      if (named) {
        const conversationId = randomUUID();
        await db('conversations').insert({
          tenant: msp, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId, name: 'Customer IT',
          kind: 'internal', audience: 'shared_it', created_by: techId, creation_operation_id: randomUUID(),
        });
        await db('comment_threads').where({ tenant: msp, thread_id: root.threadId }).update({ conversation_id: conversationId });
      }
      return root;
    }

    const sharedState = async () => ({
      comments: await db('comments').where({ tenant: msp, ticket_id: ticketId }).orderBy('comment_id').pluck('comment_id'),
      threads: await db('comment_threads').where({ tenant: msp, ticket_id: ticketId }).orderBy('thread_id').select('thread_id', 'reply_count', 'last_activity_at'),
    });

    const reply = (root: { storeTenant: string; threadId: string; commentId: string }) => create({
      operationId: randomUUID(), text: 'reply', parent: { storeTenant: root.storeTenant, threadId: root.threadId, commentId: root.commentId },
    });

    async function mailedReply(root: { threadId: string; commentId: string }) {
      const token = `cm2:${randomUUID()}`;
      await db('email_reply_tokens').insert({
        tenant: msp, token, ticket_id: ticketId, comment_id: root.commentId, entity_type: 'ticket', recipient_email: aliceEmail,
        expires_at: new Date(Date.now() + 86_400_000),
        metadata: JSON.stringify({ namespace: 'cm', version: 2, relationshipId, grantGeneration: 0, threadId: root.threadId }),
      });
      const domain = `customer.${DOMAIN}`;
      return processInboundEmailInApp({
        tenantId: msp, providerId,
        emailData: stampSenderAuth({
          id: `<cm-${randomUUID()}@${domain}>`, provider: 'google', providerId, tenant: msp, receivedAt: new Date().toISOString(),
          from: { email: aliceEmail, name: 'Alice' }, to: [{ email: MAILBOX }], subject: 'Re: Shared',
          body: { text: `from alice\n\n[ALGA-REPLY-TOKEN ${token}]` }, attachments: [],
          headers: { 'authentication-results': `mx; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}` },
        } as any),
      });
    }

    beforeAll(async () => {
      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      await import('@alga-psa/co-managed/deliveryRegistration');
      msp = await createTenant(db, 'T005 MSP', { productCode: 'psa' });
      customer = await createTenant(db, 'T005 Customer', { productCode: 'co_managed' });
      techId = await createUser(db, msp, { user_type: 'internal', email: `tech@${DOMAIN}` });
      aliceId = await createUser(db, customer, { user_type: 'internal', email: aliceEmail });
      const client = randomUUID(), board = randomUUID(), status = randomUUID(), priority = randomUUID();
      ticketId = randomUUID(); relationshipId = randomUUID();
      await db('clients').insert({ tenant: msp, client_id: client, client_name: 'Shared', billing_cycle: 'monthly', is_tax_exempt: false });
      await db('boards').insert({ tenant: msp, board_id: board, board_name: 'Support', is_default: true, is_inactive: false });
      await db('priorities').insert({ tenant: msp, priority_id: priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: techId });
      await db('statuses').insert({ tenant: msp, status_id: status, board_id: board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: techId });
      await db('tickets').insert({ tenant: msp, ticket_id: ticketId, ticket_number: `CM-${ticketId.slice(0, 10)}`, title: 'Shared', client_id: client, board_id: board, status_id: status, priority_id: priority, entered_by: techId });
      await db('co_management_relationships').insert({ tenant: msp, relationship_id: relationshipId, sponsor_tenant: customer, sponsor_client_id: client, state: 'active', accepted_by: aliceId, accepted_at: new Date() });
      await db('co_management_ticket_work').insert({ tenant: msp, relationship_id: relationshipId, ticket_id: ticketId, work_id: randomUUID(), revision: 1,
        responsibility: 'customer', can_collaborate: true, first_escalated_at: new Date(), last_transition_at: new Date() });
    }, 120_000);

    afterAll(() => { delete process.env.FORCE_CAPABILITIES; });

    it('creation refuses a reply to a named thread and still replies in the main stream', async () => {
      const named = await sharedThread(true);
      const before = await sharedState();
      await expect(reply(named)).rejects.toMatchObject({ code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN' });
      expect(await sharedState()).toEqual(before);

      const main = await sharedThread(false);
      const written = await reply(main);
      expect(await db('comments').where({ tenant: msp, comment_id: written.commentId }).first()).toMatchObject({ parent_comment_id: main.commentId });
    });

    it('refuses named-thread targets in legacy co-managed mutation and disclosure', async () => {
      const named = await sharedThread(true);
      const reference = { storeTenant: msp, threadId: named.threadId };
      const actor = { kind: 'session' as const, tenant: msp, userId: techId, sessionId: randomUUID() };
      const resource = { kind: 'ticket' as const, tenant: msp, id: ticketId, relationshipId };
      const { mutateCoManagedTicketComment, previewCoManagedThreadDisclosure } = await import('@alga-psa/co-managed');
      const apply = vi.fn();
      const before = await sharedState();
      await expect(mutateCoManagedTicketComment(db, actor, resource, {
        operationId: randomUUID(), kind: 'delete', comment: { ...reference, commentId: named.commentId }, expectedUpdatedAt: null,
      }, apply)).rejects.toMatchObject({ code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN' });
      expect(apply).not.toHaveBeenCalled();
      await expect(previewCoManagedThreadDisclosure(db, actor, resource, reference)).rejects.toMatchObject({
        code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN',
      });
      expect(await sharedState()).toEqual(before);
    });

    it('an admitted reply token pointing at a named thread is quarantined; a main-stream one is written', async () => {
      const main = await sharedThread(false);
      expect(await mailedReply(main)).toMatchObject({ outcome: 'replied', matchedBy: 'reply_token' });

      const named = await sharedThread(true);
      const before = await sharedState();
      expect(await mailedReply(named)).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_token_refused' });
      expect(await sharedState()).toEqual(before);
      expect(await db('inbound_email_quarantine').where({ tenant: msp, ticket_id: ticketId }).select('reason')).toEqual([{ reason: 'co_managed_token_refused' }]);
    });
  });
});
