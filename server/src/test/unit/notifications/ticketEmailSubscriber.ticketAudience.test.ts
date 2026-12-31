import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

// Which audience each recipient of a ticket comment email is sent as (`ticketAudience`), which
// decides between the uniform customer subject and the staff event subject.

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
  ticket_id: 'ticket-1', ticket_number: 4242, title: 'Printer is down', attributes: { watch_list: [{ email: 'staffwatch@example.com', active: true }, { email: 'extwatch@example.org', active: true }] }, email_metadata: null,
  board_id: null, client_id: 'client-1', client_name: 'Acme', contact_group_id: 'group-1',
  contact_name_id: 'contact-1', contact_name: 'Rosa Klein', contact_email: 'requester@example.com',
  assigned_to: 'user-agent', assigned_to_name: 'Jane Smith', assigned_to_email: 'tech@example.com',
};

vi.mock('@alga-psa/db', async (importOriginal) => {
  const rowsFor = (table: string, criteria: Record<string, unknown>): any[] => {
    if (table === 'tickets as t') return 't.master_ticket_id' in criteria ? [] : [ticket];
    if (table === 'comments as cm') return [{ comment_user_id: 'author', comment_author_type: state.authorType, comment_user_email: 'author@example.com' }];
    if (table === 'users' && criteria.user_type === 'internal' && !criteria.user_id) return [{ email: 'staffwatch@example.com' }];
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


describe('ticket mail audience', () => {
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
    state.members = [];
  });

  it('marks the requester and an external watcher client, the assignee and an internal watcher msp', async () => {
    await handlers.handleTicketCommentAdded({
      id: 'event-1', eventType: 'TICKET_COMMENT_ADDED',
      payload: { tenantId: TENANT, ticketId: 'ticket-1', actorUserId: 'author', comment: { id: 'comment-1', content: 'On its way.', author: 'Ada Author', isInternal: false } },
    });
    const audience = Object.fromEntries(state.sends.map((send) => [send.to, send.ticketAudience]));
    expect(audience).toMatchObject({
      'requester@example.com': 'client',
      'tech@example.com': 'msp',
      'staffwatch@example.com': 'msp',
      'extwatch@example.org': 'client',
    });
    // The marker is a plain string, so it survives the JSON round trip of the retry queue.
    expect(JSON.parse(JSON.stringify(state.sends[0])).ticketAudience).toBe(state.sends[0].ticketAudience);
  });
});
