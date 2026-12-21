import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { ticketStatusChangedEventPayloadSchema } from '@alga-psa/event-schemas/schemas/domain/ticketEventSchemas';
import type { SendEmailParams } from '../../../lib/notifications/sendEventEmail';

type TestRecipient = {
  kind: 'msp_user' | 'customer_user' | 'requester_contact' | 'team';
  principalId: string;
  email?: string;
  redactedFields?: readonly string[];
};
type TestCoManagedStep = {
  plan: {
    audience: 'requester' | 'shared_it' | 'organization_private';
    sponsorRecipients: TestRecipient[];
    threadId: string | null;
    relationshipId: string;
    replyTokenMetadata: Record<string, unknown>;
  };
};

// One action, one customer email: a customer-visible comment that carries a
// non-closing status change must reach the contact as the comment email only
// (with the NEW status on its meta line), and the paired TICKET_UPDATED must
// not become a second "Ticket Updated" for them — while an internal note's
// paired status change still obeys the "Don't notify the customer" checkbox,
// and internal recipients keep every change in the batch.
//
// Driven over a fake tenantDb facade (same shape as
// ticketEmailSubscriber.closedDetails.test.ts) so the behaviour is proven by
// running the handlers rather than by grepping their source.

const state = vi.hoisted(() => ({
  sends: [] as any[],
  alerts: [] as any[],
  ticket: {} as Record<string, unknown>,
  commentRow: null as Record<string, unknown> | null,
  users: [] as Array<Record<string, unknown>>,
  // The ticket's resolution comment, as the close handler reads it from the rows.
  resolutionRow: null as Record<string, unknown> | null,
  contactGroupRecipients: [] as Array<{ contact_name_id: string; full_name: string; email: string }>,
  coManagedStep: null as TestCoManagedStep | null,
  // Tenant notification settings: the subtype ids switched off for the tenant.
  disabledSubtypeIds: [] as number[],
}));

const fakeKnex = { raw: (sql: string) => sql } as unknown as Knex;

/** One id per notification subtype, so one can be switched off on its own. */
const SUBTYPE_IDS: Record<string, number> = {
  'Ticket Comment Added': 10,
  'Ticket Comment Added Client': 11,
  'Ticket Updated': 20,
  'Ticket Updated Client': 21,
};

function rowsFor(table: string, criteria: Record<string, unknown>): unknown[] {
  if (table === 'tickets as t') {
    return 't.master_ticket_id' in criteria ? [] : [state.ticket];
  }
  if (table === 'comments as cm') {
    return state.commentRow ? [state.commentRow] : [];
  }
  if (table === 'comments') {
    return state.resolutionRow ? [state.resolutionRow] : [];
  }
  if (table === 'users') {
    const userId = criteria.user_id;
    return state.users.filter((user) => (!userId || user.user_id === userId)
      && (!criteria.user_type || user.user_type === criteria.user_type));
  }
  if (table === 'notification_subtypes') {
    return [{ id: SUBTYPE_IDS[String(criteria.name ?? '')] ?? 1, category_id: 1 }];
  }
  if (table === 'tenant_notification_subtype_settings') {
    return state.disabledSubtypeIds.includes(Number(criteria.subtype_id))
      ? [{ subtype_id: criteria.subtype_id, is_enabled: false }]
      : [];
  }
  return [];
}

function makeBuilder(table: string) {
  let criteria: Record<string, unknown> = {};
  const whereInFilters: Array<{ column: string; values: unknown[] }> = [];
  const rows = () => rowsFor(table, criteria).filter((row) =>
    whereInFilters.every(({ column, values }) => {
      if (!/^[\w.]+$/.test(column)) return true;
      return values.includes((row as Record<string, unknown>)[column.split('.').pop()!]);
    })
  );
  const builder: any = {
    select: () => builder,
    where: (added: unknown) => {
      if (added && typeof added === 'object') criteria = { ...criteria, ...(added as object) };
      return builder;
    },
    whereIn: (column: string, values: unknown[]) => {
      whereInFilters.push({ column, values });
      return builder;
    },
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
  // The zone resolver lives inside @alga-psa/db and reads through the package's own tenantDb,
  // which the override above cannot reach; these doubles have no profile or tenant zone.
  resolveEffectiveTimeZone: async () => 'UTC',
  getConnection: async () => fakeKnex,
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('@alga-psa/auth/lib/commercialAccess', () => ({
  assertCommercialReadPermission: vi.fn(async () => undefined),
}));
vi.mock('../../../lib/utils/notificationLinkResolver', () => ({
  resolveNotificationLinks: vi.fn(async () => ({
    internalUrl: '/msp/tickets/ticket-1',
    portalUrl: '/client-portal/tickets/ticket-1',
  })),
}));
vi.mock('../../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db/db')>()),
  getConnection: async () => fakeKnex,
}));
vi.mock('../../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('../../../lib/notifications/sendEventEmail', () => ({
  sendEventEmail: vi.fn(async (params: SendEmailParams) => {
    state.sends.push(params);
    return true;
  }),
  resolveEventEmailLocale: vi.fn(async () => 'en'),
}));
vi.mock('../../../lib/notifications/NotificationAccumulator', () => ({
  NotificationAccumulator: { getInstance: () => ({ isReady: () => false }) },
}));
vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: {
    getInstance: () => ({ isReady: () => false, enqueue: vi.fn() }),
  },
}));

vi.mock('@alga-psa/notifications/actions', () => ({
  createNotificationFromTemplateInternal: vi.fn(async (_db: unknown, params: unknown) => {
    state.alerts.push(params);
  }),
}));
vi.mock('@alga-psa/shared/lib/tickets/boardNotificationRules', () => {
  const boardAgent = { userId: 'board-agent', email: 'board-agent@example.com', displayName: 'Board Agent' };
  const boardAddress = { email: 'board-list@example.com' };
  return {
    resolveBoardNotificationAudience: vi.fn(async () => ({
      users: [boardAgent],
      addresses: [boardAddress],
      emailUsers: [boardAgent],
      inAppUsers: [boardAgent],
      emailAddresses: [boardAddress],
      chatChannels: [],
    })),
  };
});
vi.mock('@alga-psa/shared/lib/tickets/ticketAssignees', () => ({
  getAllTicketAssignees: vi.fn(async () => ['user-agent']),
}));
vi.mock('../../../lib/notifications/boardNotificationAudience', () => ({
  filterRecipientsWhoCanReadTicket: async (_db: unknown, _tenant: string, _ticket: string, recipients: unknown[]) => recipients,
}));
vi.mock('@shared/models/contactGroups', () => ({
  resolveActiveContactGroupRecipients: async () => state.contactGroupRecipients,
}));
vi.mock('../../../lib/notifications/coManagedCommentDelivery', () => ({
  resolveCoManagedCommentStep: async () => state.coManagedStep,
  audienceRecipients: (
    step: TestCoManagedStep,
    local: { requester: TestRecipient | null; customerUsers: TestRecipient[] },
  ): TestRecipient[] => {
    const sponsor = step.plan.sponsorRecipients ?? [];
    if (step.plan.audience === 'requester') {
      return [...(local.requester ? [local.requester] : []), ...local.customerUsers, ...sponsor];
    }
    if (step.plan.audience === 'shared_it') return [...local.customerUsers, ...sponsor];
    if (step.plan.audience === 'organization_private') return [...local.customerUsers];
    return [];
  },
  coManagedSendFields: (_step: TestCoManagedStep, _kind: string, sourceId: string, recipient: TestRecipient) => ({
    delivery: {
      ledger: 'co-managed',
      key: { delivery_kind: 'ticket_comment_email', source_id: sourceId, recipient: recipient.email ?? recipient.principalId },
    },
    conversationToken: 'co-managed-token',
    tokenMetadata: {},
  }),
}));

let handleStatusEmail: (event: any) => Promise<void>;
let handleStatusAlert: (event: any, opts?: any) => Promise<void>;
let handleTicketUpdated: (event: any) => Promise<void>;
let handleTicketCommentAdded: (event: any) => Promise<void>;
let handleTicketClosed: (event: any) => Promise<void>;
let handleAccumulatedTicketUpdates: (notification: any) => Promise<void>;

// Portal link building validates the tenant is a UUID.
const TENANT = '33333333-3333-4333-8333-333333333333';
const AGENT = 'user-agent';
/** A comment id travels into a uuid column, so the pairing payload carries real uuids. */
const RESOLUTION_COMMENT_ID = '44444444-4444-4444-8444-444444444441';
const WAITING_STATUS = 'Waiting on Customer';

function ticketRow(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: 'ticket-1',
    ticket_number: 4242,
    title: 'Printer is down',
    attributes: {},
    email_metadata: null,
    board_id: 'board-1',
    board_name: 'Support',
    client_id: 'client-1',
    client_name: 'Acme',
    contact_name_id: 'contact-1',
    contact_name: 'Rosa Klein',
    contact_email: 'requester@example.com',
    contact_phone: null,
    assigned_to: AGENT,
    assigned_to_name: 'Jane Smith',
    assigned_to_email: 'tech@example.com',
    priority_name: 'High',
    // The status the comment's own transaction has already written.
    status_name: WAITING_STATUS,
    ...overrides,
  };
}

/**
 * One accumulated TICKET_UPDATED event, as the accumulator hands it over.
 * `contactNotificationCarriedByComment` is what a customer-visible comment's
 * paired status change sets; the plain flag on its own is the "Don't notify
 * the customer" checkbox of an internal note.
 */
function updateEvent(
  changes: Record<string, { old?: unknown; new?: unknown }>,
  suppressContactNotifications: boolean,
  options: { carriedByComment?: boolean; tenantId?: string; userId?: string } = {},
) {
  const actor = options.userId ?? AGENT;
  return {
    timestamp: '2026-12-01T10:00:00.000Z',
    userId: actor,
    eventType: 'TICKET_UPDATED',
    payload: {
      tenantId: options.tenantId ?? TENANT,
      ticketId: 'ticket-1',
      userId: actor,
      changes,
      suppressContactNotifications,
      ...(options.carriedByComment ? { contactNotificationCarriedByComment: true } : {}),
      suppressInternalNotifications: false,
    },
  };
}

function accumulated(
  events: ReturnType<typeof updateEvent>[],
  ticketId = 'ticket-1',
  tenantId = TENANT,
) {
  return {
    tenantId,
    ticketId,
    eventType: 'TICKET_UPDATED',
    accumulatedEvents: events,
  };
}

const contactSends = () => state.sends.filter((send) => send.to === 'requester@example.com');
const groupSends = () => state.sends.filter((send) => send.to === 'group@example.com');
const internalSends = () => state.sends.filter((send) => send.to === 'tech@example.com');

describe('a comment paired with a status change sends the customer one email', () => {
  beforeAll(async () => {
    ({
      ticketEmailSubscriberTestHarness: { handleTicketUpdated, handleTicketCommentAdded, handleTicketClosed, handleAccumulatedTicketUpdates, handleTicketStatusChanged: handleStatusEmail },
    } = await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber'));
    ({ internalNotificationSubscriberTestHarness: { handleTicketStatusChanged: handleStatusAlert } } =
      await import('../../../lib/eventBus/subscribers/internalNotificationSubscriber'));
  });

  it('does not send accumulated updates to the contact group when every change is suppressed', async () => {
    state.ticket = ticketRow({ contact_group_id: 'group-1' });
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];

    await handleAccumulatedTicketUpdates(accumulated([
      updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true, { carriedByComment: true }),
    ]));

    expect(groupSends()).toEqual([]);
    expect(internalSends()).toHaveLength(1);
  });

  beforeEach(() => {
    state.sends.length = 0;
    state.alerts.length = 0;
    state.disabledSubtypeIds = [];
    state.contactGroupRecipients = [];
    state.coManagedStep = null;
    state.ticket = ticketRow();
    state.commentRow = {
      comment_user_id: AGENT,
      comment_author_type: 'internal',
      comment_metadata: null,
      comment_contact_id: null,
      comment_user_email: 'tech@example.com',
      comment_contact_email: null,
    };
    state.users = [{ user_id: AGENT, first_name: 'Jane', last_name: 'Smith', user_type: 'internal', email: 'tech@example.com' }];
    state.resolutionRow = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the contact exactly one comment email, whose status line is the new status', async () => {
    await handleTicketCommentAdded({
      id: 'event-comment',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT,
        ticketId: 'ticket-1',
        actorUserId: AGENT,
        comment: {
          id: 'comment-1',
          content: 'Could you confirm the printer is back online?',
          author: 'Jane Smith',
          isInternal: false,
        },
      },
    });

    await handleAccumulatedTicketUpdates(accumulated([
      updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true, { carriedByComment: true }),
    ]));

    const toContact = contactSends();
    expect(toContact).toHaveLength(1);
    // Contact-addressed copies render under the client template variant.
    expect(toContact[0].template).toBe('ticket-comment-added-client');
    expect(toContact[0].subject).toBe('New Comment on Ticket: Printer is down');
    // The status write committed on the comment's own transaction, so the
    // (uncached) ticket read behind this email already carries it.
    expect(toContact[0].context.ticket.metaLine).toBe(`Ticket #4242 · High Priority · ${WAITING_STATUS}`);
    expect(toContact[0].context.ticket.status).toBe(WAITING_STATUS);
    expect(internalSends().filter((send) => send.template === 'ticket-updated')).toHaveLength(1);
  });

  it('deduplicates a group member who is also an explicit Cc when there is no primary email', async () => {
    state.ticket = ticketRow({
      contact_group_id: 'group-1',
      contact_email: null,
      client_email: null,
    });
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];
    state.commentRow!.comment_metadata = {
      email_recipients: { cc: [{ email: 'group@example.com' }] },
    };

    await handleTicketCommentAdded({
      id: 'group-cc-comment',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT,
        ticketId: 'ticket-1',
        actorUserId: AGENT,
        comment: { id: 'comment-1', content: 'Please confirm.', author: 'Jane Smith', isInternal: false },
      },
    });

    expect(groupSends()).toHaveLength(1);
  });

  it('includes contact-group members in co-managed requester-audience comment delivery', async () => {
    state.ticket = ticketRow({ contact_group_id: 'group-1' });
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];
    state.coManagedStep = {
      plan: {
        audience: 'requester',
        sponsorRecipients: [],
        threadId: 'thread-1',
        relationshipId: 'relationship-1',
        replyTokenMetadata: {},
      },
    };

    await handleTicketCommentAdded({
      id: 'co-managed-group-comment',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT,
        ticketId: 'ticket-1',
        actorUserId: AGENT,
        comment: { id: 'comment-1', content: 'Please confirm.', author: 'Jane Smith', isInternal: false },
      },
    });

    expect(groupSends()).toEqual([
      expect.objectContaining({
        contactId: 'group-contact',
        template: 'ticket-comment-added-client',
        delivery: expect.objectContaining({ ledger: 'co-managed' }),
      }),
    ]);
  });

  it('does not add contact-group members to a co-managed shared-it comment audience', async () => {
    state.ticket = ticketRow({ contact_group_id: 'group-1' });
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];
    state.coManagedStep = {
      plan: {
        audience: 'shared_it',
        sponsorRecipients: [],
        threadId: 'thread-1',
        relationshipId: 'relationship-1',
        replyTokenMetadata: {},
      },
    };

    await handleTicketCommentAdded({
      id: 'co-managed-shared-it-comment',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT,
        ticketId: 'ticket-1',
        actorUserId: AGENT,
        comment: { id: 'comment-1', content: 'Internal shared update.', author: 'Jane Smith', isInternal: false },
      },
    });

    expect(groupSends()).toEqual([]);
  });

  it.each([false, true])('suppresses a public reply and its paired status without fallback (internal=%s)', async (suppressInternalNotifications) => {
    await handleTicketCommentAdded({
      id: 'event-silent-comment',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT, ticketId: 'ticket-1', actorUserId: AGENT,
        suppressContactNotifications: true,
        suppressInternalNotifications,
        comment: { id: 'comment-1', content: 'Silent reply', author: 'Jane Smith', isInternal: false },
      },
    });
    const statusEvent = updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true);
    statusEvent.payload.suppressInternalNotifications = suppressInternalNotifications;
    await handleAccumulatedTicketUpdates(accumulated([statusEvent]));

    expect(contactSends()).toHaveLength(0);
    expect(internalSends().filter((send) => send.template === 'ticket-updated')).toHaveLength(suppressInternalNotifications ? 0 : 1);
    if (suppressInternalNotifications) expect(internalSends()).toHaveLength(0);
  });

  describe.each(['cc', 'bcc', 'mixed'] as const)('explicit %s recipients', (recipientList) => {
    it.each([
      [false, false], [true, false], [true, true],
    ])('honors customer=%s and internal=%s suppression in headers and fallback', async (suppressContactNotifications, suppressInternalNotifications) => {
      const customer = { email: 'copied-customer@example.com', contact_id: 'contact-2' };
      const staff = { email: 'copied-staff@example.com', user_id: 'staff-2' };
      const portalUser = { email: 'portal-user@example.com', user_id: 'portal-2' };
      state.users.push(
        { user_id: 'staff-2', user_type: 'internal', email: staff.email },
        { user_id: 'portal-2', user_type: 'client', email: portalUser.email },
      );
      state.commentRow!.comment_metadata = {
        email_recipients: {
          cc: recipientList === 'bcc' ? [] : recipientList === 'mixed' ? [customer] : [customer, staff, portalUser],
          bcc: recipientList === 'cc' ? [] : recipientList === 'mixed' ? [staff, portalUser] : [customer, staff, portalUser],
        },
      };
      await handleTicketCommentAdded({
        id: 'explicit-comment', eventType: 'TICKET_COMMENT_ADDED',
        payload: {
          tenantId: TENANT, ticketId: 'ticket-1', actorUserId: AGENT,
          suppressContactNotifications, suppressInternalNotifications,
          comment: { id: 'comment-1', content: 'Please confirm.', author: 'Jane Smith', isInternal: false },
        },
      });
      const pairedStatus = updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true);
      pairedStatus.payload.suppressInternalNotifications = suppressInternalNotifications;
      await handleAccumulatedTicketUpdates(accumulated([pairedStatus]));

      const delivered = state.sends.flatMap((send) => [send.to, ...(send.cc ?? []).map((r: any) => r.email), ...(send.bcc ?? []).map((r: any) => r.email)]);
      for (const email of ['requester@example.com', customer.email, portalUser.email]) {
        expect(delivered.filter((address) => address === email)).toHaveLength(suppressContactNotifications ? 0 : 1);
      }
      expect(delivered.filter((address) => address === staff.email)).toHaveLength(suppressInternalNotifications ? 0 : 1);
      if (suppressContactNotifications && suppressInternalNotifications) expect(state.sends).toEqual([]);
      if (!suppressContactNotifications) {
        expect(contactSends()).toHaveLength(1);
        expect(contactSends()[0].context.ticket.metaLine).toContain(WAITING_STATUS);
      }
    });
  });

  it('does not send the contact a "Ticket Updated" for the status change that rode with it', async () => {
    await handleAccumulatedTicketUpdates(
      accumulated([
        updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true, { carriedByComment: true }),
      ]),
    );

    expect(contactSends()).toEqual([]);
    expect(state.sends.some((send) => send.template.startsWith('ticket-updated') && send.to === 'requester@example.com')).toBe(false);
    // The agent's own copy of the status change is untouched.
    const toAgent = internalSends();
    expect(toAgent).toHaveLength(1);
    expect(toAgent[0].template).toBe('ticket-updated');
    expect(toAgent[0].context.ticket.changeItems).toHaveLength(1);
  });

  it('still lists an unrelated loud change for the contact, without the paired status change', async () => {
    state.users.push({
      user_id: 'user-other',
      first_name: 'Bob',
      last_name: 'Loud',
      user_type: 'internal',
      email: 'bob@example.com',
    });
    state.ticket = ticketRow({ contact_group_id: 'group-1' });
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];
    await handleAccumulatedTicketUpdates(
      accumulated([
        updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true, { carriedByComment: true }),
        updateEvent({ title: { old: 'Printer is down', new: 'Printer is down on floor 3' } }, false, { userId: 'user-other' }),
      ], 'ticket-mixed'),
    );

    const toContact = contactSends();
    expect(toContact).toHaveLength(1);
    expect(toContact[0].template).toBe('ticket-updated-client');
    // Only the loud change, and the subject counts only what it shows.
    expect(toContact[0].context.ticket.changeItems.map((item: { label: string }) => item.label)).toEqual(['Title']);
    expect(toContact[0].subject).toBe('Ticket Updated: Printer is down');
    expect(toContact[0].context.ticket.updateCount).toBe(1);
    expect(groupSends()).toHaveLength(1);
    expect(groupSends()[0].context.ticket.changeItems.map((item: { label: string }) => item.label)).toEqual(['Title']);
    expect(groupSends()[0].context.ticket.updatedBy).toBe('Bob Loud');
    expect(groupSends()[0].subject).toBe('Ticket Updated: Printer is down');

    // Internal recipients still see the whole batch.
    const toAgent = internalSends();
    expect(toAgent).toHaveLength(1);
    expect(toAgent[0].context.ticket.changeItems).toHaveLength(2);
    expect(toAgent[0].context.ticket.updateCount).toBe(2);
    expect(toAgent[0].subject).toBe('Ticket Updated: Printer is down (2 updates)');
  });

  it('names only the agents whose changes the contact can see in "Updated by"', async () => {
    // Two agents in one accumulation window: Jane's status change rode with her
    // customer reply (so the contact never hears about it), Bob renamed the
    // ticket loudly. The contact's copy lists Title only, so its byline must
    // read Bob alone — naming Jane there tells the customer she did something
    // the email does not show.
    const OTHER_AGENT = 'user-other';
    state.users.push({
      user_id: OTHER_AGENT,
      first_name: 'Bob',
      last_name: 'Loud',
      user_type: 'internal',
      email: 'bob@example.com',
    });

    await handleAccumulatedTicketUpdates(
      accumulated([
        updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true, { carriedByComment: true }),
        updateEvent(
          { title: { old: 'Printer is down', new: 'Printer is down on floor 3' } },
          false,
          { userId: OTHER_AGENT },
        ),
      ], 'ticket-two-agents'),
    );

    const toContact = contactSends();
    expect(toContact).toHaveLength(1);
    expect(toContact[0].context.ticket.changeItems.map((item: { label: string }) => item.label)).toEqual(['Title']);
    expect(toContact[0].context.ticket.updatedBy).toBe('Bob Loud');

    // Internal recipients see both changes, so both names belong in theirs.
    const toAgent = internalSends();
    expect(toAgent).toHaveLength(1);
    expect(toAgent[0].context.ticket.updatedBy).toBe('Jane Smith, Bob Loud');
  });

  // An internal note sends the customer no comment email, so the checkbox from
  // the composer governs the status-change email exactly as it does from the
  // ticket info panel.
  it('internal note + unticked checkbox still sends the customer "Ticket Updated"', async () => {
    await handleAccumulatedTicketUpdates(
      accumulated([updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, false)], 'ticket-internal-loud'),
    );

    const toContact = contactSends();
    expect(toContact).toHaveLength(1);
    expect(toContact[0].template).toBe('ticket-updated-client');
    expect(internalSends()).toHaveLength(1);
  });

  it('internal note + ticked checkbox sends the customer nothing', async () => {
    await handleAccumulatedTicketUpdates(
      accumulated([updateEvent({ status_id: { old: 'status-open', new: 'status-waiting' } }, true)], 'ticket-internal-silent'),
    );

    expect(contactSends()).toEqual([]);
    expect(internalSends()).toHaveLength(1);
  });

  // Expire the actual gate cache between comment delivery and the update flush.
  // Neither direction of a settings change may reinterpret the paired event.
  it.each([true, false])(
    'keeps the update suppressed when comment emails start enabled=%s and settings change before flush',
    async (initiallyEnabled) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
      const tenantId = initiallyEnabled
        ? '44444444-4444-4444-8444-444444444444'
        : '55555555-5555-4555-8555-555555555555';
      state.disabledSubtypeIds = initiallyEnabled ? [] : [SUBTYPE_IDS['Ticket Comment Added Client']];
      await handleTicketCommentAdded({
        id: `comment-settings-${initiallyEnabled}`,
        eventType: 'TICKET_COMMENT_ADDED',
        payload: {
          tenantId,
          ticketId: 'ticket-1',
          actorUserId: AGENT,
          comment: { id: 'comment-1', content: 'Please confirm.', author: 'Jane Smith', isInternal: false },
        },
      });
      expect(contactSends()).toHaveLength(initiallyEnabled ? 1 : 0);
      if (initiallyEnabled) {
        expect(contactSends()[0].template).toBe('ticket-comment-added-client');
        expect(contactSends()[0].context.ticket.metaLine).toContain(WAITING_STATUS);
      }

      state.disabledSubtypeIds = initiallyEnabled ? [SUBTYPE_IDS['Ticket Comment Added Client']] : [];
      vi.setSystemTime(new Date('2026-12-02T10:00:31Z'));
      const pairedUpdate = updateEvent(
        { status_id: { old: 'status-open', new: 'status-waiting' } }, true,
        { carriedByComment: true, tenantId },
      );
      await handleAccumulatedTicketUpdates(accumulated([pairedUpdate], 'ticket-1', tenantId));
      expect(contactSends()).toHaveLength(initiallyEnabled ? 1 : 0);
      expect(internalSends().some((send) => send.template === 'ticket-updated')).toBe(true);

      // An unrelated change still notifies and lists only its own changes, even
      // when the comment subtype has just been disabled.
      state.sends.length = 0;
      await handleAccumulatedTicketUpdates(accumulated([
        pairedUpdate,
        updateEvent({ title: { old: 'Printer is down', new: 'Printer on floor 3' } }, false, { tenantId }),
      ], 'ticket-1', tenantId));
      expect(contactSends()).toHaveLength(1);
      expect(contactSends()[0].context.ticket.changeItems.map((item: { label: string }) => item.label)).toEqual(['Title']);
      expect(internalSends()[0].context.ticket.changeItems).toHaveLength(2);
    },
  );

  it.each(['accumulated', 'immediate'])('never falls back to Ticket Updated with disabled comment emails (%s)', async (delivery) => {
    const tenantId = delivery === 'accumulated'
      ? '66666666-6666-4666-8666-666666666666'
      : '77777777-7777-4777-8777-777777777777';
    state.disabledSubtypeIds = [SUBTYPE_IDS['Ticket Comment Added Client']];
    const pairedUpdate = updateEvent(
      { status_id: { old: 'status-open', new: 'status-waiting' } }, true,
      { carriedByComment: true, tenantId },
    );
    if (delivery === 'accumulated') {
      await handleAccumulatedTicketUpdates(accumulated([pairedUpdate], 'ticket-1', tenantId));
    } else {
      await handleTicketUpdated({ id: 'immediate-update', ...pairedUpdate });
    }
    expect(contactSends()).toEqual([]);
    expect(internalSends()).toHaveLength(1);
  });

  // The resolution that closes the ticket has its own comment email suppressed, so the close
  // email is the only message that can carry its files: every copy of it must declare which
  // comment it quotes, or nobody gets the attachments the resolution was written with.
  it('carries the suppressed resolution as the quoted comment of every close email', async () => {
    const resolutionNote = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Replaced the fuser unit.' }] }]);
    state.commentRow!.comment_metadata = { closes_ticket: true };
    await handleTicketCommentAdded({
      id: 'event-resolution-comment',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT, ticketId: 'ticket-1', actorUserId: AGENT,
        comment: { id: RESOLUTION_COMMENT_ID, content: resolutionNote, author: 'Jane Smith', isInternal: false },
      },
    });
    expect(state.sends).toEqual([]);

    state.resolutionRow = { comment_id: RESOLUTION_COMMENT_ID, is_internal: false, note: resolutionNote, metadata: { closes_ticket: true } };
    await handleTicketClosed({
      id: 'event-close',
      eventType: 'TICKET_CLOSED',
      // The close names the comment it was saved with; that pairing is what carries the files.
      payload: {
        tenantId: TENANT, ticketId: 'ticket-1', userId: AGENT, changes: {},
        closingCommentIds: [RESOLUTION_COMMENT_ID],
      },
    });

    const closeSends = state.sends.filter((send) => send.template.startsWith('ticket-closed'));
    expect(closeSends.length).toBeGreaterThan(0);
    expect(closeSends.map((send) => send.to).sort()).toEqual(['requester@example.com', 'tech@example.com']);
    for (const send of closeSends) {
      expect(send.quotedComment).toEqual({ ticketId: 'ticket-1', commentId: RESOLUTION_COMMENT_ID, contextTarget: 'ticket.resolution' });
      expect(send.context.ticket.resolution).toContain('Replaced the fuser unit.');
    }
  });

  // A resolution that had its own comment email — nothing marks it as closing the ticket — is
  // text on the close email and nothing more: its files and copied recipients were mailed then.
  it('quotes nothing when the resolution was not written to close the ticket', async () => {
    const resolutionNote = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Replaced the fuser unit.' }] }]);
    state.resolutionRow = { comment_id: RESOLUTION_COMMENT_ID, is_internal: false, note: resolutionNote, metadata: {} };

    await handleTicketClosed({
      id: 'event-close-later',
      eventType: 'TICKET_CLOSED',
      payload: { tenantId: TENANT, ticketId: 'ticket-1', userId: AGENT, changes: {} },
    });

    const closeSends = state.sends.filter((send) => send.template.startsWith('ticket-closed'));
    expect(closeSends.length).toBeGreaterThan(0);
    for (const send of closeSends) {
      expect(send.quotedComment).toBeUndefined();
      expect(send.attachments ?? []).toEqual([]);
      expect(send.context.ticket.resolution).toContain('Replaced the fuser unit.');
    }
  });

  // A resolution written to close the ticket has no other message: its comment email is
  // suppressed, and a close that names nothing — an abandoned close that left the resolution
  // behind, a later status change from the portal or the API — is still the message that owes it
  // its files.
  it('quotes a resolution written to close the ticket that the close did not name', async () => {
    const resolutionNote = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Replaced the fuser unit.' }] }]);
    state.resolutionRow = { comment_id: RESOLUTION_COMMENT_ID, is_internal: false, note: resolutionNote, metadata: { closes_ticket: true } };

    await handleTicketClosed({
      id: 'event-close-unnamed',
      eventType: 'TICKET_CLOSED',
      payload: { tenantId: TENANT, ticketId: 'ticket-1', userId: AGENT, changes: {} },
    });

    const closeSends = state.sends.filter((send) => send.template.startsWith('ticket-closed'));
    expect(closeSends.length).toBeGreaterThan(0);
    for (const send of closeSends) {
      expect(send.quotedComment).toEqual({ ticketId: 'ticket-1', commentId: RESOLUTION_COMMENT_ID, contextTarget: 'ticket.resolution' });
      expect(send.context.ticket.resolution).toContain('Replaced the fuser unit.');
    }
  });

  it.each([false, true])('board email and in-app recipients honor internal suppression=%s after schema parsing', async (suppressInternalNotifications) => {
    const event = {
      id: 'status-event',
      payload: ticketStatusChangedEventPayloadSchema.parse({
        tenantId: TENANT,
        occurredAt: '2026-12-01T10:00:00.000Z',
        ticketId: '00000000-0000-4000-8000-000000000001',
        previousStatusId: '00000000-0000-4000-8000-000000000002',
        newStatusId: '00000000-0000-4000-8000-000000000003',
        suppressContactNotifications: true,
        suppressInternalNotifications,
      }),
    };
    await handleStatusEmail(event);
    await handleStatusAlert(event, { db: fakeKnex, propagateErrors: true });

    if (suppressInternalNotifications) {
      expect(state.sends).toEqual([]);
      expect(state.alerts).toEqual([]);
    } else {
      expect(state.sends.map((send) => send.to).sort()).toEqual(['board-agent@example.com', 'board-list@example.com']);
      expect(state.sends.every((send) => send.template === 'ticket-board-status-entered')).toBe(true);
      expect(state.alerts).toHaveLength(1);
      expect(state.alerts[0]).toMatchObject({ user_id: 'board-agent', template_name: 'ticket-board-status-entered' });
    }
  });
});
