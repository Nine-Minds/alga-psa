/**
 * Every active member of a ticket's contact group is mailed what the requester is mailed. The real
 * handlers run over the migrated schema; only the mail transport is replaced.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { TenantEmailOutboundAdapter } from '@alga-psa/email';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { ticketStatusAgeSource } from '@alga-psa/jobs/lib/dateTriggers/sources/ticketStatusAge';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { getEventBus } from '../../lib/eventBus';
import { registerTicketAutoCloseWarningSubscriber } from '../../lib/eventBus/subscribers/ticketAutoCloseWarningSubscriber';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const sent: any[] = [];
const failFor = new Set<string>();
let db: Knex;

vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: async () => db,
}));
vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: db, tenant }),
}));
vi.mock('../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: any) => {
    if (failFor.has(params.to)) throw new Error('mailbox unavailable');
    sent.push(params);
  }),
}));

const REQUESTER = 'requester@client.example.com';
const ANN = 'ann@client.example.com';
const BOB = 'bob@client.example.com';
const CHILD_REQUESTER = 'child.requester@client.example.com';
const CAROL = 'carol@client.example.com';
const TECH = 'tech@msp.example.com';
const note = (text: string) => JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

describe('ticket emails to the contact group (migrated database)', () => {
  let handlers: Record<string, (event: any) => Promise<any>>;
  let tenant: string;
  const fx = { client: '', board: '', open: '', closed: '', priority: '', tech: '', author: '', portalUser: '', team: '', group: '', childGroup: '', empty: '' };
  const contacts: Record<string, string> = {};
  const table = (name: string) => tenantDb(db, tenant).table(name);

  const insertContact = async (email: string) => {
    contacts[email] = uuidv4();
    await table('contacts').insert({ tenant, contact_name_id: contacts[email], client_id: fx.client, full_name: email.split('@')[0], email });
  };
  const insertGroup = async (name: string) => {
    const group_id = uuidv4();
    await table('client_portal_visibility_groups').insert({ tenant, group_id, client_id: fx.client, name, limits_portal_visibility: false });
    return group_id;
  };
  const insertTicket = async (extra: Record<string, unknown> = {}) => {
    const ticket_id = uuidv4();
    await table('tickets').insert({
      tenant, ticket_id, ticket_number: ticket_id.slice(0, 8), title: 'Printer offline', client_id: fx.client, board_id: fx.board,
      status_id: fx.open, priority_id: fx.priority, contact_name_id: contacts[REQUESTER], assigned_to: fx.tech, contact_group_id: fx.group,
      // Older than the creation window, so an assignment is not folded into the created email.
      entered_at: new Date(Date.now() - 10 * 60_000), attributes: {}, ...extra,
    });
    return ticket_id;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ({ ticketEmailSubscriberTestHarness: handlers } = await import('../../lib/eventBus/subscribers/ticketEmailSubscriber') as any);
    tenant = await createTenant(db, `Group emails ${uuidv4().slice(0, 8)}`);
    fx.client = await createClient(db, tenant, 'Acme');
    // Otherwise a ticket without a requester would be mailed to the client's own address.
    await table('client_locations').where({ client_id: fx.client }).update({ email: null });
    fx.tech = await createUser(db, tenant, { email: TECH });
    fx.author = await createUser(db, tenant, { email: 'author@msp.example.com' });
    for (const email of [REQUESTER, ANN, BOB, CHILD_REQUESTER, CAROL]) await insertContact(email);
    fx.portalUser = await createUser(db, tenant, { email: ANN, user_type: 'client' });
    await table('users').where({ user_id: fx.portalUser }).update({ contact_id: contacts[ANN] });
    for (const key of ['board', 'open', 'closed', 'priority', 'team'] as const) fx[key] = uuidv4();
    await table('boards').insert({ tenant, board_id: fx.board, board_name: 'Support', is_default: true, client_portal_visible: true });
    await table('statuses').insert([
      { tenant, status_id: fx.open, board_id: fx.board, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false },
      { tenant, status_id: fx.closed, board_id: fx.board, name: 'Closed', status_type: 'ticket', item_type: 'ticket', order_number: 2, is_default: false, is_closed: true },
    ]);
    await table('priorities').insert({ tenant, priority_id: fx.priority, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: fx.tech });
    await table('teams').insert({ tenant, team_id: fx.team, team_name: 'Network Team', manager_id: fx.tech });
    fx.group = await insertGroup('Approvers');
    fx.childGroup = await insertGroup('Branch office');
    fx.empty = await insertGroup('Nobody yet');
    await setContactGroups(db, tenant, contacts[ANN], fx.group);
    await setContactGroups(db, tenant, contacts[BOB], fx.group);
    await setContactGroups(db, tenant, contacts[CAROL], fx.childGroup);
  }, 900_000);

  afterAll(async () => { await db?.destroy(); });

  beforeEach(() => {
    sent.length = 0;
    failFor.clear();
  });

  const run = (handler: string, eventType: string, ticketId: string, extra: Record<string, unknown> = {}) =>
    runWithTenant(tenant, () => handlers[handler]({
      id: uuidv4(), eventType, timestamp: new Date().toISOString(),
      payload: { tenantId: tenant, ticketId, occurredAt: new Date().toISOString(), actorType: 'SYSTEM', ...extra },
    }));
  const createdEvent = (ticketId: string, extra = {}) => run('handleTicketCreated', 'TICKET_CREATED', ticketId, extra);
  const updatedEvent = (ticketId: string, extra = {}) => run('handleTicketUpdated', 'TICKET_UPDATED', ticketId, { changes: { title: { old: 'Printer', new: 'Printer offline' } }, ...extra });
  const teamEvent = (ticketId: string, extra = {}) => run('handleTicketAssigned', 'TICKET_ASSIGNED', ticketId, { assignedTeamId: fx.team, changes: { assigned_team_id: { old: null, new: fx.team } }, ...extra });
  const agentEvent = (ticketId: string, extra = {}) => run('handleTicketAssigned', 'TICKET_ASSIGNED', ticketId, { assignedToId: fx.tech, ...extra });
  const closedEvent = (ticketId: string, extra = {}) => run('handleTicketClosed', 'TICKET_CLOSED', ticketId, { userId: fx.author, actorUserId: fx.author, actorType: 'USER', ...extra });
  const commentEvent = async (ticketId: string, { author = fx.author, authorType = 'internal', isInternal = false, metadata = null as unknown, ...extra } = {}) => {
    const content = note('The toner is on its way.');
    const { comment_id } = await db.transaction((trx) => TicketModel.createComment({
      ticket_id: ticketId, content, author_type: authorType, author_id: author, is_internal: isInternal,
    } as any, tenant, trx));
    if (metadata) await table('comments').where({ comment_id }).update({ metadata: JSON.stringify(metadata) });
    await run('handleTicketCommentAdded', 'TICKET_COMMENT_ADDED', ticketId, {
      userId: author, actorUserId: author, actorType: 'USER', comment: { id: comment_id, content, author: 'Morgan', isInternal }, ...extra,
    });
    return comment_id;
  };

  const recipients = () => sent.map((mail) => mail.to).sort();
  const mailTo = (address: string) => {
    const mails = sent.filter((mail) => mail.to === address);
    expect(mails, `one message to ${address}`).toHaveLength(1);
    return mails[0];
  };
  const rounds = async (ticket_id: string) =>
    (await table('ticket_audit_logs').where({ ticket_id, event_type: 'TICKET_CONTACT_GROUP_NOTIFIED' }).orderBy('occurred_at'))
      .map((row: any) => ({ entity: row.entity_type, entityId: row.entity_id, actor: row.actor_type, source: row.source, ...row.details }));

  /** Everything about a message but whom it is for. */
  const content = ({ to: _to, contactId: _contactId, recipientClientId: _client, ...message }: any) => message;

  it.each([
    ['created', createdEvent],
    ['updated', updatedEvent],
    ['assigned', teamEvent],
    ['assigned', agentEvent],
    ['comment', commentEvent],
    ['closed', closedEvent],
  ] as const)('%s: members get the requester’s message as themselves, and the round is recorded (%#)', async (notification, publish) => {
    const ticketId = await insertTicket();
    const commentId = await publish(ticketId);

    const requester = mailTo(REQUESTER);
    for (const email of [ANN, BOB]) {
      const copy = mailTo(email);
      expect(copy).toMatchObject({ contactId: contacts[email], recipientClientId: fx.client });
      expect(copy.context.recipient).toEqual({ isInternal: false });
      expect(content(copy)).toEqual(content(requester));
      expect(copy.replyContext.ticketId).toBe(ticketId);
      expect(copy).not.toHaveProperty('cc');
    }
    expect(await rounds(ticketId)).toEqual([{
      entity: notification === 'comment' ? 'comment' : 'ticket', entityId: notification === 'comment' ? commentId : ticketId,
      actor: 'system', source: 'system',
      group_id: fx.group, group_name: 'Approvers', notification, member_count: 2, notified_count: 2,
    }]);
  });

  it('mails the members of a ticket that has nobody else to mail', async () => {
    const ticketId = await insertTicket({ contact_name_id: null, assigned_to: null });
    await createdEvent(ticketId);
    expect(recipients()).toEqual([ANN, BOB]);
  });

  it.each([['with a requester', true], ['without one', false]] as const)(
    'a ticket created with the client’s default group mails its members when it closes, %s', async (_name, hasRequester) => {
      const groups = () => table('client_portal_visibility_groups').where({ group_id: fx.group });
      await groups().update({ is_client_default: true });
      try {
        const { ticket_id } = await db.transaction((trx) => TicketModel.createTicket({
          title: 'Printer offline', client_id: fx.client, board_id: fx.board, status_id: fx.open, priority_id: fx.priority,
          contact_id: hasRequester ? contacts[REQUESTER] : undefined, entered_by: fx.author,
        } as any, tenant, trx, {}, { publishTicketCreated: async () => undefined } as any, undefined, fx.author));
        await closedEvent(ticket_id);
        expect(recipients()).toEqual(expect.arrayContaining([ANN, BOB]));
        expect(recipients().includes(REQUESTER)).toBe(hasRequester);
        expect(await rounds(ticket_id)).toMatchObject([{ notification: 'closed', group_id: fx.group, notified_count: 2 }]);
      } finally {
        await groups().update({ is_client_default: false });
      }
    });

  it('bundles updates for members as for the requester, leaving out the silent ones', async () => {
    const accumulated = (ticketId: string, silent: boolean[]) => runWithTenant(tenant, () => handlers.handleAccumulatedTicketUpdates({
      tenantId: tenant, ticketId, eventType: 'TICKET_UPDATED',
      accumulatedEvents: silent.map((suppressContactNotifications, index) => ({
        timestamp: new Date().toISOString(), userId: fx.author, eventType: 'TICKET_UPDATED',
        payload: { tenantId: tenant, ticketId, userId: fx.author, suppressContactNotifications, changes: { title: { old: `Title ${index}`, new: `Title ${index + 1}` } } },
      })),
    }));
    const shared = await insertTicket();
    await accumulated(shared, [false, false, true]);
    expect(mailTo(ANN).subject).toBe('Ticket Updated: Printer offline (2 updates)');
    expect(content(mailTo(ANN))).toEqual(content(mailTo(REQUESTER)));
    expect(await rounds(shared)).toMatchObject([{ notification: 'updated', notified_count: 2 }]);

    sent.length = 0;
    const silent = await insertTicket();
    await accumulated(silent, [true, true]);
    expect(recipients()).toEqual([TECH]);
    expect(await rounds(silent)).toEqual([]);
  });

  it.each([
    ['a silent creation', (id: string) => createdEvent(id, { suppressContactNotifications: true })],
    ['a silent update', (id: string) => updatedEvent(id, { suppressContactNotifications: true })],
    ['a silent assignment', (id: string) => teamEvent(id, { suppressContactNotifications: true })],
    ['a silent reply', (id: string) => commentEvent(id, { suppressContactNotifications: true } as any)],
    ['a silent close', (id: string) => closedEvent(id, { suppressContactNotifications: true })],
    ['a change of the group alone', (id: string) => updatedEvent(id, { contactGroupOnly: true })],
    ['a reassignment between agents', (id: string) => agentEvent(id, { previousAssigneeId: fx.author, previousAssigneeType: 'user' })],
    ['an internal note', (id: string) => commentEvent(id, { isInternal: true })],
    ['a reply by the client side', (id: string) => commentEvent(id, { author: fx.portalUser, authorType: 'contact' })],
  ])('%s reaches no member and records nothing', async (_name, publish) => {
    const ticketId = await insertTicket();
    await publish(ticketId);
    expect(recipients().filter((email) => email.endsWith('@client.example.com'))).toEqual([]);
    expect(await rounds(ticketId)).toEqual([]);
  });

  it('writes once to a member who is also the requester, a watcher or copied on the reply', async () => {
    const ticketId = await insertTicket({ contact_name_id: contacts[ANN], attributes: { watch_list: [{ email: BOB.toUpperCase(), active: true }] } });
    await updatedEvent(ticketId);
    expect(recipients().map((email) => email.toLowerCase())).toEqual([BOB, ANN, TECH].sort());
    expect(await rounds(ticketId)).toMatchObject([{ member_count: 2, notified_count: 2 }]);

    sent.length = 0;
    const copied = await insertTicket();
    await commentEvent(copied, { metadata: { email_recipients: { cc: [{ email: BOB }], bcc: [] } } });
    expect(mailTo(REQUESTER).cc).toMatchObject([{ email: BOB }]);
    expect(recipients()).toEqual([ANN, REQUESTER, TECH]);
    expect(mailTo(ANN)).not.toHaveProperty('cc');
    expect(await rounds(copied)).toMatchObject([{ member_count: 2, notified_count: 2 }]);
  });

  it.each([
    ['comment', commentEvent],
    ['closed', closedEvent],
  ] as const)('%s on a bundle master: the members of a bundled ticket’s group get that ticket’s copy', async (notification, publish) => {
    const master = await insertTicket();
    // Its requester has no address of their own to mail, which must not cost the members theirs.
    const child = await insertTicket({ master_ticket_id: master, contact_name_id: null, contact_group_id: fx.childGroup });
    const plain = await insertTicket({ master_ticket_id: master, contact_name_id: contacts[CHILD_REQUESTER], contact_group_id: null });
    await publish(master);

    expect(recipients().filter((email) => email.endsWith('@client.example.com'))).toEqual([ANN, BOB, CAROL, CHILD_REQUESTER, REQUESTER].sort());
    expect(mailTo(CAROL)).toMatchObject({ entityId: child, contactId: contacts[CAROL], recipientClientId: fx.client, replyContext: { ticketId: child } });
    expect(mailTo(CAROL).context.ticket.url).toContain(`/client-portal/tickets/${child}`);
    expect(mailTo(ANN).entityId).toBe(master);
    expect(await rounds(master)).toMatchObject([{ group_name: 'Approvers', notified_count: 2 }]);
    expect(await rounds(child)).toMatchObject([{ entity: 'ticket', entityId: child, group_name: 'Branch office', notification, member_count: 1, notified_count: 1 }]);
    expect(await rounds(plain)).toEqual([]);
  });

  it('one member’s failure costs nobody else their mail and shows in the count', async () => {
    failFor.add(ANN);
    const ticketId = await insertTicket();
    await expect(updatedEvent(ticketId)).resolves.toBeUndefined();
    expect(recipients()).toEqual([BOB, REQUESTER, TECH]);
    expect(await rounds(ticketId)).toMatchObject([{ member_count: 2, notified_count: 1 }]);
  });

  it('records a group nobody of which can be mailed, and one whose mail all failed', async () => {
    const empty = await insertTicket({ contact_group_id: fx.empty });
    await updatedEvent(empty);
    expect(await rounds(empty)).toMatchObject([{ group_name: 'Nobody yet', member_count: 0, notified_count: 0 }]);

    [ANN, BOB].forEach((email) => failFor.add(email));
    const failed = await insertTicket();
    await updatedEvent(failed);
    expect(await rounds(failed)).toMatchObject([{ member_count: 2, notified_count: 0 }]);
  });

  describe('auto-close warning', () => {
    let warn: (event: unknown) => Promise<void>;
    let transport: MockInstance<TenantEmailOutboundAdapter['send']>;

    beforeAll(async () => {
      const subscribe = vi.spyOn(getEventBus(), 'subscribe').mockImplementation(async (_type: any, handler: any) => { warn = handler; });
      await registerTicketAutoCloseWarningSubscriber();
      subscribe.mockRestore();
    });
    beforeEach(() => {
      transport = vi.spyOn(TenantEmailOutboundAdapter.prototype, 'send').mockImplementation(async (message) => {
        if (failFor.has(message.to)) return { status: 'failed', reason: 'mailbox unavailable', retryable: false };
        sent.push(message);
        return { status: 'sent' };
      });
    });
    afterEach(() => transport.mockRestore());

    /** Publishes what the auto-close engine publishes for the stored ticket. */
    const warningEvent = async (ticketId: string, stale: Record<string, unknown> = {}) => {
      const ticket = await table('tickets').where({ ticket_id: ticketId }).first();
      await warn({
        id: uuidv4(), eventType: 'TICKET_AUTO_CLOSE_WARNING', timestamp: new Date().toISOString(),
        payload: {
          tenantId: tenant, occurredAt: new Date().toISOString(), ticketId, ticketNumber: ticket.ticket_number, title: ticket.title,
          scheduledCloseAt: '2027-03-05T12:00:00.000Z', contactNameId: ticket.contact_name_id, assignedTo: ticket.assigned_to, enteredBy: ticket.entered_by, ...stale,
        },
      });
    };

    it('members get the requester’s warning, and the round is recorded', async () => {
      const ticketId = await insertTicket();
      await warningEvent(ticketId);
      expect(recipients()).toEqual([ANN, BOB, REQUESTER]);
      const { subject, html, mailClass, boardId } = mailTo(REQUESTER);
      expect(html).toContain('March 5, 2027');
      expect(html).toContain(`/client-portal/tickets/${ticketId}`);
      for (const email of [ANN, BOB]) expect(mailTo(email)).toMatchObject({ subject, html, mailClass, boardId });
      expect(await rounds(ticketId)).toEqual([{
        entity: 'ticket', entityId: ticketId, actor: 'system', source: 'system',
        group_id: fx.group, group_name: 'Approvers', notification: 'auto_close_warning', member_count: 2, notified_count: 2,
      }]);
    });

    it('mails the requester named by the event only while they are on the ticket’s client', async () => {
      const otherClient = await createClient(db, tenant, `Former client ${uuidv4().slice(0, 6)}`);
      const former = uuidv4();
      await table('contacts').insert({ tenant, contact_name_id: former, client_id: otherClient, full_name: 'Former', email: 'former@other.example.com' });

      // A payload published before the ticket changed client still names the old client's contact.
      const alone = await insertTicket({ contact_group_id: null });
      await warningEvent(alone, { contactNameId: former });
      expect(recipients()).toEqual([]);

      const shared = await insertTicket();
      await warningEvent(shared, { contactNameId: former });
      expect(recipients()).toEqual([ANN, BOB]);

      sent.length = 0;
      await warningEvent(await insertTicket({ contact_group_id: null }));
      expect(recipients()).toEqual([REQUESTER]);
    });

    it('sends the requester nothing when the ticket is gone', async () => {
      const ticketId = await insertTicket({ contact_group_id: null });
      const gone = uuidv4();
      await warningEvent(ticketId, { ticketId: gone });
      expect(recipients()).toEqual([]);
    });

    it('writes once to a member who is the requester', async () => {
      const ticketId = await insertTicket({ contact_name_id: contacts[ANN] });
      await warningEvent(ticketId);
      expect(recipients()).toEqual([ANN, BOB]);
      expect(await rounds(ticketId)).toMatchObject([{ member_count: 2, notified_count: 2 }]);
    });

    it('warns the members of a ticket without a requester, even when it names no user at all', async () => {
      const ticketId = await insertTicket({ contact_name_id: null, assigned_to: null, entered_by: null });
      await warningEvent(ticketId);
      expect(recipients()).toEqual([ANN, BOB]);
      expect(await rounds(ticketId)).toMatchObject([{ member_count: 2, notified_count: 2 }]);
    });

    it('a ticket that names no user is warned about once, not failed after the send', async () => {
      const ticketId = await insertTicket({ assigned_to: null, entered_by: null });
      await expect(warningEvent(ticketId)).resolves.toBeUndefined();
      expect(recipients()).toEqual([ANN, BOB, REQUESTER]);
    });

    it('each member reads their own language and keeps their own opt-out', async () => {
      const subtype = await table('notification_subtypes').where({ name: 'Ticket Auto-Close Warning' }).first('id');
      const ticketId = await insertTicket();
      await warningEvent(ticketId);
      const english = mailTo(BOB);
      try {
        // The technician stands in for a contact without a portal account, but not for their language.
        await table('user_preferences').insert([
          { tenant, user_id: fx.tech, setting_name: 'locale', setting_value: JSON.stringify('de') },
          { tenant, user_id: fx.portalUser, setting_name: 'locale', setting_value: JSON.stringify('fr') },
        ]);
        sent.length = 0;
        await warningEvent(ticketId);
        expect(mailTo(ANN).html).toContain('5 mars 2027');
        expect(mailTo(ANN).subject).not.toBe(english.subject);
        expect(mailTo(BOB)).toEqual(english);

        sent.length = 0;
        await table('user_notification_preferences').insert({ tenant, user_id: fx.portalUser, subtype_id: subtype.id, is_enabled: false });
        const optedOut = await insertTicket();
        await warningEvent(optedOut);
        expect(recipients()).toEqual([BOB, REQUESTER]);
        expect(await rounds(optedOut)).toMatchObject([{ member_count: 2, notified_count: 1 }]);
      } finally {
        await table('user_preferences').whereIn('user_id', [fx.tech, fx.portalUser]).del();
        await table('user_notification_preferences').where({ user_id: fx.portalUser }).del();
      }
    });

    it('a member’s failed warning is not retried at the requester’s expense', async () => {
      failFor.add(ANN);
      const ticketId = await insertTicket();
      await expect(warningEvent(ticketId)).resolves.toBeUndefined();
      expect(recipients()).toEqual([BOB, REQUESTER]);
      expect(await rounds(ticketId)).toMatchObject([{ member_count: 2, notified_count: 1 }]);
    });

    it('without a group only the requester is warned', async () => {
      const ticketId = await insertTicket({ contact_group_id: null });
      await warningEvent(ticketId);
      expect(recipients()).toEqual([REQUESTER]);
      expect(await rounds(ticketId)).toEqual([]);

      sent.length = 0;
      await warningEvent(await insertTicket({ contact_group_id: null, contact_name_id: null }));
      expect(recipients()).toEqual([]);
    });
  });

  it('a ticket without a group is mailed as before, without reading any group', async () => {
    const statements: string[] = [];
    const record = (query: { sql: string }) => statements.push(query.sql);
    db.on('query', record);
    try {
      for (const publish of [createdEvent, updatedEvent, teamEvent, commentEvent, closedEvent]) {
        sent.length = 0;
        const ticketId = await insertTicket({ contact_group_id: null });
        statements.length = 0;
        await publish(ticketId);
        expect(recipients()).toEqual([REQUESTER, TECH]);
        expect(statements.filter((sql) => sql.includes('client_portal_visibility_group'))).toEqual([]);
        expect(await rounds(ticketId)).toEqual([]);
      }
    } finally {
      db.removeListener('query', record);
    }
  });

  it('a recorded round is not activity for the time-in-status trigger', async () => {
    const day = 86_400_000;
    const ticketId = await insertTicket({ entered_at: new Date(Date.now() - 10 * day), status_changed_at: new Date(Date.now() - 10 * day) });
    await updatedEvent(ticketId);
    expect(await rounds(ticketId)).toHaveLength(1);
    const today = new Date().toISOString().slice(0, 10);
    const due = await ticketStatusAgeSource.findOccurrences(db, tenant, today, today, {
      today, timezone: 'UTC', params: { statusName: 'Open', boardId: fx.board, days: 5, repeatEveryDays: null, requireNoActivity: true },
    } as any);
    expect(due.map((occurrence) => occurrence.entityId)).toContain(ticketId);
  });
});
