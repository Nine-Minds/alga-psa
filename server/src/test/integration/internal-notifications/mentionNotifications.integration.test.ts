import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

type QueryQueue = Array<any>;
type JoinHelpers = {
  on: (...args: any[]) => JoinHelpers;
  andOn: (...args: any[]) => JoinHelpers;
};

const eventHandlers = new Map<string, Array<{ channel: string; handler: (event: any) => Promise<void> }>>();

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}));

const deliverUserMentionEmailMock = vi.hoisted(() => vi.fn<typeof import(
  '../../../lib/notifications/mentionEmailDelivery'
)['deliverUserMentionEmail']>().mockResolvedValue('sent'));

const lazyMentionRecipientsMock = vi.hoisted(() => vi.fn(
  (_db: unknown, _tenantId: string, _userIds: readonly string[], _ticketId?: string) =>
    async () => ({ subtypeId: 1, forUser: () => null }),
));

vi.mock('../../../lib/notifications/mentionEmailDelivery', () => ({
  deliverUserMentionEmail: deliverUserMentionEmailMock,
  prefetchMentionRecipients: async () => ({ subtypeId: 1, forUser: () => null }),
  lazyMentionRecipients: lazyMentionRecipientsMock,
  renderMentionComment: async () => ({ html: '', text: '', attachments: [] }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  __esModule: true,
  default: loggerMock,
  ...loggerMock
}));

vi.mock('../../../lib/eventBus', () => {
  const subscribe = vi.fn(async (eventType: string, handler: (event: any) => Promise<void>, options?: { channel?: string }) => {
    const channel = options?.channel ?? 'default';
    const handlers = eventHandlers.get(eventType) ?? [];
    handlers.push({ channel, handler });
    eventHandlers.set(eventType, handlers);
  });

  const unsubscribe = vi.fn(async (eventType: string, handler: (event: any) => Promise<void>, options?: { channel?: string }) => {
    const channel = options?.channel ?? 'default';
    const handlers = eventHandlers.get(eventType) ?? [];
    eventHandlers.set(
      eventType,
      handlers.filter(entry => entry.handler !== handler || entry.channel !== channel)
    );
  });

  const publish = vi.fn(async (event: any, options?: { channel?: string }) => {
    const channel = options?.channel ?? 'default';
    const handlers = eventHandlers.get(event.eventType) ?? [];
    for (const entry of handlers) {
      if (entry.channel === channel) {
        await entry.handler({ ...event, id: event.id ?? uuidv4(), timestamp: event.timestamp ?? new Date().toISOString() });
      }
    }
  });

  const reset = () => {
    eventHandlers.clear();
    subscribe.mockClear();
    unsubscribe.mockClear();
    publish.mockClear();
  };

  return {
    getEventBus: () => ({
      subscribe,
      unsubscribe,
      publish,
      __reset: reset,
      __handlers: eventHandlers
    })
  };
});

const createNotificationFromTemplateInternalMock = vi.fn().mockResolvedValue({
  internal_notification_id: 1
});

vi.mock('@alga-psa/notifications/actions', () => ({
  createNotificationFromTemplateInternal: createNotificationFromTemplateInternalMock,
  createNotificationFromTemplateAction: vi.fn(),
  getNotificationsAction: vi.fn(),
  getUnreadCountAction: vi.fn(),
  markAsReadAction: vi.fn(),
  markAllAsReadAction: vi.fn(),
  deleteNotificationAction: vi.fn()
}));

const getConnectionMock = vi.fn();
const createTenantKnexMock = vi.fn();

// Ticket access is not the subject here (see ticketNotificationRecipientAuthz): every candidate may
// read the ticket.
vi.mock('server/src/lib/notifications/boardNotificationAudience', () => ({
  filterUserIdsWhoCanReadTicket: async (_db: any, _tenant: string, _ticketId: string, userIds: string[]) => userIds,
  filterRecipientsWhoCanReadTicket: async (_db: any, _tenant: string, _ticketId: string, recipients: any[]) => recipients,
}));

vi.mock('../../../lib/db/db', () => ({
  getConnection: getConnectionMock
}));

vi.mock('../../../lib/db', () => ({
  createTenantKnex: createTenantKnexMock
}));

vi.mock('../../../lib/utils/notificationLinkResolver', () => ({
  resolveNotificationLinks: vi.fn(async () => ({
    internalUrl: '/internal/ticket/123',
    portalUrl: '/portal/ticket/123'
  }))
}));

vi.mock('server/src/lib/utils/blocknoteUtils', () => ({
  convertBlockNoteToMarkdown: vi.fn((content: string) => content)
}));

function createQueryBuilder(queue: QueryQueue) {
  const builder: any = {};

  builder.select = vi.fn(() => builder);
  builder.leftJoin = vi.fn((_table: string, callback?: (this: JoinHelpers) => void) => {
    if (typeof callback === 'function') {
      const joinHelpers: JoinHelpers = {
        on: vi.fn(() => joinHelpers),
        andOn: vi.fn(() => joinHelpers)
      };
      callback.call(joinHelpers);
    }
    return builder;
  });
  builder.where = vi.fn((arg?: any) => {
    if (typeof arg === 'function') {
      arg.call(builder);
    }
    return builder;
  });
  builder.andWhere = vi.fn((arg?: any) => {
    if (typeof arg === 'function') {
      arg.call(builder);
    }
    return builder;
  });
  builder.whereIn = vi.fn(() => builder);
  builder.whereNotNull = vi.fn(() => builder);
  builder.limit = vi.fn(() => builder);
  builder.offset = vi.fn(() => builder);
  builder.first = vi.fn(async () => queue.shift());
  builder.insert = vi.fn(async () => queue.shift());
  builder.update = vi.fn(async () => queue.shift() ?? 1);
  builder.delete = vi.fn(async () => queue.shift() ?? 1);
  builder.returning = vi.fn(() => builder);
  builder.then = (resolve: (value: any) => any, reject?: (reason: any) => any) =>
    Promise.resolve(queue.shift()).then(resolve, reject);

  return builder;
}

function createConnectionStub(responses: Record<string, any | any[]>) {
  const builders = new Map<string, ReturnType<typeof createQueryBuilder>>();
  const knexStub: any = vi.fn((table: string) => {
    const response = responses[table];
    if (response === undefined) {
      throw new Error(`No stub configured for table "${table}"`);
    }
    if (!builders.has(table)) {
      const queue = Array.isArray(response) ? [...response] : [response];
      builders.set(table, createQueryBuilder(queue));
    }
    return builders.get(table);
  });
  knexStub.raw = vi.fn(() => '');
  return knexStub;
}

let registerInternalNotificationSubscriber: typeof import('../../../lib/eventBus/subscribers/internalNotificationSubscriber').registerInternalNotificationSubscriber;
let unregisterInternalNotificationSubscriber: typeof import('../../../lib/eventBus/subscribers/internalNotificationSubscriber').unregisterInternalNotificationSubscriber;

let eventBus: ReturnType<typeof import('../../../lib/eventBus').getEventBus> & {
  __reset: () => void;
  __handlers: typeof eventHandlers;
};

beforeAll(async () => {
  const subscriberModule = await import('../../../lib/eventBus/subscribers/internalNotificationSubscriber');
  registerInternalNotificationSubscriber = subscriberModule.registerInternalNotificationSubscriber;
  unregisterInternalNotificationSubscriber = subscriberModule.unregisterInternalNotificationSubscriber;

  const eventBusModule = await import('../../../lib/eventBus');
  eventBus = eventBusModule.getEventBus() as typeof eventBus;
});

beforeEach(() => {
  eventBus.__reset();
  createNotificationFromTemplateInternalMock.mockReset().mockResolvedValue({ internal_notification_id: 1 });
  deliverUserMentionEmailMock.mockReset().mockResolvedValue('sent');
  lazyMentionRecipientsMock.mockClear();
  getConnectionMock.mockReset();
});

describe('Mention notifications via TICKET_COMMENT_ADDED', () => {
  it.each([
    { recipient: 'an unassigned user', isAdditionalAgent: false },
    { recipient: 'an additional agent', isAdditionalAgent: true },
  ])('creates an in-app mention for $recipient and excludes the author', async ({ isAdditionalAgent }) => {
    await registerInternalNotificationSubscriber();

    const tenantId = uuidv4();
    const ticketId = uuidv4();
    const commentId = uuidv4();
    const authorId = uuidv4();
    const mentionedUserId = uuidv4();

    const blockNoteContent = JSON.stringify([
      {
        type: 'paragraph',
        content: [
          {
            type: 'mention',
            props: {
              userId: mentionedUserId
            }
          },
          {
            type: 'mention',
            props: {
              userId: authorId
            }
          },
          {
            type: 'text',
            text: ' can you help?'
          }
        ]
      }
    ]);

    const additionalAgents = isAdditionalAgent ? [{ additional_user_id: mentionedUserId }] : [];
    const knexStub = createConnectionStub({
      tickets: [
        {
          ticket_id: ticketId,
          ticket_number: 'T-42',
          title: 'Printer offline',
          assigned_to: null,
          contact_name_id: null
        }
      ],
      ticket_resources: [additionalAgents, additionalAgents],
      users: [
        {
          user_id: authorId,
          first_name: 'Alice',
          last_name: 'Author'
        },
        [
          {
            user_id: mentionedUserId,
            username: 'bob.mentioned',
            display_name: 'Bob Mentioned',
            user_type: 'internal'
          }
        ]
      ]
    });

    getConnectionMock.mockResolvedValue(knexStub);
    createTenantKnexMock.mockResolvedValue({ knex: knexStub, tenant: tenantId });

    const handlers = eventBus.__handlers.get('TICKET_COMMENT_ADDED');
    expect(handlers?.length).toBeGreaterThan(0);
    const handler = handlers![0].handler;

    await handler({
      id: uuidv4(),
      eventType: 'TICKET_COMMENT_ADDED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId,
        ticketId,
        userId: authorId,
        comment: {
          id: commentId,
          content: blockNoteContent,
          isInternal: false,
          author: 'Alice Author'
        }
      }
    });

    const calls = createNotificationFromTemplateInternalMock.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const mentionCall = calls.find(([_db, args]) => args.user_id === mentionedUserId && args.template_name === 'user-mentioned-in-comment');
    expect(mentionCall).toBeDefined();

    const authorCall = calls.find(([_db, args]) => args.user_id === authorId);
    expect(authorCall).toBeUndefined();

    expect(deliverUserMentionEmailMock).not.toHaveBeenCalled();

    await unregisterInternalNotificationSubscriber();
  });

  it('propagates in-app mention failures for transactional retry', async () => {
    const { internalNotificationSubscriberTestHarness } = await import('../../../lib/eventBus/subscribers/internalNotificationSubscriber');
    const tenantId = uuidv4();
    const ticketId = uuidv4();
    const authorId = uuidv4();
    const mentionedUserId = uuidv4();
    const db = createConnectionStub({
      tickets: [{ ticket_id: ticketId, ticket_number: 'T-42', title: 'Printer offline', assigned_to: null }],
      users: [
        { user_id: authorId, first_name: 'Alice', last_name: 'Author' },
        [{ user_id: mentionedUserId, user_type: 'internal' }],
      ],
    });
    createNotificationFromTemplateInternalMock.mockRejectedValueOnce(new Error('notification insert failed'));

    await expect(internalNotificationSubscriberTestHarness.handleTicketCommentAdded({
      id: uuidv4(),
      eventType: 'TICKET_COMMENT_ADDED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId,
        ticketId,
        userId: authorId,
        comment: {
          id: uuidv4(),
          content: JSON.stringify([{ type: 'paragraph', content: [{ type: 'mention', props: { userId: mentionedUserId } }] }]),
          isInternal: false,
          author: 'Alice Author',
        },
      },
    }, { db, propagateErrors: true })).rejects.toThrow('notification insert failed');
    expect(deliverUserMentionEmailMock).not.toHaveBeenCalled();
  });

  it('emails only newly added ticket mentions with the ticket board context', async () => {
    const { internalNotificationSubscriberTestHarness } = await import('../../../lib/eventBus/subscribers/internalNotificationSubscriber');
    const tenantId = uuidv4();
    const ticketId = uuidv4();
    const boardId = uuidv4();
    const authorId = uuidv4();
    const previousUserId = uuidv4();
    const newUserId = uuidv4();
    const mentionContent = (userIds: string[]) => JSON.stringify([{
      type: 'paragraph',
      content: userIds.map(userId => ({ type: 'mention', props: { userId } })),
    }]);
    const db = createConnectionStub({
      tickets: [{ ticket_id: ticketId, ticket_number: 'T-42', title: 'Printer offline', board_id: boardId }],
      users: [
        { user_id: authorId, first_name: 'Alice', last_name: 'Author' },
        [{ user_id: newUserId, user_type: 'internal' }],
      ],
    });

    await internalNotificationSubscriberTestHarness.handleTicketCommentUpdated({
      id: uuidv4(),
      eventType: 'TICKET_COMMENT_UPDATED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId,
        ticketId,
        userId: authorId,
        oldComment: { id: uuidv4(), content: mentionContent([previousUserId]), isInternal: false, author: 'Alice Author' },
        newComment: { id: uuidv4(), content: mentionContent([previousUserId, newUserId]), isInternal: false, author: 'Alice Author' },
      },
    }, { db, propagateErrors: true });

    expect(createNotificationFromTemplateInternalMock).toHaveBeenCalledTimes(1);
    expect(createNotificationFromTemplateInternalMock).toHaveBeenCalledWith(
      db, expect.objectContaining({ user_id: newUserId }),
    );
    expect(deliverUserMentionEmailMock).toHaveBeenCalledTimes(1);
    expect(deliverUserMentionEmailMock).toHaveBeenCalledWith(
      db, tenantId, newUserId, expect.objectContaining({ boardId }), expect.objectContaining({ forUser: expect.any(Function) }),
    );
  });

  it.each(['new ticket comment', 'edited ticket comment', 'document'] as const)(
    'notifies everyone in-app for @everyone in a %s and leaves only the named user to email', async (source) => {
      const { internalNotificationSubscriberTestHarness: harness } = await import('../../../lib/eventBus/subscribers/internalNotificationSubscriber');
      const [tenantId, entityId, authorId, namedUserId, otherUserId] = Array.from({ length: 5 }, () => uuidv4());
      const content = JSON.stringify([{
        type: 'paragraph',
        content: [namedUserId, '@everyone'].map(userId => ({ type: 'mention', props: { userId } })),
      }]);
      const db = createConnectionStub({
        tickets: [{ ticket_id: entityId, ticket_number: 'T-42', title: 'Printer offline', assigned_to: null }],
        ticket_resources: [[], []],
        documents: [{ document_id: entityId, document_name: 'Runbook' }],
        users: [
          { user_id: authorId, first_name: 'Alice', last_name: 'Author' },
          [authorId, namedUserId, otherUserId].map(user_id => ({ user_id })),
          [namedUserId, otherUserId].map(user_id => ({ user_id, user_type: 'internal' })),
        ],
      });
      getConnectionMock.mockResolvedValue(db);
      const envelope = { id: uuidv4(), timestamp: new Date().toISOString() };
      const comment = { id: uuidv4(), content, isInternal: true, author: 'Alice Author' };

      if (source === 'new ticket comment') {
        await harness.handleTicketCommentAdded({
          ...envelope, eventType: 'TICKET_COMMENT_ADDED',
          payload: { tenantId, ticketId: entityId, userId: authorId, comment },
        }, { db, propagateErrors: true });
      } else if (source === 'edited ticket comment') {
        await harness.handleTicketCommentUpdated({
          ...envelope, eventType: 'TICKET_COMMENT_UPDATED',
          payload: { tenantId, ticketId: entityId, userId: authorId, oldComment: { ...comment, content: '[]' }, newComment: comment },
        }, { db, propagateErrors: true });
      } else {
        await harness.handleInternalNotificationEvent({
          ...envelope, eventType: 'USER_MENTIONED_IN_DOCUMENT',
          payload: { tenantId, documentId: entityId, documentName: 'Runbook', userId: authorId, content },
        });
      }

      expect(createNotificationFromTemplateInternalMock.mock.calls.map(([, request]) => request.user_id))
        .toEqual([namedUserId, otherUserId]);
      if (source === 'new ticket comment') {
        expect(lazyMentionRecipientsMock).not.toHaveBeenCalled();
      } else {
        expect(lazyMentionRecipientsMock).toHaveBeenCalledOnce();
        expect(lazyMentionRecipientsMock.mock.calls[0][2]).toEqual([namedUserId]);
      }
    });

  it('does not notify client portal contact for internal comments', async () => {
    await registerInternalNotificationSubscriber();

    const tenantId = uuidv4();
    const ticketId = uuidv4();
    const commentId = uuidv4();
    const authorId = uuidv4();
    const contactUserId = uuidv4();

    const blockNoteContent = JSON.stringify([
      {
        type: 'paragraph',
        content: [
          {
            type: 'mention',
            props: {
              userId: contactUserId
            }
          }
        ]
      }
    ]);

    const knexStub = createConnectionStub({
      tickets: [
        {
          ticket_id: ticketId,
          ticket_number: 'T-100',
          title: 'VPN Issue',
          assigned_to: null,
          contact_name_id: 'contact-1'
        }
      ],
      users: [
        {
          user_id: authorId,
          first_name: 'Alex',
          last_name: 'Admin'
        },
        [
          {
            user_id: contactUserId,
            username: 'client.user',
            display_name: 'Client User',
            user_type: 'client'
          }
        ],
        null // Contact lookup should resolve to null because comment is internal
      ]
    });

    getConnectionMock.mockResolvedValue(knexStub);
    createTenantKnexMock.mockResolvedValue({ knex: knexStub, tenant: tenantId });

    const handlers = eventBus.__handlers.get('TICKET_COMMENT_ADDED');
    const handler = handlers![0].handler;

    await handler({
      id: uuidv4(),
      eventType: 'TICKET_COMMENT_ADDED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId,
        ticketId,
        userId: authorId,
        comment: {
          id: commentId,
          content: blockNoteContent,
          isInternal: true,
          author: 'Alex Admin'
        }
      }
    });

    const calls = createNotificationFromTemplateInternalMock.mock.calls;
    const clientPortalCall = calls.find(([_db, args]) => args.template_name === 'ticket-comment-added-client');
    expect(clientPortalCall).toBeUndefined();

    await unregisterInternalNotificationSubscriber();
  });
});
