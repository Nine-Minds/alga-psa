import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { EmailProviderError } from '@alga-psa/types';
import type { SendEmailParams } from '../../../lib/notifications/sendEventEmail';

// A mention email is best-effort: whatever happens to it, the comment event resolves and the
// standard comment emails go out once. Driven through handleTicketEvent over a fake tenantDb
// facade, with only the provider-facing sendEventEmail replaced.

type User = { user_id: string; email: string; user_type: string; first_name: string; last_name: string };

const state = vi.hoisted(() => ({
  sends: [] as SendEmailParams[],
  send: vi.fn<(params: SendEmailParams) => Promise<void>>(),
  enqueue: vi.fn(async (_params: SendEmailParams, _options: { retryAfterMs?: number }) => undefined),
  users: [] as User[],
  ticket: {} as Record<string, unknown>,
  ticketMissingForMentions: false,
  commentMetadata: null as Record<string, unknown> | null,
  seats: [] as Array<Record<string, unknown>>,
  missingSubtypes: new Set<string>(),
  optedOut: [] as Array<{ user_id: string; subtype_id: number }>,
  commentRenders: 0,
}));

const fakeKnex = { raw: (sql: string) => sql } as unknown as Knex;
const MENTION_SUBTYPE_ID = 42;

function rowsFor(table: string, where: Record<string, unknown>, whereIn: Record<string, unknown[]>): unknown[] {
  switch (table) {
    case 'tickets as t':
      return 't.master_ticket_id' in where ? [] : [state.ticket];
    case 'tickets':
      return state.ticketMissingForMentions ? [] : [state.ticket];
    case 'comments as cm':
      return [{ comment_user_id: AUTHOR, comment_author_type: 'internal', comment_user_email: 'author@example.com', comment_metadata: state.commentMetadata }];
    case 'users':
      return state.users.filter((user) => (!where.user_id || user.user_id === where.user_id)
        && (!where.user_type || user.user_type === where.user_type)
        && (!whereIn.user_id || whereIn.user_id.includes(user.user_id)));
    case 'co_managed_seat_assignments as sa':
      return state.seats;
    case 'notification_subtypes':
      return state.missingSubtypes.has(String(where.name)) ? []
        : [{ id: where.name === 'user-mentioned' ? MENTION_SUBTYPE_ID : 1, category_id: 1 }];
    case 'user_notification_preferences':
      return state.optedOut
        .filter((row) => row.subtype_id === where.subtype_id
          && (where.user_id ? row.user_id === where.user_id : whereIn.user_id?.includes(row.user_id)))
        .map((row) => ({ ...row, is_enabled: false }));
    default:
      return [];
  }
}

function makeBuilder(table: string) {
  let where: Record<string, unknown> = {};
  const whereIn: Record<string, unknown[]> = {};
  const rows = () => rowsFor(table, where, whereIn);
  const builder: any = {
    select: () => builder,
    where: (added: unknown, value?: unknown) => {
      if (typeof added === 'string') where = { ...where, [added]: value };
      else if (added && typeof added === 'object') where = { ...where, ...added };
      return builder;
    },
    whereIn: (column: string, values: unknown[]) => { whereIn[column] = values; return builder; },
    whereNot: () => builder,
    whereNull: () => builder,
    andWhere: () => builder,
    orderBy: () => builder,
    limit: () => builder,
    first: () => Promise.resolve(rows()[0]),
    insert: () => Promise.resolve(),
    then: (onOk: (rows: unknown[]) => unknown, onErr?: (error: unknown) => unknown) =>
      Promise.resolve(rows()).then(onOk, onErr),
  };
  return builder;
}

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  tenantDb: () => ({
    table: (table: string) => makeBuilder(table),
    unscoped: (table: string) => makeBuilder(table),
    tenantJoin: () => undefined,
  }),
  resolveEffectiveTimeZone: async () => 'UTC',
  getConnection: async () => fakeKnex,
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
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
  sendEventEmail: state.send,
  resolveEventEmailLocale: vi.fn(async () => 'en'),
}));
vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: { getInstance: () => ({ isReady: () => true, enqueue: state.enqueue }) },
}));
vi.mock('../../../lib/notifications/mentionEmailDelivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/notifications/mentionEmailDelivery')>();
  return {
    ...actual,
    renderMentionComment: (...args: Parameters<typeof actual.renderMentionComment>) => {
      state.commentRenders += 1;
      return actual.renderMentionComment(...args);
    },
  };
});
// The fake DB cannot model authorization; the denial is covered over real rows in
// ticketNotificationRecipientAuthz.integration.test.ts.
vi.mock('../../../lib/notifications/boardNotificationAudience', () => ({
  filterUserIdsWhoCanReadTicket: async (_db: unknown, _tenant: string, _ticket: string, userIds: string[]) => userIds,
  filterRecipientsWhoCanReadTicket: async (_db: unknown, _tenant: string, _ticket: string, recipients: unknown[]) => recipients,
}));
vi.mock('../../../lib/utils/notificationLinkResolver', () => ({
  resolveNotificationLinks: async () => ({ internalUrl: 'https://example.com/msp/tickets/mentioned' }),
}));
vi.mock('@alga-psa/shared/lib/tickets/boardNotificationRules', () => ({
  resolveBoardNotificationAudience: vi.fn(async () => ({
    users: [], addresses: [], emailUsers: [], inAppUsers: [], emailAddresses: [], chatChannels: [],
  })),
}));

const AUTHOR = '10000000-0000-4000-8000-000000000001';
const ASSIGNEE = '10000000-0000-4000-8000-000000000002';
const BOB = '10000000-0000-4000-8000-000000000003';
const CAROL = '10000000-0000-4000-8000-000000000004';
const TICKET = '20000000-0000-4000-8000-000000000001';

const user = (user_id: string, name: string): User =>
  ({ user_id, email: `${name}@example.com`, user_type: 'internal', first_name: name, last_name: 'User' });

let tenantSequence = 0;

function commentEvent(mentioned: string[], options: { isInternal?: boolean; suppressInternalNotifications?: boolean } = {}): any {
  tenantSequence += 1;
  return {
    id: '30000000-0000-4000-8000-000000000001',
    eventType: 'TICKET_COMMENT_ADDED',
    timestamp: '2026-12-21T10:00:00.000Z',
    payload: {
      // The notification gate is cached per tenant, so each event gets its own.
      tenantId: `40000000-0000-4000-8000-${String(tenantSequence).padStart(12, '0')}`,
      ticketId: TICKET,
      userId: AUTHOR,
      suppressInternalNotifications: options.suppressInternalNotifications ?? false,
      comment: {
        id: '50000000-0000-4000-8000-000000000001',
        content: JSON.stringify([{
          type: 'paragraph',
          content: mentioned.map((userId) => ({ type: 'mention', props: { userId } })),
        }]),
        author: 'Author User',
        isInternal: options.isInternal ?? true,
      },
    },
  };
}

const mentionSends = () => state.sends.filter((send) => send.template === 'user-mentioned').map((send) => send.to);
const standardSends = () => state.sends.filter((send) => send.template !== 'user-mentioned').map((send) => send.to);

/** Fails the mention email to one address; every attempt, failed or not, is recorded in `sends`. */
function failMentionTo(address: string, isRetryable: boolean) {
  state.send.mockImplementation(async (params) => {
    state.sends.push(params);
    if (params.template === 'user-mentioned' && params.to === address) {
      throw new EmailProviderError('Provider failure', 'test', 'test', isRetryable, 'TEST', { retryAfterMs: 1200 });
    }
  });
}

describe('mention emails for a new ticket comment', () => {
  let handleTicketEvent: (event: any) => Promise<void>;

  beforeAll(async () => {
    ({ ticketEmailSubscriberTestHarness: { handleTicketEvent } } =
      await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber'));
  });

  beforeEach(() => {
    state.sends = [];
    state.send.mockReset().mockImplementation(async (params) => { state.sends.push(params); });
    state.enqueue.mockClear();
    state.users = [user(AUTHOR, 'author'), user(ASSIGNEE, 'assignee'), user(BOB, 'bob'), user(CAROL, 'carol')];
    state.ticket = {
      ticket_id: TICKET, ticket_number: 'T-42', title: 'Printer is down', attributes: {}, email_metadata: null,
      board_id: 'board-1', board_name: 'Support', client_id: 'client-1', client_name: 'Acme',
      contact_name_id: 'contact-1', contact_name: 'Rosa Klein', contact_email: 'requester@example.com',
      assigned_to: ASSIGNEE, assigned_to_name: 'Assignee User', assigned_to_email: 'assignee@example.com',
    };
    state.ticketMissingForMentions = false;
    state.commentMetadata = null;
    state.seats = [];
    state.missingSubtypes.clear();
    state.optedOut = [];
    state.commentRenders = 0;
  });

  it('resolves, sends the standard emails once and mails the others when one mention email fails for good', async () => {
    failMentionTo('bob@example.com', false);

    await expect(handleTicketEvent(commentEvent([BOB, CAROL], { isInternal: false }))).resolves.toBeUndefined();

    expect(standardSends().sort()).toEqual(['assignee@example.com', 'requester@example.com']);
    expect(mentionSends()).toEqual(['bob@example.com', 'carol@example.com']);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('queues a retryable mention failure and resolves', async () => {
    failMentionTo('bob@example.com', true);

    await expect(handleTicketEvent(commentEvent([BOB]))).resolves.toBeUndefined();

    expect(standardSends()).toEqual(['assignee@example.com']);
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'bob@example.com', template: 'user-mentioned' }), { retryAfterMs: 1200 },
    );
  });

  it('mails a mentioned assignee only the comment email, and a mentioned outsider only the mention', async () => {
    await handleTicketEvent(commentEvent([ASSIGNEE, BOB]));

    expect(state.sends.map((send) => [send.to, send.template])).toEqual([
      ['assignee@example.com', 'ticket-comment-added'],
      ['bob@example.com', 'user-mentioned'],
    ]);
  });

  it('counts a comment email queued for retry as received', async () => {
    state.send.mockImplementation(async (params) => {
      state.sends.push(params);
      if (params.to === 'assignee@example.com') {
        throw new EmailProviderError('Rate limited', 'test', 'test', true, 'RATE_LIMITED');
      }
    });

    await handleTicketEvent(commentEvent([ASSIGNEE]));

    expect(state.enqueue).toHaveBeenCalledOnce();
    expect(mentionSends()).toEqual([]);
  });

  it('counts copied recipients of the comment email as received', async () => {
    state.commentMetadata = { email_recipients: { cc: [{ email: 'Bob@example.com' }], bcc: [{ email: 'carol@example.com' }] } };

    await handleTicketEvent(commentEvent([BOB, CAROL], { isInternal: false }));

    expect(standardSends()).toContain('requester@example.com');
    expect(mentionSends()).toEqual([]);
  });

  it('mails the mention when the assignee switched the comment email off', async () => {
    state.optedOut = [{ user_id: ASSIGNEE, subtype_id: 1 }];

    await handleTicketEvent(commentEvent([ASSIGNEE]));

    expect(standardSends()).toEqual([]);
    expect(mentionSends()).toEqual(['assignee@example.com']);
  });

  it('skips a user who switched mention emails off', async () => {
    state.optedOut = [{ user_id: BOB, subtype_id: MENTION_SUBTYPE_ID }];

    await handleTicketEvent(commentEvent([BOB, CAROL]));

    expect(mentionSends()).toEqual(['carol@example.com']);
  });

  it('does not mail a seat technician outside the audience of an internal comment', async () => {
    state.seats = [{
      user_id: BOB, email: 'bob@example.com', assignment_state: 'active',
      arrangement_id: 'arrangement-1', arrangement_state: 'active', client_id: 'another-client',
    }];

    await handleTicketEvent(commentEvent([BOB, CAROL]));

    expect(mentionSends()).toEqual(['carol@example.com']);
  });

  it('sends nothing for a comment that closes the ticket', async () => {
    state.commentMetadata = { closes_ticket: true };
    await handleTicketEvent(commentEvent([BOB]));
    expect(state.sends).toEqual([]);
  });

  it('honors internal notification suppression', async () => {
    await handleTicketEvent(commentEvent([BOB], { suppressInternalNotifications: true }));
    expect(state.sends).toEqual([]);
  });

  it('does not mail the author who mentions themselves', async () => {
    await handleTicketEvent(commentEvent([AUTHOR, BOB]));
    expect(mentionSends()).toEqual(['bob@example.com']);
  });

  it.each([
    ['the subtype is missing', () => { state.missingSubtypes.add('user-mentioned'); }],
    ['the ticket row is missing', () => { state.ticketMissingForMentions = true; }],
  ])('warns, skips the mention and keeps the standard email when %s', async (_label, arrange) => {
    arrange();
    const warn = vi.spyOn(logger, 'warn');
    try {
      await expect(handleTicketEvent(commentEvent([BOB]))).resolves.toBeUndefined();
      expect(state.sends.map((send) => send.to)).toEqual(['assignee@example.com']);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/mention emails/), expect.anything());
    } finally {
      warn.mockRestore();
    }
  });

  it('mails only the user mentioned by name when the comment also has @everyone', async () => {
    await handleTicketEvent(commentEvent(['@everyone', BOB]));
    expect(mentionSends()).toEqual(['bob@example.com']);
  });

  it('sends no mention email for a comment with only @everyone', async () => {
    await handleTicketEvent(commentEvent(['@everyone']));
    expect(state.sends.map((send) => [send.to, send.template])).toEqual([['assignee@example.com', 'ticket-comment-added']]);
  });

  it('sends eleven mentions five at a time with one comment render', async () => {
    state.users = Array.from({ length: 11 }, (_, index) => user(`user-${index}`, `user-${index}`));
    let active = 0;
    let maximum = 0;
    state.send.mockImplementation(async (params) => {
      state.sends.push(params);
      if (params.template !== 'user-mentioned') return;
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
    });

    await handleTicketEvent(commentEvent(state.users.map((mentioned) => mentioned.user_id)));

    expect(mentionSends()).toHaveLength(11);
    expect(maximum).toBe(5);
    expect(state.commentRenders).toBe(1);
  });
});
