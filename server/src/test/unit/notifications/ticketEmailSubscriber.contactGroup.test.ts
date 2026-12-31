import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

// The parts of contact group mail that need a co-managed ticket or a tenant setting. Every other
// case runs over a real database in ticketContactGroupEmails.integration.test.ts.

const state = vi.hoisted(() => ({
  sends: [] as any[],
  rounds: [] as any[],
  authorType: 'internal',
  audience: null as string | null,
  disabledSubtype: null as string | null,
  members: [] as Array<{ contactId: string; email: string; fullName: string }>,
}));

const fakeKnex = { raw: (sql: string) => sql } as unknown as Knex;
const TENANT = '33333333-3333-4333-8333-333333333333';
const ticket = {
  ticket_id: 'ticket-1', ticket_number: 4242, title: 'Printer is down', attributes: {}, email_metadata: null,
  board_id: null, client_id: 'client-1', client_name: 'Acme', contact_group_id: 'group-1',
  contact_name_id: 'contact-1', contact_name: 'Rosa Klein', contact_email: 'requester@example.com',
  assigned_to: 'user-agent', assigned_to_name: 'Jane Smith', assigned_to_email: 'tech@example.com',
};

vi.mock('@alga-psa/db', async (importOriginal) => {
  const rowsFor = (table: string, criteria: Record<string, unknown>): any[] => {
    if (table === 'tickets as t') return 't.master_ticket_id' in criteria ? [] : [ticket];
    if (table === 'comments as cm') return [{ comment_user_id: 'author', comment_author_type: state.authorType, comment_user_email: 'author@example.com' }];
    if (table === 'users') return criteria.user_id === 'author' ? [{ user_id: 'author', first_name: 'Ada', last_name: 'Author', user_type: 'internal' }] : [];
    if (table === 'notification_subtypes') return [{ id: criteria.name, category_id: 1 }];
    if (table === 'tenant_notification_subtype_settings') return criteria.subtype_id === state.disabledSubtype ? [{ is_enabled: false }] : [];
    return [];
  };
  const builder = (table: string) => {
    const criteria: Record<string, unknown> = {};
    const query: any = {
      where: (added: unknown) => { if (added && typeof added === 'object') Object.assign(criteria, added); return query; },
      first: async () => rowsFor(table, criteria)[0],
      insert: async () => undefined,
      then: (onOk: any, onErr: any) => Promise.resolve(rowsFor(table, criteria)).then(onOk, onErr),
    };
    for (const method of ['select', 'whereIn', 'whereNot', 'whereNull', 'andWhere', 'orderBy', 'limit']) query[method] = () => query;
    return query;
  };
  return {
    ...(await importOriginal<typeof import('@alga-psa/db')>()),
    tenantDb: () => ({ table: builder, unscoped: builder, tenantJoin: () => undefined }),
    resolveEffectiveTimeZone: async () => 'UTC',
    getConnection: async () => fakeKnex,
    createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
  };
});
vi.mock('../../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db/db')>()),
  getConnection: async () => fakeKnex,
}));
vi.mock('../../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('../../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: any) => { state.sends.push(params); }),
}));
vi.mock('../../../lib/notifications/NotificationAccumulator', () => ({
  NotificationAccumulator: { getInstance: () => ({ isReady: () => false }) },
}));
vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: { getInstance: () => ({ isReady: () => false, enqueue: vi.fn() }) },
}));
vi.mock('../../../lib/notifications/coManagedCommentDelivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/notifications/coManagedCommentDelivery')>()),
  resolveCoManagedCommentStep: async () => state.audience && {
    provider: {},
    plan: { audience: state.audience, relationshipId: 'rel-1', sponsorTenant: 'sponsor', threadId: 'thread-1', sponsorRecipients: [], replyTokenMetadata: {} },
  },
}));
vi.mock('@alga-psa/shared/lib/tickets/ticketContactGroupRecipients', () => {
  const group = () => ({ groupId: 'group-1', groupName: 'Approvers', members: state.members });
  return {
    listTicketContactGroupRecipients: vi.fn(async (_db: unknown, _tenant: string, ids: string[]) => new Map(ids.map((id) => [id, group()]))),
    getTicketContactGroupRecipients: vi.fn(async () => group()),
  };
});
vi.mock('@alga-psa/shared/lib/ticketActivity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>()),
  writeTicketActivity: vi.fn(async (_db: unknown, row: any) => { state.rounds.push(row); }),
}));

const ANN = { contactId: 'contact-ann', email: 'ann@example.com', fullName: 'Ann' };
const BOB = { contactId: 'contact-bob', email: 'bob@example.com', fullName: 'Bob' };

describe('ticket contact group mail', () => {
  let handlers: Record<string, (event: any) => Promise<unknown>>;

  beforeAll(async () => {
    ({ ticketEmailSubscriberTestHarness: handlers } = await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber') as any);
  });
  beforeEach(() => {
    state.sends.length = 0;
    state.rounds.length = 0;
    state.authorType = 'internal';
    state.audience = null;
    state.disabledSubtype = null;
    state.members = [ANN, BOB];
  });

  const comment = (extra: Record<string, unknown> = {}) => handlers.handleTicketCommentAdded({
    id: 'event-1', eventType: 'TICKET_COMMENT_ADDED',
    payload: {
      tenantId: TENANT, ticketId: 'ticket-1', actorUserId: 'author',
      comment: { id: 'comment-1', content: 'On its way.', author: 'Ada Author', isInternal: false }, ...extra,
    },
  });
  const recipients = () => state.sends.map((send) => send.to);

  it('co-managed: a requester-audience reply reaches each member under their own claim and token', async () => {
    // The requester is a member too, and is still written to once.
    state.members = [ANN, { contactId: 'contact-1', email: 'requester@example.com', fullName: 'Rosa' }];
    state.audience = 'requester';
    await comment();

    expect(recipients()).toEqual(['requester@example.com', 'tech@example.com', 'ann@example.com']);
    const [requester, , ann] = state.sends;
    expect(ann).toMatchObject({
      template: requester.template, subject: requester.subject, contactId: 'contact-ann', recipientClientId: 'client-1',
      delivery: { key: { recipient: 'ann@example.com' }, extra: { recipient_kind: 'requester_contact' } },
    });
    expect(ann.context).toEqual(requester.context);
    expect(ann.replyContext.conversationToken).not.toBe(requester.replyContext.conversationToken);
    expect(requester.contactId).toBe('contact-1');
    expect(state.rounds).toMatchObject([{ entityId: 'comment-1', details: { notification: 'comment', member_count: 2, notified_count: 2 } }]);
  });

  it.each([
    ['shared_it', {}, 'internal'],
    ['organization_private', {}, 'internal'],
    ['requester', { suppressContactNotifications: true }, 'internal'],
    ['requester', {}, 'client'],
  ])('co-managed: %s with %o by %s reaches no member', async (audience, payload, authorType) => {
    state.audience = audience;
    state.authorType = authorType;
    await comment(payload);
    expect(recipients()).toContain('tech@example.com');
    expect(recipients()).not.toContain('ann@example.com');
    expect(recipients()).not.toContain('bob@example.com');
    expect(state.rounds).toEqual([]);
  });

  it('a client email the tenant switched off reaches no member, and the round says so', async () => {
    state.disabledSubtype = 'Ticket Updated Client';
    await handlers.handleTicketUpdated({
      id: 'event-2', eventType: 'TICKET_UPDATED',
      payload: { tenantId: TENANT, ticketId: 'ticket-1', userId: 'author', changes: { title: { old: 'Printer', new: 'Printer is down' } } },
    });
    expect(recipients()).toEqual(['tech@example.com']);
    expect(state.rounds).toMatchObject([{ entityId: 'ticket-1', details: { notification: 'updated', member_count: 2, notified_count: 0 } }]);
  });
});
