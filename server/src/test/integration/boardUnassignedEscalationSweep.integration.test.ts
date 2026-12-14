import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import type {
  ChatChannelDeliveryResult,
  ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import type { SendEmailParams } from '../../lib/notifications/sendEventEmail';

/**
 * T014 (F027, F028, F029): Unassigned ticket escalation sweep with atomic reminder
 * tracking, multi-channel dispatch (in-app/push, email, chat cards), filter/toggle/
 * visibility enforcement, immediate halt on assignment or closure, and clean reset
 * on TICKET_UNASSIGNED.
 */

const sentEmails: SendEmailParams[] = [];
const deliveredChatCards: ChatTicketCardPayload[] = [];
const deniedUserIds = new Set<string>();
let testDb: Knex;

const deliverChatTicketCardMock = vi.hoisted(() =>
  vi.fn(async (payload: ChatTicketCardPayload): Promise<ChatChannelDeliveryResult> => {
    deliveredChatCards.push(payload);
    return { status: 'delivered', providerMessageId: `msg-${deliveredChatCards.length}` };
  })
);

const sendEventEmailMock = vi.hoisted(() =>
  vi.fn(async (params: SendEmailParams): Promise<void> => {
    sentEmails.push(params);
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
  sendEventEmail: sendEventEmailMock,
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
const ESCALATION_TEMPLATE = 'ticket-board-unassigned-escalation';
const ESCALATION_EMAIL_SUBTYPE = 'Board Ticket Unassigned Escalation';

function parseMetadata(row: { metadata?: unknown }): Record<string, any> {
  if (!row.metadata) return {};
  return typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata as Record<string, any>);
}

describe('T014: boardUnassignedEscalationSweep & TICKET_UNASSIGNED reset (integration)', () => {
  let tenant: string;
  let emptyTenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let clientId: string;
  let contactId: string;
  let boardId: string;
  let openStatusId: string;
  let closedStatusId: string;
  let highPriorityId: string;
  let lowPriorityId: string;
  let netCategoryId: string;
  let otherCategoryId: string;
  let users: Record<string, string>;

  let runBoardUnassignedEscalationSweep: typeof import('../../lib/notifications/boardUnassignedEscalationSweep')['runBoardUnassignedEscalationSweep'];
  let handleTicketUnassignedEvent: typeof import('../../lib/notifications/boardUnassignedEscalationSweep')['handleTicketUnassignedEvent'];

  beforeAll(async () => {
    testDb = await createTestDbConnection();

    const mod = await import('../../lib/notifications/boardUnassignedEscalationSweep');
    runBoardUnassignedEscalationSweep = mod.runBoardUnassignedEscalationSweep;
    handleTicketUnassignedEvent = mod.handleTicketUnassignedEvent;

    tenant = await createTenant(testDb, `S12EscalationSweep ${uuidv4().slice(0, 6)}`);
    emptyTenant = await createTenant(testDb, `S12NoRules ${uuidv4().slice(0, 6)}`);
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
      deniedTech: await createUser(testDb, tenant, {
        email: 'denied@msp.example',
        first_name: 'Denied',
        last_name: 'User',
      }),
    };

    boardId = uuidv4();
    openStatusId = uuidv4();
    closedStatusId = uuidv4();
    highPriorityId = uuidv4();
    lowPriorityId = uuidv4();
    netCategoryId = uuidv4();
    otherCategoryId = uuidv4();

    await scoped.table('boards').insert({
      tenant,
      board_id: boardId,
      board_name: 'Service Desk',
      is_default: true,
    });

    await scoped.table('statuses').insert([
      {
        tenant,
        status_id: openStatusId,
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
        status_id: closedStatusId,
        board_id: boardId,
        name: 'Closed',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 2,
        is_default: false,
        is_closed: true,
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
    sendEventEmailMock.mockReset();
    sendEventEmailMock.mockImplementation(async (params: SendEmailParams) => {
      sentEmails.push(params);
    });

    await scoped.table('internal_notifications').delete();
    await scoped.table('board_notification_rule_escalations').delete();
    await scoped.table('board_notification_rules').delete();
    await scoped.table('tickets').delete();
    await scoped.table('user_notification_preferences').delete();
    await scoped.table('tenant_notification_subtype_settings').delete();
  });

  async function insertEscalationRule(opts: {
    unassigned_escalation_minutes: number | null;
    escalation_repeat_minutes?: number | null;
    escalation_max_reminders?: number;
    is_enabled?: boolean;
    only_when_unassigned?: boolean;
    exclude_automated_alerts?: boolean;
    filter_priority_ids?: string[];
    filter_category_ids?: string[];
    filter_ticket_origins?: string[];
    deliver_email?: boolean;
    deliver_in_app?: boolean;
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
      notify_on_create: false,
      notify_on_unassigned_client_reply: false,
      notify_on_customer_reply: false,
      only_when_unassigned: opts.only_when_unassigned ?? false,
      exclude_automated_alerts: opts.exclude_automated_alerts ?? false,
      filter_priority_ids: JSON.stringify(opts.filter_priority_ids ?? []),
      filter_category_ids: JSON.stringify(opts.filter_category_ids ?? []),
      filter_ticket_origins: JSON.stringify(opts.filter_ticket_origins ?? []),
      deliver_email: opts.deliver_email ?? true,
      deliver_in_app: opts.deliver_in_app ?? true,
      unassigned_escalation_minutes: opts.unassigned_escalation_minutes,
      escalation_repeat_minutes: opts.escalation_repeat_minutes ?? null,
      escalation_max_reminders: opts.escalation_max_reminders ?? 3,
      is_enabled: opts.is_enabled ?? true,
    });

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
      title: 'Core firewall unreachable',
      attributes: JSON.stringify({ description: 'Sensitive customer firewall outage body details.' }),
      client_id: clientId,
      contact_name_id: contactId,
      board_id: boardId,
      status_id: openStatusId,
      priority_id: highPriorityId,
      category_id: netCategoryId,
      ticket_origin: 'inbound_email',
      source: 'email',
      is_closed: false,
      assigned_to: null,
      entered_at: new Date('2026-12-09T10:00:00.000Z'),
      ...extra,
    });
    return { ticketId, ticketNumber };
  }

  function makeUnassignedEvent(ticketId: string, unassignedAt: Date) {
    return {
      id: uuidv4(),
      eventType: 'TICKET_UNASSIGNED',
      timestamp: unassignedAt.toISOString(),
      payload: {
        tenantId: tenant,
        occurredAt: unassignedAt.toISOString(),
        ticketId,
        previousAssigneeId: users.assignee,
        previousAssigneeType: 'user',
        unassignedAt: unassignedAt.toISOString(),
      },
    };
  }

  it('gates on unassigned_escalation_minutes and dispatches across in-app, email, and chat channels', async () => {
    const ruleId = await insertEscalationRule({
      unassigned_escalation_minutes: 30,
      escalation_repeat_minutes: 60,
      escalation_max_reminders: 3,
      user_ids: [users.techA],
      email_addresses: ['dispatch-dl@msp.test'],
      chat_channels: [
        { provider: 'mock_chat', channelId: 'ch-escalations', containerId: 'team-ops', displayName: 'Ops / Escalations' },
      ],
    });

    const createdAt = new Date('2026-12-09T10:00:00.000Z');
    const { ticketId, ticketNumber } = await createTicketRow({ entered_at: createdAt });

    // 29 minutes later: threshold not yet met -> skipped
    const tooEarly = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:29:00.000Z'),
    });
    expect(tooEarly).toEqual({
      tenantId: tenant,
      candidateCount: 1,
      sentCount: 0,
      cappedCount: 0,
      skippedCount: 1,
      errorCount: 0,
    });
    expect(sentEmails).toHaveLength(0);
    expect(deliveredChatCards).toHaveLength(0);
    expect(await scoped.table('internal_notifications').select('*')).toHaveLength(0);

    // 35 minutes later: threshold met -> reminder #1 dispatched to all 3 channels
    const dueNow = new Date('2026-12-09T10:35:00.000Z');
    const dueResult = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: dueNow,
    });
    expect(dueResult).toEqual({
      tenantId: tenant,
      candidateCount: 1,
      sentCount: 1,
      cappedCount: 0,
      skippedCount: 0,
      errorCount: 0,
    });

    // Verify in-app / mobile push notification row
    const inAppRows = await scoped.table('internal_notifications').where({ user_id: users.techA });
    expect(inAppRows).toHaveLength(1);
    expect(inAppRows[0].template_name).toBe(ESCALATION_TEMPLATE);
    expect(inAppRows[0].type).toBe('warning');
    expect(inAppRows[0].category).toBe('tickets');
    expect(inAppRows[0].link).toContain(`/msp/tickets/${ticketId}`);
    expect(inAppRows[0].message).toContain('35');
    expect(inAppRows[0].message).toContain('1');
    expect(parseMetadata(inAppRows[0])).toMatchObject({
      ticketId,
      ticketNumber,
      boardId,
      ruleId,
      elapsedMinutes: 35,
      reminderCount: 1,
      thresholdMinutes: 30,
      maxReminders: 3,
    });

    // Verify email notifications (internal user + plain DL address)
    const subtypeRow = await scoped
      .table('notification_subtypes')
      .where({ name: ESCALATION_EMAIL_SUBTYPE })
      .first();
    expect(subtypeRow).toBeDefined();

    expect(sentEmails).toHaveLength(2);
    const userEmail = sentEmails.find((e) => e.to === 'techa@msp.example')!;
    const dlEmail = sentEmails.find((e) => e.to === 'dispatch-dl@msp.test')!;
    expect(userEmail).toBeDefined();
    expect(dlEmail).toBeDefined();

    expect(userEmail).toMatchObject({
      mailClass: 'ticket',
      boardId,
      tenantId: tenant,
      template: ESCALATION_TEMPLATE,
      entityType: 'ticket',
      entityId: ticketId,
      notificationSubtypeId: subtypeRow.id,
      recipientUserId: users.techA,
      context: {
        ticket: expect.objectContaining({
          id: ticketNumber,
          title: 'Core firewall unreachable',
          board: 'Service Desk',
          clientName: 'Acme Corp',
        }),
        escalation: {
          elapsedMinutes: 35,
          reminderNumber: 1,
          thresholdMinutes: 30,
          maxReminders: 3,
        },
        recipient: { isInternal: true },
      },
    });
    expect(dlEmail.recipientUserId).toBeUndefined();
    expect(dlEmail.replyContext?.issueReplyToken).toBe(false);
    expect(dlEmail.template).toBe(ESCALATION_TEMPLATE);
    expect(dlEmail.notificationSubtypeId).toBe(subtypeRow.id);

    // Verify chat channel card payload
    expect(deliveredChatCards).toHaveLength(1);
    expect(deliveredChatCards[0]).toMatchObject({
      eventKind: 'unassigned_escalation',
      tenantId: tenant,
      ruleId,
      dedupeKey: `board-escalation:${tenant}:${ruleId}:${ticketId}:1:mock_chat:ch-escalations`,
      acknowledgmentHint:
        'Unassigned — Claim or assign this ticket to acknowledge it and stop unassigned reminders.',
      destination: {
        provider: 'mock_chat',
        channelId: 'ch-escalations',
        containerId: 'team-ops',
        displayName: 'Ops / Escalations',
      },
      escalation: {
        elapsedMinutes: 35,
        thresholdMinutes: 30,
        reminderCount: 1,
        maxReminders: 3,
        repeatIntervalMinutes: 60,
        unassignedSince: createdAt.toISOString(),
      },
      ticket: expect.objectContaining({
        ticketId,
        ticketNumber,
        title: 'Core firewall unreachable',
        boardId,
        boardName: 'Service Desk',
        priorityName: 'High',
        categoryName: 'Networking',
        clientName: 'Acme Corp',
        contactName: 'Casey Customer',
        isClosed: false,
        assignedTo: null,
        assignedToName: null,
      }),
    });
  });

  it('prevents duplicate sends under concurrent overlapping sweeps', async () => {
    const ruleId = await insertEscalationRule({
      unassigned_escalation_minutes: 15,
      escalation_repeat_minutes: 30,
      escalation_max_reminders: 3,
      user_ids: [users.techA],
      chat_channels: [{ provider: 'mock_chat', channelId: 'ch-concurrent' }],
    });

    const { ticketId } = await createTicketRow({ entered_at: new Date('2026-12-09T10:00:00.000Z') });
    const sweepTime = new Date('2026-12-09T10:20:00.000Z');

    const [runA, runB] = await Promise.all([
      runBoardUnassignedEscalationSweep({ tenantId: tenant, db: testDb, now: sweepTime }),
      runBoardUnassignedEscalationSweep({ tenantId: tenant, db: testDb, now: sweepTime }),
    ]);

    expect(runA.sentCount + runB.sentCount).toBe(1);
    expect(runA.errorCount + runB.errorCount).toBe(0);
    expect(sentEmails).toHaveLength(1);
    expect(deliveredChatCards).toHaveLength(1);
    expect(await scoped.table('internal_notifications').where({ user_id: users.techA })).toHaveLength(1);

    const trackingRow = await scoped
      .table('board_notification_rule_escalations')
      .where({ rule_id: ruleId, ticket_id: ticketId })
      .first();
    expect(Number(trackingRow.reminder_count)).toBe(1);
  });

  it('enforces repeat interval, escalation_max_reminders, and single-shot null repeat cap', async () => {
    const repeatingRuleId = await insertEscalationRule({
      unassigned_escalation_minutes: 30,
      escalation_repeat_minutes: 60,
      escalation_max_reminders: 3,
      user_ids: [users.techA],
      chat_channels: [{ provider: 'mock_chat', channelId: 'ch-repeat' }],
    });
    const oneShotRuleId = await insertEscalationRule({
      unassigned_escalation_minutes: 30,
      escalation_repeat_minutes: null,
      escalation_max_reminders: 5,
      user_ids: [users.techB],
    });

    const { ticketId } = await createTicketRow({ entered_at: new Date('2026-12-09T10:00:00.000Z') });

    // T+30m: both rules fire reminder #1
    const r1 = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:30:00.000Z'),
    });
    expect(r1).toMatchObject({ candidateCount: 2, sentCount: 2, cappedCount: 0, skippedCount: 0 });
    expect(deliveredChatCards).toHaveLength(1);
    expect(deliveredChatCards[0].escalation?.reminderCount).toBe(1);

    // T+60m (30m after reminder #1): repeating rule skipped (< 60m repeat), one-shot rule capped
    const rEarly = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T11:00:00.000Z'),
    });
    expect(rEarly).toMatchObject({ candidateCount: 2, sentCount: 0, cappedCount: 1, skippedCount: 1 });

    // T+90m (60m after reminder #1): repeating rule sends reminder #2, one-shot stays capped
    const r2 = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T11:30:00.000Z'),
    });
    expect(r2).toMatchObject({ candidateCount: 2, sentCount: 1, cappedCount: 1, skippedCount: 0 });
    expect(deliveredChatCards).toHaveLength(2);
    expect(deliveredChatCards[1]).toMatchObject({
      dedupeKey: `board-escalation:${tenant}:${repeatingRuleId}:${ticketId}:2:mock_chat:ch-repeat`,
      escalation: { reminderCount: 2, elapsedMinutes: 90 },
    });

    // T+150m: repeating rule sends reminder #3 (final)
    const r3 = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T12:30:00.000Z'),
    });
    expect(r3).toMatchObject({ candidateCount: 2, sentCount: 1, cappedCount: 1, skippedCount: 0 });
    expect(deliveredChatCards).toHaveLength(3);
    expect(deliveredChatCards[2].escalation?.reminderCount).toBe(3);

    // T+210m: both rules capped; zero sends
    const rCapped = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T13:30:00.000Z'),
    });
    expect(rCapped).toMatchObject({ candidateCount: 2, sentCount: 0, cappedCount: 2, skippedCount: 0 });
    expect(deliveredChatCards).toHaveLength(3);

    const oneShotRow = await scoped
      .table('board_notification_rule_escalations')
      .where({ rule_id: oneShotRuleId, ticket_id: ticketId })
      .first();
    expect(Number(oneShotRow.reminder_count)).toBe(1);
  });

  it('enforces rule filters, delivery toggles, visibility, email opt-outs, and per-rule audience isolation', async () => {
    deniedUserIds.add(users.deniedTech);

    // Rule 1: strict filters, deliver_email=true, deliver_in_app=false, threshold 15m
    await insertEscalationRule({
      unassigned_escalation_minutes: 15,
      escalation_repeat_minutes: null,
      exclude_automated_alerts: true,
      filter_priority_ids: [highPriorityId],
      filter_category_ids: [netCategoryId],
      filter_ticket_origins: ['inbound_email', 'client_portal'],
      deliver_email: true,
      deliver_in_app: false,
      user_ids: [users.techA, users.deniedTech],
      email_addresses: ['triage-dl@msp.test'],
      chat_channels: [{ provider: 'mock_chat', channelId: 'ch-15m' }],
    });

    // Rule 2: same board, higher threshold 60m, deliver_email=false, deliver_in_app=true, distinct recipient techB
    await insertEscalationRule({
      unassigned_escalation_minutes: 60,
      escalation_repeat_minutes: null,
      deliver_email: false,
      deliver_in_app: true,
      user_ids: [users.techB, users.deniedTech],
      email_addresses: ['never-emailed@msp.test'],
      chat_channels: [{ provider: 'mock_chat', channelId: 'ch-60m' }],
    });

    const enteredAt = new Date('2026-12-09T10:00:00.000Z');
    // Non-matching tickets for Rule 1 (still candidates for unfiltered Rule 2 at 60m)
    await createTicketRow({ entered_at: enteredAt, source: 'ninjaone' });
    await createTicketRow({ entered_at: enteredAt, email_metadata: { automated: { isAutomated: true } } });
    await createTicketRow({ entered_at: enteredAt, priority_id: lowPriorityId });
    await createTicketRow({ entered_at: enteredAt, category_id: otherCategoryId });
    await createTicketRow({ entered_at: enteredAt, ticket_origin: 'internal' });

    // Matching ticket for Rule 1
    const matching = await createTicketRow({ entered_at: enteredAt });

    // At T+20m: only Rule 1 is due, and only for the single matching ticket!
    const at20 = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:20:00.000Z'),
    });
    expect(at20.sentCount).toBe(1);
    expect(at20.errorCount).toBe(0);

    // Rule 1 has deliver_in_app=false -> 0 in-app notifications; Rule 2 (techB) must not leak!
    expect(await scoped.table('internal_notifications').select('*')).toHaveLength(0);
    // Rule 1 emails techA + plain DL address; skips deniedTech; never emails techB
    expect(sentEmails.map((e) => e.to).sort()).toEqual(['techa@msp.example', 'triage-dl@msp.test']);
    expect(sentEmails.every((e) => e.entityId === matching.ticketId)).toBe(true);
    // Only ch-15m received a chat card (not ch-60m)
    expect(deliveredChatCards).toHaveLength(1);
    expect(deliveredChatCards[0].destination.channelId).toBe('ch-15m');

    // Now test user opt-out on Rule 1 with a fresh matching ticket and techA opted out of escalation email
    const subtypeRow = await scoped
      .table('notification_subtypes')
      .where({ name: ESCALATION_EMAIL_SUBTYPE })
      .first();
    await scoped.table('user_notification_preferences').insert({
      tenant,
      user_id: users.techA,
      subtype_id: subtypeRow.id,
      is_enabled: false,
    });
    sentEmails.length = 0;
    deliveredChatCards.length = 0;

    await createTicketRow({ entered_at: enteredAt });
    await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:20:00.000Z'),
    });
    // techA opted out of email; plain DL address still receives email
    expect(sentEmails.map((e) => e.to)).toEqual(['triage-dl@msp.test']);

    // Tenant-level subtype gate disabled -> suppresses ALL escalation emails (both users and plain addresses)
    await scoped.table('tenant_notification_subtype_settings').insert({
      tenant,
      subtype_id: subtypeRow.id,
      is_enabled: false,
    });
    sentEmails.length = 0;
    await createTicketRow({ entered_at: enteredAt });
    await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:20:00.000Z'),
    });
    expect(sentEmails).toHaveLength(0);
    await scoped.table('tenant_notification_subtype_settings').delete();

    // At T+60m: Rule 2 fires with deliver_email=false & deliver_in_app=true -> techB gets in-app, deniedTech skipped, 0 emails from Rule 2
    sentEmails.length = 0;
    deliveredChatCards.length = 0;
    await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T11:00:00.000Z'),
    });
    expect(sentEmails).toHaveLength(0);
    const inAppAll = await scoped.table('internal_notifications').select('user_id');
    expect(inAppAll.length).toBeGreaterThan(0);
    expect(inAppAll.every((row: any) => row.user_id === users.techB)).toBe(true);
    expect(deliveredChatCards.every((c) => c.destination.channelId === 'ch-60m')).toBe(true);
  });

  it('halts immediately once a ticket is assigned, marked is_closed, or moved to a closed status', async () => {
    await insertEscalationRule({
      unassigned_escalation_minutes: 15,
      escalation_repeat_minutes: 30,
      escalation_max_reminders: 5,
      user_ids: [users.techA],
    });

    const enteredAt = new Date('2026-12-09T10:00:00.000Z');
    const assignedTicket = await createTicketRow({ entered_at: enteredAt });
    const closedFlagTicket = await createTicketRow({ entered_at: enteredAt });
    const closedStatusTicket = await createTicketRow({ entered_at: enteredAt });

    // First sweep at T+20m sends reminder #1 for all 3 tickets
    const first = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:20:00.000Z'),
    });
    expect(first.sentCount).toBe(3);

    // Assign ticket 1, set is_closed=true on ticket 2, move ticket 3 to closed status (is_closed stays false)
    await scoped.table('tickets').where({ ticket_id: assignedTicket.ticketId }).update({ assigned_to: users.assignee });
    await scoped.table('tickets').where({ ticket_id: closedFlagTicket.ticketId }).update({ is_closed: true });
    await scoped.table('tickets').where({ ticket_id: closedStatusTicket.ticketId }).update({ status_id: closedStatusId });

    sentEmails.length = 0;
    await scoped.table('internal_notifications').delete();

    // Sweep at T+60m (well past repeat interval): zero candidates, zero sends
    const afterHalt = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T11:00:00.000Z'),
    });
    expect(afterHalt).toEqual({
      tenantId: tenant,
      candidateCount: 0,
      sentCount: 0,
      cappedCount: 0,
      skippedCount: 0,
      errorCount: 0,
    });
    expect(sentEmails).toHaveLength(0);
    expect(await scoped.table('internal_notifications').select('*')).toHaveLength(0);
  });

  it('resets tracking rows on TICKET_UNASSIGNED and clocks previously assigned tickets from unassignedAt', async () => {
    const ruleId = await insertEscalationRule({
      unassigned_escalation_minutes: 30,
      escalation_repeat_minutes: null,
      escalation_max_reminders: 1,
      user_ids: [users.techA],
      chat_channels: [{ provider: 'mock_chat', channelId: 'ch-reset' }],
    });

    // Scenario A: Ticket escalated and capped, then assigned & later unassigned via TICKET_UNASSIGNED
    const { ticketId: reOrphanedId } = await createTicketRow({
      entered_at: new Date('2026-12-09T10:00:00.000Z'),
    });

    const initialSweep = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T10:35:00.000Z'),
    });
    expect(initialSweep.sentCount).toBe(1);

    // Confirm capped before reset
    const cappedSweep = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T11:30:00.000Z'),
    });
    expect(cappedSweep.cappedCount).toBe(1);

    // Handle TICKET_UNASSIGNED at 12:00
    const unassignedAtA = new Date('2026-12-09T12:00:00.000Z');
    await handleTicketUnassignedEvent(makeUnassignedEvent(reOrphanedId, unassignedAtA), { db: testDb });

    const resetRow = await scoped
      .table('board_notification_rule_escalations')
      .where({ rule_id: ruleId, ticket_id: reOrphanedId })
      .first();
    expect(Number(resetRow.reminder_count)).toBe(0);
    expect(resetRow.last_sent_at).toBeNull();
    expect(new Date(resetRow.unassigned_since).toISOString()).toBe(unassignedAtA.toISOString());

    // Sweep at 12:15 (only 15m after unassignment) -> must NOT fire yet
    deliveredChatCards.length = 0;
    const beforeThresholdA = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T12:15:00.000Z'),
    });
    expect(beforeThresholdA).toMatchObject({ candidateCount: 1, sentCount: 0, skippedCount: 1, cappedCount: 0 });
    expect(deliveredChatCards).toHaveLength(0);

    // Sweep at 12:30 (30m after unassignment) -> fires again from reminder #1
    const afterThresholdA = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T12:30:00.000Z'),
    });
    expect(afterThresholdA).toMatchObject({ candidateCount: 1, sentCount: 1, cappedCount: 0, skippedCount: 0 });
    expect(deliveredChatCards).toHaveLength(1);
    expect(deliveredChatCards[0].escalation).toMatchObject({
      reminderCount: 1,
      elapsedMinutes: 30,
      unassignedSince: unassignedAtA.toISOString(),
    });

    // Scenario B: Ticket created ASSIGNED 5 hours ago, then unassigned now via TICKET_UNASSIGNED
    // Must wait full 30m from unassignedAt instead of firing immediately off entered_at!
    const { ticketId: oldAssignedId } = await createTicketRow({
      entered_at: new Date('2026-12-09T07:00:00.000Z'),
      assigned_to: users.assignee,
    });
    const unassignedAtB = new Date('2026-12-09T13:00:00.000Z');
    await scoped.table('tickets').where({ ticket_id: oldAssignedId }).update({ assigned_to: null });
    await handleTicketUnassignedEvent(makeUnassignedEvent(oldAssignedId, unassignedAtB), { db: testDb });

    deliveredChatCards.length = 0;
    // At 13:10 (10m after unassign, 6h10m after entered_at): must NOT fire yet
    const earlyB = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T13:10:00.000Z'),
    });
    expect(earlyB.sentCount).toBe(0);
    expect(deliveredChatCards).toHaveLength(0);

    // At 13:30 (30m after unassign): fires reminder #1 with elapsedMinutes === 30
    const dueB = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db: testDb,
      now: new Date('2026-12-09T13:30:00.000Z'),
    });
    expect(dueB.sentCount).toBe(1);
    expect(deliveredChatCards).toHaveLength(1);
    expect(deliveredChatCards[0].ticket.ticketId).toBe(oldAssignedId);
    expect(deliveredChatCards[0].escalation).toMatchObject({
      reminderCount: 1,
      elapsedMinutes: 30,
      unassignedSince: unassignedAtB.toISOString(),
    });
  });

  it('isolates provider/email failures, logs safe structured counts without sensitive content, and fast-exits when no rules exist', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const warnSpy = vi.spyOn(logger, 'warn');
    const errorSpy = vi.spyOn(logger, 'error');

    try {
      // 1. Tenant with no escalation rules fast-exits cleanly with zero counts
      const emptyResult = await runBoardUnassignedEscalationSweep({
        tenantId: emptyTenant,
        db: testDb,
        now: new Date('2026-12-09T10:30:00.000Z'),
      });
      expect(emptyResult).toEqual({
        tenantId: emptyTenant,
        candidateCount: 0,
        sentCount: 0,
        cappedCount: 0,
        skippedCount: 0,
        errorCount: 0,
      });

      // 2. Fault isolation: chat provider throws on ch-fail and returns failed on ch-status-fail,
      //    email fails on techA, while ch-ok, plain DL email, in-app notification, and ticket #2 all succeed.
      await insertEscalationRule({
        unassigned_escalation_minutes: 15,
        escalation_repeat_minutes: null,
        user_ids: [users.techA],
        email_addresses: ['ok-dl@msp.test'],
        chat_channels: [
          { provider: 'mock_chat', channelId: 'ch-fail' },
          { provider: 'mock_chat', channelId: 'ch-status-fail' },
          { provider: 'mock_chat', channelId: 'ch-ok' },
        ],
      });

      const secretBody = 'TOP_SECRET_TICKET_BODY_DO_NOT_LOG_98765';
      await createTicketRow({
        entered_at: new Date('2026-12-09T10:00:00.000Z'),
        attributes: JSON.stringify({ description: secretBody }),
      });
      await createTicketRow({
        entered_at: new Date('2026-12-09T10:00:00.000Z'),
        attributes: JSON.stringify({ description: secretBody }),
      });

      deliverChatTicketCardMock.mockImplementation(async (payload: ChatTicketCardPayload) => {
        if (payload.destination.channelId === 'ch-fail') {
          throw new Error('Provider timeout');
        }
        if (payload.destination.channelId === 'ch-status-fail') {
          return {
            status: 'failed',
            errorCode: 'bot_not_installed',
            errorMessage: 'Bot not installed in channel',
            retryable: false,
          };
        }
        deliveredChatCards.push(payload);
        return { status: 'delivered', providerMessageId: `ok-${deliveredChatCards.length}` };
      });
      sendEventEmailMock.mockImplementation(async (params: SendEmailParams) => {
        if (params.to === 'techa@msp.example') {
          throw new Error('SMTP 421 temporary failure');
        }
        sentEmails.push(params);
      });

      infoSpy.mockClear();
      warnSpy.mockClear();
      errorSpy.mockClear();

      const faultResult = await runBoardUnassignedEscalationSweep({
        tenantId: tenant,
        db: testDb,
        now: new Date('2026-12-09T10:20:00.000Z'),
      });

      // Both tickets claimed & dispatched; each ticket had 2 chat errors + 1 email error = 6 total errors
      expect(faultResult).toEqual({
        tenantId: tenant,
        candidateCount: 2,
        sentCount: 2,
        cappedCount: 0,
        skippedCount: 0,
        errorCount: 6,
      });

      // Other channels & recipients still succeeded for both tickets
      expect(deliveredChatCards).toHaveLength(2);
      expect(deliveredChatCards.every((c) => c.destination.channelId === 'ch-ok')).toBe(true);
      expect(sentEmails).toHaveLength(2);
      expect(sentEmails.every((e) => e.to === 'ok-dl@msp.test')).toBe(true);
      expect(await scoped.table('internal_notifications').where({ user_id: users.techA })).toHaveLength(2);

      // Structured info summary emitted with counts
      const summaryCall = infoSpy.mock.calls.find(
        ([msg, meta]) =>
          typeof msg === 'string' &&
          msg.includes('[BoardUnassignedEscalationSweep]') &&
          (meta as Record<string, unknown> | undefined)?.tenantId === tenant
      );
      expect(summaryCall).toBeDefined();
      expect(summaryCall![1]).toMatchObject({
        tenantId: tenant,
        candidateCount: 2,
        sentCount: 2,
        cappedCount: 0,
        skippedCount: 0,
        errorCount: 6,
      });

      // Verify zero sweep logs contain ticket description body or recipient email addresses
      const allSweepLogPayloads = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .filter(([msg]) => typeof msg === 'string' && msg.includes('[BoardUnassignedEscalationSweep]'))
        .map((args) => JSON.stringify(args))
        .join('\n');
      expect(allSweepLogPayloads).not.toContain(secretBody);
      expect(allSweepLogPayloads).not.toContain('techa@msp.example');
      expect(allSweepLogPayloads).not.toContain('ok-dl@msp.test');
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
