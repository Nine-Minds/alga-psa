import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import type {
  ChatChannelDeliveryResult,
  ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * T011 (F021): Ticket event subscribers honour extended board notification rule filters,
 * delivery toggles (deliver_in_app / deliver_email), customer_reply trigger + deduping,
 * and after-commit, fault-isolated chat channel dispatch via the S2 seam.
 */

interface RecordedEmail {
  to: string;
  template: string;
  subject?: string;
  recipientUserId?: string;
  replyContext?: Record<string, unknown>;
}

const sentEmails: RecordedEmail[] = [];
const deliveredChatCards: ChatTicketCardPayload[] = [];
const deniedUserIds = new Set<string>();
let testDb: Knex;

const deliverChatTicketCardMock = vi.hoisted(() =>
  vi.fn(async (payload: ChatTicketCardPayload): Promise<ChatChannelDeliveryResult> => {
    deliveredChatCards.push(payload);
    return { status: 'delivered', providerMessageId: `msg-${deliveredChatCards.length}` };
  })
);

vi.mock('@alga-psa/notifications/realtime/chatChannelDelivery', () => ({
  deliverChatTicketCard: deliverChatTicketCardMock,
}));

vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: async () => testDb,
}));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant }),
}));

vi.mock('../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: RecordedEmail) => {
    sentEmails.push({
      to: params.to,
      template: params.template,
      subject: params.subject,
      recipientUserId: params.recipientUserId,
      replyContext: params.replyContext,
    });
    return [params.to];
  }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    getUserWithRoles: async (userId: string, tenant: string) => {
      const user = await actual.tenantDb(testDb, tenant).table('users').where({ user_id: userId }).first();
      return user ? { ...user, roles: [] } : null;
    },
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tickets/lib/ticketRecordAuthorization')>()),
  authorizeTicketRecordAccess: vi.fn(async (input: { user: { user_id: string } }) => {
    if (deniedUserIds.has(input.user.user_id)) {
      throw new Error('Permission denied: Cannot access ticket');
    }
    return {};
  }),
}));

const HOOK_TIMEOUT = 900_000;
const CUSTOMER_REPLY_TEMPLATE = 'ticket-board-customer-reply';
const LEGACY_REPLY_TEMPLATE = 'ticket-board-client-reply-unassigned';
const CREATED_TEMPLATE = 'ticket-board-created';
const STATUS_TEMPLATE = 'ticket-board-status-entered';

function parseMetadata(row: { metadata?: unknown }): Record<string, any> {
  if (!row.metadata) return {};
  return typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata as Record<string, any>);
}

describe('T011: ticket subscribers honour board rule filters, toggles, customer_reply & chat dispatch (integration)', () => {
  let tenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let clientId: string;
  let contactId: string;
  let boardId: string;
  let newStatusId: string;
  let escalatedStatusId: string;
  let highPriorityId: string;
  let lowPriorityId: string;
  let netCategoryId: string;
  let otherCategoryId: string;
  let defaultTeamId: string;
  let users: Record<string, string>;

  let emailCreated: (event: any) => Promise<void>;
  let inAppCreated: (event: any, opts?: any) => Promise<void>;
  let emailStatus: (event: any) => Promise<void>;
  let inAppStatus: (event: any, opts?: any) => Promise<void>;
  let emailComment: (event: any) => Promise<void>;
  let inAppComment: (event: any, opts?: any) => Promise<void>;
  let TicketModel: typeof import('../../../../shared/models/ticketModel')['TicketModel'];

  beforeAll(async () => {
    testDb = await createTestDbConnection();

    const emailMod = await import('../../lib/eventBus/subscribers/ticketEmailSubscriber');
    emailCreated = emailMod.ticketEmailSubscriberTestHarness.handleTicketCreated;
    emailStatus = emailMod.ticketEmailSubscriberTestHarness.handleTicketStatusChanged;
    emailComment = emailMod.ticketEmailSubscriberTestHarness.handleTicketCommentAdded;

    const inAppMod = await import('../../lib/eventBus/subscribers/internalNotificationSubscriber');
    inAppCreated = inAppMod.internalNotificationSubscriberTestHarness.handleTicketCreated;
    inAppStatus = inAppMod.internalNotificationSubscriberTestHarness.handleTicketStatusChanged;
    inAppComment = inAppMod.internalNotificationSubscriberTestHarness.handleTicketCommentAdded;

    ({ TicketModel } = await import('../../../../shared/models/ticketModel'));

    tenant = await createTenant(testDb, `S11BoardDelivery ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(testDb, tenant);
    clientId = await createClient(testDb, tenant, 'Acme Corp');

    contactId = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactId,
      full_name: 'Casey Customer',
      email: 'casey@acme.example',
      client_id: clientId,
    });

    users = {
      assignee: await createUser(testDb, tenant, {
        email: 'assignee@msp.example',
        first_name: 'Alex',
        last_name: 'Assignee',
      }),
      extraAgent: await createUser(testDb, tenant, {
        email: 'extra-agent@msp.example',
        first_name: 'Riley',
        last_name: 'Resource',
      }),
      techA: await createUser(testDb, tenant, {
        email: 'techa@msp.example',
        first_name: 'Taylor',
        last_name: 'Alpha',
      }),
      techB: await createUser(testDb, tenant, {
        email: 'techb@msp.example',
        first_name: 'Morgan',
        last_name: 'Beta',
      }),
      fallbackMember: await createUser(testDb, tenant, {
        email: 'fallback@msp.example',
        first_name: 'Sam',
        last_name: 'Fallback',
      }),
      deniedTech: await createUser(testDb, tenant, {
        email: 'denied@msp.example',
        first_name: 'Denied',
        last_name: 'User',
      }),
      portal: await createUser(testDb, tenant, {
        email: 'casey@acme.example',
        user_type: 'client',
        contact_id: contactId,
        first_name: 'Casey',
        last_name: 'Customer',
      }),
    };

    defaultTeamId = uuidv4();
    await scoped.table('teams').insert({
      tenant,
      team_id: defaultTeamId,
      team_name: 'Dispatch Team',
      manager_id: users.fallbackMember,
    });
    await scoped.table('team_members').insert({
      tenant,
      team_id: defaultTeamId,
      user_id: users.fallbackMember,
    });

    boardId = uuidv4();
    newStatusId = uuidv4();
    escalatedStatusId = uuidv4();
    highPriorityId = uuidv4();
    lowPriorityId = uuidv4();
    netCategoryId = uuidv4();
    otherCategoryId = uuidv4();

    await scoped.table('boards').insert({
      tenant,
      board_id: boardId,
      board_name: 'Customer Support',
      is_default: true,
    });
    await scoped.table('statuses').insert([
      {
        tenant,
        status_id: newStatusId,
        board_id: boardId,
        name: 'New',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
      },
      {
        tenant,
        status_id: escalatedStatusId,
        board_id: boardId,
        name: 'Escalated',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 2,
        is_default: false,
        is_closed: false,
      },
    ]);
    await scoped.table('priorities').insert([
      {
        tenant,
        priority_id: highPriorityId,
        priority_name: 'High',
        item_type: 'ticket',
        order_number: 1,
        color: '#e11d48',
        created_by: users.techA,
      },
      {
        tenant,
        priority_id: lowPriorityId,
        priority_name: 'Low',
        item_type: 'ticket',
        order_number: 2,
        color: '#64748b',
        created_by: users.techA,
      },
    ]);
    await scoped.table('categories').insert([
      {
        tenant,
        category_id: netCategoryId,
        board_id: boardId,
        category_name: 'Networking',
        created_by: users.techA,
      },
      {
        tenant,
        category_id: otherCategoryId,
        board_id: boardId,
        category_name: 'Workstations',
        created_by: users.techA,
      },
    ]);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await testDb?.destroy().catch(() => undefined);
  });

  beforeEach(async () => {
    sentEmails.length = 0;
    deliveredChatCards.length = 0;
    deniedUserIds.clear();
    deliverChatTicketCardMock.mockReset();
    deliverChatTicketCardMock.mockImplementation(async (payload: ChatTicketCardPayload) => {
      deliveredChatCards.push(payload);
      return { status: 'delivered', providerMessageId: `msg-${deliveredChatCards.length}` };
    });
    await scoped.table('internal_notifications').delete();
    await scoped.table('board_notification_rules').delete();
    await scoped.table('boards').where({ board_id: boardId }).update({ default_assigned_team_id: null });
  });

  async function insertRule(opts: {
    notify_on_create?: boolean;
    notify_on_unassigned_client_reply?: boolean;
    notify_on_customer_reply?: boolean;
    only_when_unassigned?: boolean;
    exclude_automated_alerts?: boolean;
    filter_priority_ids?: string[];
    filter_category_ids?: string[];
    filter_ticket_origins?: string[];
    deliver_email?: boolean;
    deliver_in_app?: boolean;
    status_ids?: string[];
    user_ids?: string[];
    email_addresses?: string[];
    chat_channels?: Array<{
      provider: string;
      channelId: string;
      containerId?: string | null;
      displayName?: string | null;
    }>;
  }): Promise<string> {
    const ruleId = uuidv4();
    await scoped.table('board_notification_rules').insert({
      tenant,
      rule_id: ruleId,
      board_id: boardId,
      notify_on_create: opts.notify_on_create ?? false,
      notify_on_unassigned_client_reply: opts.notify_on_unassigned_client_reply ?? false,
      notify_on_customer_reply: opts.notify_on_customer_reply ?? false,
      only_when_unassigned: opts.only_when_unassigned ?? false,
      exclude_automated_alerts: opts.exclude_automated_alerts ?? false,
      filter_priority_ids: JSON.stringify(opts.filter_priority_ids ?? []),
      filter_category_ids: JSON.stringify(opts.filter_category_ids ?? []),
      filter_ticket_origins: JSON.stringify(opts.filter_ticket_origins ?? []),
      deliver_email: opts.deliver_email ?? true,
      deliver_in_app: opts.deliver_in_app ?? true,
      is_enabled: true,
    });
    if (opts.status_ids?.length) {
      await scoped.table('board_notification_rule_statuses').insert(
        opts.status_ids.map((status_id) => ({ tenant, rule_id: ruleId, status_id }))
      );
    }
    const recipients: Array<Record<string, unknown>> = [
      ...(opts.user_ids ?? []).map((user_id) => ({
        tenant,
        rule_id: ruleId,
        recipient_type: 'user',
        user_id,
      })),
      ...(opts.email_addresses ?? []).map((email) => ({
        tenant,
        rule_id: ruleId,
        recipient_type: 'email',
        email,
      })),
      ...(opts.chat_channels ?? []).map((ch) => ({
        tenant,
        rule_id: ruleId,
        recipient_type: 'chat_channel',
        channel_provider: ch.provider,
        channel_external_id: ch.channelId,
        channel_container_id: ch.containerId ?? null,
        channel_display_name: ch.displayName ?? null,
      })),
    ];
    if (recipients.length > 0) {
      await scoped.table('board_notification_rule_recipients').insert(recipients);
    }
    return ruleId;
  }

  async function createTicketRow(extra: Record<string, unknown> = {}): Promise<{ ticketId: string; ticketNumber: string }> {
    const ticketId = uuidv4();
    const ticketNumber = `T-${uuidv4().slice(0, 6)}`;
    await scoped.table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: ticketNumber,
      title: 'Core switch offline',
      client_id: clientId,
      contact_name_id: contactId,
      board_id: boardId,
      status_id: newStatusId,
      priority_id: highPriorityId,
      category_id: netCategoryId,
      ticket_origin: 'inbound_email',
      source: 'email',
      entered_at: new Date(),
      ...extra,
    });
    return { ticketId, ticketNumber };
  }

  const blockNote = (text: string) =>
    JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

  async function createCommentEvent(
    ticketId: string,
    text: string,
    opts: {
      author_type: 'contact' | 'internal';
      author_id?: string;
      contact_id?: string;
      is_internal?: boolean;
      suppressInternalNotifications?: boolean;
      eventId?: string;
    }
  ) {
    const content = blockNote(text);
    const created = await testDb.transaction((trx) =>
      TicketModel.createComment(
        {
          ticket_id: ticketId,
          content,
          is_internal: opts.is_internal ?? false,
          is_resolution: false,
          author_type: opts.author_type,
          author_id: opts.author_id,
          contact_id: opts.contact_id,
        } as any,
        tenant,
        trx
      )
    );
    return {
      id: opts.eventId ?? uuidv4(),
      eventType: 'TICKET_COMMENT_ADDED' as const,
      timestamp: new Date().toISOString(),
      payload: {
        tenantId: tenant,
        ticketId,
        ...(opts.author_id
          ? { userId: opts.author_id, actorUserId: opts.author_id, actorType: 'USER' }
          : { actorType: 'SYSTEM' }),
        ...(opts.suppressInternalNotifications ? { suppressInternalNotifications: true } : {}),
        comment: {
          id: created.comment_id,
          content,
          author: opts.author_type === 'contact' ? 'Casey Customer' : 'Alex Assignee',
          isInternal: opts.is_internal ?? false,
        },
      },
    };
  }

  async function inAppTemplatesFor(userId?: string) {
    const q = scoped.table('internal_notifications').select('user_id', 'template_name', 'title', 'message', 'metadata');
    if (userId) q.where({ user_id: userId });
    return q;
  }

  describe('Filter enforcement across TICKET_CREATED, TICKET_STATUS_CHANGED, and customer TICKET_COMMENT_ADDED', () => {
    it('enforces only_when_unassigned, exclude_automated_alerts, priority, category, and origin on TICKET_CREATED', async () => {
      await insertRule({
        notify_on_create: true,
        only_when_unassigned: true,
        exclude_automated_alerts: true,
        filter_priority_ids: [highPriorityId],
        filter_category_ids: [netCategoryId],
        filter_ticket_origins: ['inbound_email', 'client_portal'],
        user_ids: [users.techA],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-triage', displayName: 'Service Desk / Triage' }],
      });

      const runCreated = async (ticketId: string) => {
        const event = { id: uuidv4(), eventType: 'TICKET_CREATED', payload: { tenantId: tenant, ticketId } };
        await runWithTenant(tenant, async () => {
          await inAppCreated(event);
          await emailCreated(event);
        });
      };

      // 1. Assigned ticket fails only_when_unassigned
      const assigned = await createTicketRow({ assigned_to: users.assignee });
      await runCreated(assigned.ticketId);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CREATED_TEMPLATE)).toHaveLength(0);
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();

      // 2. Automated RMM source fails exclude_automated_alerts
      const rmm = await createTicketRow({ source: 'ninjaone' });
      await runCreated(rmm.ticketId);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();

      // 3. Automated email metadata fails exclude_automated_alerts
      const autoEmail = await createTicketRow({ email_metadata: { automated: { isAutomated: true } } });
      await runCreated(autoEmail.ticketId);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);

      // 4. Wrong priority fails filter_priority_ids
      const lowPri = await createTicketRow({ priority_id: lowPriorityId });
      await runCreated(lowPri.ticketId);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);

      // 5. Wrong category fails filter_category_ids
      const wrongCat = await createTicketRow({ category_id: otherCategoryId });
      await runCreated(wrongCat.ticketId);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);

      // 6. Wrong origin fails filter_ticket_origins
      const wrongOrigin = await createTicketRow({ ticket_origin: 'internal' });
      await runCreated(wrongOrigin.ticketId);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);

      // 7. Matching unassigned customer ticket fires in-app, email, and chat card (once!)
      const matching = await createTicketRow();
      await runCreated(matching.ticketId);

      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE && e.to === 'techa@msp.example')).toHaveLength(1);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CREATED_TEMPLATE)).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));
      expect(deliveredChatCards[0]).toMatchObject({
        eventKind: 'ticket_created',
        tenantId: tenant,
        dedupeKey: `board-chat:ticket_created:${tenant}:${matching.ticketId}:mock_chat:ch-triage`,
        acknowledgmentHint: expect.stringContaining('Unassigned'),
        destination: { provider: 'mock_chat', channelId: 'ch-triage', displayName: 'Service Desk / Triage' },
        ticket: {
          ticketId: matching.ticketId,
          ticketNumber: matching.ticketNumber,
          boardName: 'Customer Support',
          priorityName: 'High',
          categoryName: 'Networking',
          clientName: 'Acme Corp',
          contactName: 'Casey Customer',
          assignedTo: null,
        },
      });
    });

    it('enforces filters and chat dispatch on TICKET_STATUS_CHANGED', async () => {
      await insertRule({
        status_ids: [escalatedStatusId],
        only_when_unassigned: true,
        exclude_automated_alerts: true,
        filter_priority_ids: [highPriorityId],
        filter_category_ids: [netCategoryId],
        filter_ticket_origins: ['inbound_email'],
        user_ids: [users.techA],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-esc', displayName: 'Service Desk / Escalations' }],
      });

      const runStatus = async (ticketId: string, eventId: string) => {
        const event = {
          id: eventId,
          eventType: 'TICKET_STATUS_CHANGED',
          payload: {
            tenantId: tenant,
            ticketId,
            previousStatusId: newStatusId,
            newStatusId: escalatedStatusId,
            actorUserId: users.techB,
          },
        };
        await runWithTenant(tenant, async () => {
          await inAppStatus(event);
          await emailStatus(event);
        });
      };

      // Non-matching: assigned ticket
      const assigned = await createTicketRow({ assigned_to: users.assignee, status_id: escalatedStatusId });
      await runStatus(assigned.ticketId, 'evt-assigned');
      expect(sentEmails.filter((e) => e.template === STATUS_TEMPLATE)).toHaveLength(0);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === STATUS_TEMPLATE)).toHaveLength(0);
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();

      // Non-matching: automated alert
      const autoTicket = await createTicketRow({ source: 'datto', status_id: escalatedStatusId });
      await runStatus(autoTicket.ticketId, 'evt-auto');
      expect(sentEmails.filter((e) => e.template === STATUS_TEMPLATE)).toHaveLength(0);
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();

      // Matching ticket
      const matching = await createTicketRow({ status_id: escalatedStatusId });
      await runStatus(matching.ticketId, 'evt-match-1');
      expect(sentEmails.filter((e) => e.template === STATUS_TEMPLATE && e.to === 'techa@msp.example')).toHaveLength(1);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === STATUS_TEMPLATE)).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));
      expect(deliveredChatCards[0]).toMatchObject({
        eventKind: 'status_entered',
        dedupeKey: `board-chat:status_entered:${tenant}:${matching.ticketId}:${escalatedStatusId}:evt-match-1:mock_chat:ch-esc`,
        ticket: {
          ticketId: matching.ticketId,
          statusId: escalatedStatusId,
          statusName: 'Escalated',
        },
      });
    });
  });

  describe('Delivery toggle isolation (deliver_email / deliver_in_app)', () => {
    it('suppresses board-rule emails when deliver_email = false while sending in-app and chat', async () => {
      await insertRule({
        notify_on_create: true,
        status_ids: [escalatedStatusId],
        notify_on_customer_reply: true,
        deliver_email: false,
        deliver_in_app: true,
        user_ids: [users.techA],
        email_addresses: ['dl-suppressed@msp.test'],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-inapp-only' }],
      });

      const { ticketId } = await createTicketRow();
      const createEvt = { id: uuidv4(), eventType: 'TICKET_CREATED', payload: { tenantId: tenant, ticketId } };
      await runWithTenant(tenant, async () => {
        await inAppCreated(createEvt);
        await emailCreated(createEvt);
      });

      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE)).toHaveLength(0);
      expect(sentEmails.filter((e) => e.to === 'dl-suppressed@msp.test')).toHaveLength(0);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CREATED_TEMPLATE)).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));

      // Status change with deliver_email = false
      await scoped.table('tickets').where({ ticket_id: ticketId }).update({ status_id: escalatedStatusId });
      const statusEvt = {
        id: 'evt-status-toggle',
        eventType: 'TICKET_STATUS_CHANGED',
        payload: { tenantId: tenant, ticketId, previousStatusId: newStatusId, newStatusId: escalatedStatusId },
      };
      await runWithTenant(tenant, async () => {
        await inAppStatus(statusEvt);
        await emailStatus(statusEvt);
      });
      expect(sentEmails.filter((e) => e.template === STATUS_TEMPLATE)).toHaveLength(0);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === STATUS_TEMPLATE)).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(2));

      // Customer reply with deliver_email = false
      const replyEvt = await createCommentEvent(ticketId, 'Any update?', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      });
      await runWithTenant(tenant, async () => {
        await inAppComment(replyEvt);
        await emailComment(replyEvt);
      });
      expect(sentEmails.filter((e) => e.template === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(0);
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(3));
    });

    it('suppresses in-app notifications when deliver_in_app = false while sending email and chat', async () => {
      await insertRule({
        notify_on_create: true,
        status_ids: [escalatedStatusId],
        notify_on_customer_reply: true,
        deliver_email: true,
        deliver_in_app: false,
        user_ids: [users.techA],
        email_addresses: ['dl-email-only@msp.test'],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-email-only' }],
      });

      const { ticketId } = await createTicketRow();
      const createEvt = { id: uuidv4(), eventType: 'TICKET_CREATED', payload: { tenantId: tenant, ticketId } };
      await runWithTenant(tenant, async () => {
        await inAppCreated(createEvt);
        await emailCreated(createEvt);
      });

      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CREATED_TEMPLATE)).toHaveLength(0);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE && e.to === 'techa@msp.example')).toHaveLength(1);
      expect(sentEmails.filter((e) => e.template === CREATED_TEMPLATE && e.to === 'dl-email-only@msp.test')).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));

      // Status change with deliver_in_app = false still dispatches email AND chat channel
      await scoped.table('tickets').where({ ticket_id: ticketId }).update({ status_id: escalatedStatusId });
      const statusEvt = {
        id: 'evt-status-inapp-off',
        eventType: 'TICKET_STATUS_CHANGED',
        payload: { tenantId: tenant, ticketId, previousStatusId: newStatusId, newStatusId: escalatedStatusId },
      };
      await runWithTenant(tenant, async () => {
        await inAppStatus(statusEvt);
        await emailStatus(statusEvt);
      });
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === STATUS_TEMPLATE)).toHaveLength(0);
      expect(sentEmails.filter((e) => e.template === STATUS_TEMPLATE && e.to === 'techa@msp.example')).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(2));
    });
  });

  describe('customer_reply trigger, templates, deduping, and guardrails', () => {
    it('fires on assigned customer replies, dedupes assignees/resources, enforces visibility, and sets null acknowledgmentHint', async () => {
      deniedUserIds.add(users.deniedTech);
      await insertRule({
        notify_on_customer_reply: true,
        only_when_unassigned: false,
        user_ids: [users.assignee, users.extraAgent, users.techA, users.deniedTech],
        email_addresses: ['reply-dl@msp.test'],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-replies' }],
      });
      // A second rule with only_when_unassigned = true must NOT match an assigned ticket.
      await insertRule({
        notify_on_customer_reply: true,
        only_when_unassigned: true,
        user_ids: [users.techB],
      });

      const { ticketId } = await createTicketRow({ assigned_to: users.assignee });
      await scoped.table('ticket_resources').insert({
        tenant,
        ticket_id: ticketId,
        assigned_to: users.assignee,
        additional_user_id: users.extraAgent,
        role: 'support',
        assigned_at: new Date(),
      });

      const replyEvt = await createCommentEvent(ticketId, 'Still cannot reach the switch', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      });

      await runWithTenant(tenant, async () => {
        await inAppComment(replyEvt);
        await emailComment(replyEvt);
      });

      // Assignee & extra agent get standard ticket-comment-added, NOT duplicate board customer-reply
      const inAppAll = await inAppTemplatesFor();
      expect(inAppAll.filter((n: any) => n.user_id === users.assignee).map((n: any) => n.template_name)).toEqual(['ticket-comment-added']);
      expect(inAppAll.filter((n: any) => n.user_id === users.extraAgent).map((n: any) => n.template_name)).toEqual(['ticket-comment-added']);

      // techA receives ticket-board-customer-reply with authorType === 'client'
      const techANotifs = inAppAll.filter((n: any) => n.user_id === users.techA);
      expect(techANotifs).toHaveLength(1);
      expect(techANotifs[0].template_name).toBe(CUSTOMER_REPLY_TEMPLATE);
      expect(parseMetadata(techANotifs[0])).toMatchObject({
        authorType: 'client',
        ticketId,
        comment: expect.objectContaining({ id: replyEvt.payload.comment.id, isInternal: false }),
      });

      // deniedTech and techB (only_when_unassigned rule) receive nothing
      expect(inAppAll.filter((n: any) => n.user_id === users.deniedTech)).toHaveLength(0);
      expect(inAppAll.filter((n: any) => n.user_id === users.techB)).toHaveLength(0);

      // Email checks: techA + unfiltered DL address receive ticket-board-customer-reply with exact subject & issueReplyToken: false on DL
      const boardReplyEmails = sentEmails.filter((e) => e.template === CUSTOMER_REPLY_TEMPLATE);
      expect(boardReplyEmails.map((e) => e.to).sort()).toEqual(['reply-dl@msp.test', 'techa@msp.example']);
      const dlEmail = boardReplyEmails.find((e) => e.to === 'reply-dl@msp.test')!;
      expect(dlEmail.subject).toBe('Customer Reply on Customer Support • Core switch offline');
      expect(dlEmail.replyContext?.issueReplyToken).toBe(false);
      expect(dlEmail.recipientUserId).toBeUndefined();

      // Chat card fires once with acknowledgmentHint: null (assigned) and comment context
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));
      expect(deliveredChatCards[0]).toMatchObject({
        eventKind: 'customer_reply',
        acknowledgmentHint: null,
        dedupeKey: `board-chat:customer_reply:${tenant}:${ticketId}:${replyEvt.payload.comment.id}:mock_chat:ch-replies`,
        comment: expect.objectContaining({
          commentId: replyEvt.payload.comment.id,
          authorDisplayName: 'Casey Customer',
          authorType: 'client',
          isInternal: false,
        }),
        ticket: expect.objectContaining({
          assignedTo: users.assignee,
          assignedToName: 'Alex Assignee',
        }),
      });
    });

    it('dedupes recipients and chat channels across S4 team fallback, legacy client_reply_unassigned, and customer_reply', async () => {
      await scoped.table('boards').where({ board_id: boardId }).update({ default_assigned_team_id: defaultTeamId });

      // Legacy rule covers fallbackMember (covered by S4), techA, DL, and ch-shared
      await insertRule({
        notify_on_unassigned_client_reply: true,
        user_ids: [users.fallbackMember, users.techA],
        email_addresses: ['shared-dl@msp.test'],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-shared', displayName: 'Service Desk / Shared' }],
      });

      // New customer_reply rule overlaps fallbackMember, techA, DL, ch-shared, plus adds techB and ch-new
      await insertRule({
        notify_on_customer_reply: true,
        only_when_unassigned: true,
        user_ids: [users.fallbackMember, users.techA, users.techB],
        email_addresses: ['shared-dl@msp.test', 'new-dl@msp.test'],
        chat_channels: [
          { provider: 'mock_chat', channelId: 'ch-shared', displayName: 'Service Desk / Shared' },
          { provider: 'mock_chat', channelId: 'ch-new', displayName: 'Service Desk / New' },
        ],
      });

      const { ticketId } = await createTicketRow({ assigned_to: null });
      const replyEvt = await createCommentEvent(ticketId, 'Nobody picked this up yet', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      });

      await runWithTenant(tenant, async () => {
        await inAppComment(replyEvt);
        await emailComment(replyEvt);
      });

      // In-app deduping:
      // - fallbackMember: 1 notification (ticket-comment-added from S4)
      // - techA: 1 notification (ticket-board-client-reply-unassigned from legacy rule)
      // - techB: 1 notification (ticket-board-customer-reply from new rule)
      const inAppAll = await inAppTemplatesFor();
      expect(inAppAll.filter((n: any) => n.user_id === users.fallbackMember).map((n: any) => n.template_name)).toEqual(['ticket-comment-added']);
      expect(inAppAll.filter((n: any) => n.user_id === users.techA).map((n: any) => n.template_name)).toEqual([LEGACY_REPLY_TEMPLATE]);
      expect(inAppAll.filter((n: any) => n.user_id === users.techB).map((n: any) => n.template_name)).toEqual([CUSTOMER_REPLY_TEMPLATE]);

      // Email deduping: one email per recipient address
      const byAddress = (addr: string) => sentEmails.filter((e) => e.to === addr);
      expect(byAddress('fallback@msp.example').map((e) => e.template)).toEqual(['ticket-comment-added']);
      expect(byAddress('techa@msp.example').map((e) => e.template)).toEqual([LEGACY_REPLY_TEMPLATE]);
      expect(byAddress('techb@msp.example').map((e) => e.template)).toEqual([CUSTOMER_REPLY_TEMPLATE]);
      expect(byAddress('shared-dl@msp.test').map((e) => e.template)).toEqual([LEGACY_REPLY_TEMPLATE]);
      expect(byAddress('new-dl@msp.test').map((e) => e.template)).toEqual([CUSTOMER_REPLY_TEMPLATE]);

      // Chat channels merged & deduped: ch-shared receives ONE card (not two), ch-new receives ONE card
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(2));
      expect(deliveredChatCards.map((c) => c.destination.channelId).sort()).toEqual(['ch-new', 'ch-shared']);
      for (const card of deliveredChatCards) {
        expect(card.eventKind).toBe('customer_reply');
        expect(card.acknowledgmentHint).toContain('Unassigned');
      }
    });

    it('skips internal notes and internal-staff replies for customer_reply rules', async () => {
      await insertRule({
        notify_on_customer_reply: true,
        user_ids: [users.techA],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-replies' }],
      });

      const { ticketId } = await createTicketRow({ assigned_to: null });

      // 1. Internal note authored by staff
      const internalNoteEvt = await createCommentEvent(ticketId, 'Internal troubleshooting note', {
        author_type: 'internal',
        author_id: users.assignee,
        is_internal: true,
      });
      // 2. Public reply authored by staff
      const staffReplyEvt = await createCommentEvent(ticketId, 'We are looking into this', {
        author_type: 'internal',
        author_id: users.assignee,
        is_internal: false,
      });

      await runWithTenant(tenant, async () => {
        await inAppComment(internalNoteEvt);
        await emailComment(internalNoteEvt);
        await inAppComment(staffReplyEvt);
        await emailComment(staffReplyEvt);
      });

      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(0);
      expect(sentEmails.filter((e) => e.template === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(0);
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();
    });

    it('enforces exclude_automated_alerts, priority, category, and origin filters on customer TICKET_COMMENT_ADDED', async () => {
      await insertRule({
        notify_on_customer_reply: true,
        exclude_automated_alerts: true,
        filter_priority_ids: [highPriorityId],
        filter_category_ids: [netCategoryId],
        filter_ticket_origins: ['inbound_email'],
        user_ids: [users.techA],
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-filtered-reply' }],
      });

      const sendReplyOn = async (extra: Record<string, unknown>) => {
        const { ticketId } = await createTicketRow(extra);
        const evt = await createCommentEvent(ticketId, 'Following up on this ticket', {
          author_type: 'contact',
          author_id: users.portal,
          contact_id: contactId,
        });
        await runWithTenant(tenant, async () => {
          await inAppComment(evt);
          await emailComment(evt);
        });
      };

      // Filtered out: automated source, wrong priority, wrong category, wrong origin
      await sendReplyOn({ source: 'ninjaone' });
      await sendReplyOn({ priority_id: lowPriorityId });
      await sendReplyOn({ category_id: otherCategoryId });
      await sendReplyOn({ ticket_origin: 'internal' });

      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(0);
      expect(sentEmails.filter((e) => e.template === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(0);
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();

      // Matching ticket fires in-app, email, and chat
      await sendReplyOn({});
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CUSTOMER_REPLY_TEMPLATE)).toHaveLength(1);
      expect(sentEmails.filter((e) => e.template === CUSTOMER_REPLY_TEMPLATE && e.to === 'techa@msp.example')).toHaveLength(1);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));
    });
  });

  describe('registerAfterCommit transaction safety and fault isolation', () => {
    it('drops chat channel deliveries when the enclosing transaction rolls back and fires them only after commit', async () => {
      await insertRule({
        notify_on_create: true,
        deliver_email: false,
        deliver_in_app: false,
        chat_channels: [{ provider: 'mock_chat', channelId: 'ch-tx' }],
      });

      const { ticketId } = await createTicketRow();
      const event = { id: uuidv4(), eventType: 'TICKET_CREATED', payload: { tenantId: tenant, ticketId } };

      // 1. Rolled-back transaction must NEVER post a chat card
      await expect(
        runWithTenant(tenant, () =>
          withTransaction(testDb, async (trx) => {
            await inAppCreated(event, { db: trx, propagateErrors: true });
            expect(deliverChatTicketCardMock).not.toHaveBeenCalled();
            throw new Error('simulated transaction rollback');
          })
        )
      ).rejects.toThrow('simulated transaction rollback');

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(deliverChatTicketCardMock).not.toHaveBeenCalled();

      // 2. Committed transaction defers until commit, then dispatches once
      let calledInsideTrx = false;
      await runWithTenant(tenant, () =>
        withTransaction(testDb, async (trx) => {
          await inAppCreated(event, { db: trx, propagateErrors: true });
          calledInsideTrx = deliverChatTicketCardMock.mock.calls.length > 0;
        })
      );
      expect(calledInsideTrx).toBe(false);
      await vi.waitFor(() => expect(deliveredChatCards).toHaveLength(1));
      expect(deliveredChatCards[0].destination.channelId).toBe('ch-tx');
    });

    it('isolates provider throws and failed results so sibling channels still deliver and the subscriber never rejects', async () => {
      await insertRule({
        notify_on_create: true,
        deliver_email: false,
        deliver_in_app: true,
        user_ids: [users.techA],
        chat_channels: [
          { provider: 'mock_chat', channelId: 'ch-throws' },
          { provider: 'mock_chat', channelId: 'ch-failed' },
          { provider: 'mock_chat', channelId: 'ch-ok' },
        ],
      });

      const okDelivered: ChatTicketCardPayload[] = [];
      deliverChatTicketCardMock.mockImplementation(async (payload: ChatTicketCardPayload) => {
        if (payload.destination.channelId === 'ch-throws') {
          throw new Error('network timeout');
        }
        if (payload.destination.channelId === 'ch-failed') {
          return {
            status: 'failed',
            errorCode: 'bot_not_installed',
            errorMessage: 'Bot not installed in channel',
            retryable: false,
          };
        }
        okDelivered.push(payload);
        return { status: 'delivered', providerMessageId: 'msg-ok' };
      });

      const { ticketId } = await createTicketRow();
      const event = { id: uuidv4(), eventType: 'TICKET_CREATED', payload: { tenantId: tenant, ticketId } };

      await expect(
        runWithTenant(tenant, () =>
          withTransaction(testDb, async (trx) => {
            await inAppCreated(event, { db: trx, propagateErrors: true });
          })
        )
      ).resolves.toBeUndefined();

      // In-app notification committed and sibling channel delivered despite two failing siblings
      expect((await inAppTemplatesFor(users.techA)).filter((n: any) => n.template_name === CREATED_TEMPLATE)).toHaveLength(1);
      await vi.waitFor(() => expect(okDelivered).toHaveLength(1));
      expect(okDelivered[0].destination.channelId).toBe('ch-ok');
      expect(deliverChatTicketCardMock).toHaveBeenCalledTimes(3);
    });
  });
});
