import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { destroyTenantConnection, runWithTenant, tenantDb } from '@alga-psa/db';
import {
  clearChatChannelProvidersForTest,
  type ChatChannelProviderListResult,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import { MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID } from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsChatChannelProvider';
import { upsertTeamsChannelConversationReference } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';
import { resetTeamsBotTokenCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotConnector';
import { resetTeamsBotCredentialsCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials';
import { TEAMS_ADAPTIVE_CARD_CONTENT_TYPE } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsAdaptiveCards';
import * as eeChatChannelSeam from '../../../../ee/server/src/lib/notifications/chatChannelProviders';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import type { SendEmailParams } from '../../lib/notifications/sendEventEmail';

/**
 * T020 (F035, F036, F037, F038) — Full plan end-to-end smoke integration test.
 *
 * Exercises the complete Board Notification Rules -> EE ChatChannelProvider ->
 * Microsoft Teams Adaptive Card -> In-App + Mobile Push -> Email suppression ->
 * Unassigned Escalation Sweep lifecycle against local Postgres, mocking ONLY
 * external HTTP/transport boundaries (Bot Framework, Microsoft Graph, SMTP,
 * and Expo Push).
 */

interface RecordedEmail {
  to: string;
  template: string;
  subject?: string;
}

interface RecordedPushMessage {
  to: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
}

interface RecordedBotChannelPost {
  url: string;
  body: {
    channelData?: { channel?: { id?: string } };
    tenantId?: string;
    activity?: {
      type?: string;
      summary?: string;
      attachments?: Array<{ contentType?: string; content?: Record<string, unknown> }>;
    };
  };
}

const E2E_TEST_DB = 'test_database_board_notif_chat_e2e';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const BOT_TENANT_AAD = 'bot-tenant-t020';
const TOKEN_URL = `https://login.microsoftonline.com/${BOT_TENANT_AAD}/oauth2/v2.0/token`;
const TEAM_AAD_ID = '11111111-2222-4333-8444-555555555555';
const CHANNEL_TRIAGE_ID = '19:t020-customer-triage@thread.tacv2';
const HOOK_TIMEOUT = 900_000;

const hoisted = vi.hoisted(() => {
  process.env.EDITION = 'enterprise';
  return {
    db: null as Knex | null,
    tenant: '',
    authUser: null as { user_id: string; user_type: string; tenant: string } | null,
    sentEmails: [] as RecordedEmail[],
    sentPushMessages: [] as RecordedPushMessage[],
    pendingPushPromises: [] as Array<Promise<unknown>>,
    pendingChatDeliveryPromises: [] as Array<Promise<unknown>>,
  };
});

// Wire the CE-to-EE chat channel seam to the real EE provider implementation.
vi.mock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', async () => {
  return await import('../../../../ee/server/src/lib/notifications/chatChannelProviders');
});

// Track fire-and-forget chat-channel delivery promises dispatched by subscribers so tests
// can deterministically await completion (including writeTeamsDeliveryRow) before asserting DB state.
vi.mock('@alga-psa/notifications/realtime/chatChannelDelivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/notifications/realtime/chatChannelDelivery')>();
  return {
    ...actual,
    deliverChatTicketCard: vi.fn((...args: Parameters<typeof actual.deliverChatTicketCard>) => {
      const promise = actual.deliverChatTicketCard(...args);
      hoisted.pendingChatDeliveryPromises.push(promise);
      return promise;
    }),
  };
});

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isEnterprise: true,
}));

vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: async () => hoisted.db,
}));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: hoisted.db, tenant: tenant || hoisted.tenant }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async (tenant?: string) => ({
      knex: hoisted.db,
      tenant: tenant || hoisted.tenant,
    })),
    getConnection: vi.fn(async () => hoisted.db),
    getUserWithRoles: async (userId: string, tenant: string) => {
      const user = await actual.tenantDb(hoisted.db!, tenant).table('users').where({ user_id: userId }).first();
      return user ? { ...user, roles: [] } : null;
    },
  };
});

vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async (tenant?: string) => ({
    knex: hoisted.db,
    tenant: tenant || hoisted.tenant,
  })),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) =>
    action(hoisted.authUser, { tenant: hoisted.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) =>
    action(hoisted.authUser, { tenant: hoisted.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tickets/lib/ticketRecordAuthorization')>()),
  authorizeTicketRecordAccess: vi.fn(async () => ({})),
}));

// Mock external SMTP email transport.
vi.mock('../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: SendEmailParams) => {
    hoisted.sentEmails.push({
      to: params.to,
      template: params.template,
      subject: params.subject,
    });
    return [params.to];
  }),
}));

// Mock external Expo Push HTTP transport (keep pushTokenService + pushNotificationDispatcher real).
vi.mock('expo-server-sdk', () => {
  class MockExpo {
    chunkPushNotifications(messages: RecordedPushMessage[]) {
      return [messages];
    }
    async sendPushNotificationsAsync(chunk: RecordedPushMessage[]) {
      hoisted.sentPushMessages.push(...chunk);
      return chunk.map(() => ({ status: 'ok', id: uuidv4() }));
    }
    static isExpoPushToken(token: string) {
      return typeof token === 'string' && token.startsWith('ExponentPushToken[');
    }
  }
  return { default: MockExpo, __esModule: true };
});

// Intercept Redis pub/sub broadcasts so the test needs no live Redis listener.
vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastNotification: vi.fn(async () => undefined),
  broadcastNotificationRead: vi.fn(async () => undefined),
  broadcastAllNotificationsRead: vi.fn(async () => undefined),
  broadcastUnreadCount: vi.fn(async () => undefined),
}));

function blockNote(text: string): string {
  return JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text }] }]);
}

describe('T020: Board notification rules + Microsoft Teams chat channel E2E smoke (integration)', () => {
  let db: Knex;
  let migrationsDir: string;
  let previousEdition: string | undefined;
  let previousDbNameServer: string | undefined;
  let previousBotAppId: string | undefined;
  let previousBotTenantId: string | undefined;
  let previousBotPassword: string | undefined;

  let tenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let clientId: string;
  let contactId: string;
  let boardId: string;
  let newStatusId: string;
  let escalatedStatusId: string;
  let highPriorityId: string;
  let adminUserId: string;
  let dispatchTechId: string;
  let botPosts: RecordedBotChannelPost[];

  let listAvailableChatNotificationChannelsAction: typeof import('../../../../packages/tickets/src/actions/board-actions/boardNotificationActions')['listAvailableChatNotificationChannelsAction'];
  let saveBoardNotificationSettings: typeof import('../../../../packages/tickets/src/actions/board-actions/boardNotificationActions')['saveBoardNotificationSettings'];
  let getBoardNotificationSettings: typeof import('../../../../packages/tickets/src/actions/board-actions/boardNotificationActions')['getBoardNotificationSettings'];
  let emailCreated: (event: any) => Promise<void>;
  let emailStatus: (event: any) => Promise<void>;
  let emailComment: (event: any) => Promise<void>;
  let inAppCreated: (event: any, opts?: any) => Promise<void>;
  let inAppStatus: (event: any, opts?: any) => Promise<void>;
  let inAppComment: (event: any, opts?: any) => Promise<void>;
  let runBoardUnassignedEscalationSweep: typeof import('../../lib/notifications/boardUnassignedEscalationSweep')['runBoardUnassignedEscalationSweep'];
  let TicketModel: typeof import('../../../../shared/models/ticketModel')['TicketModel'];

  async function flushPendingDeliveries(): Promise<void> {
    while (
      hoisted.pendingPushPromises.length > 0 ||
      hoisted.pendingChatDeliveryPromises.length > 0
    ) {
      const batch = [
        ...hoisted.pendingPushPromises.splice(0),
        ...hoisted.pendingChatDeliveryPromises.splice(0),
      ];
      await Promise.allSettled(batch);
    }
  }

  beforeAll(async () => {
    previousEdition = process.env.EDITION;
    previousDbNameServer = process.env.DB_NAME_SERVER;
    previousBotAppId = process.env.TEAMS_BOT_APP_ID;
    previousBotTenantId = process.env.TEAMS_BOT_APP_TENANT_ID;
    previousBotPassword = process.env.TEAMS_BOT_APP_PASSWORD;

    process.env.EDITION = 'enterprise';
    process.env.TEAMS_BOT_APP_ID = 't020-bot-app-id';
    process.env.TEAMS_BOT_APP_TENANT_ID = BOT_TENANT_AAD;
    process.env.TEAMS_BOT_APP_PASSWORD = 't020-bot-secret';

    migrationsDir = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName: E2E_TEST_DB,
      migrationsDir,
    });
    process.env.DB_NAME_SERVER = E2E_TEST_DB;
    hoisted.db = db;
    await destroyTenantConnection();

    tenant = await createTenant(db, `T020BoardChatE2E ${uuidv4().slice(0, 6)}`);
    hoisted.tenant = tenant;
    scoped = tenantDb(db, tenant);

    clientId = await createClient(db, tenant, 'Contoso Manufacturing');
    contactId = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactId,
      full_name: 'Pat Customer',
      email: 'pat@contoso.example',
      client_id: clientId,
    });

    adminUserId = await createUser(db, tenant, {
      email: 'admin-t020@msp.example',
      first_name: 'Avery',
      last_name: 'Admin',
      user_type: 'internal',
    });
    dispatchTechId = await createUser(db, tenant, {
      email: 'dispatch-t020@msp.example',
      first_name: 'Devon',
      last_name: 'Dispatch',
      user_type: 'internal',
    });
    hoisted.authUser = { user_id: adminUserId, user_type: 'internal', tenant };

    boardId = uuidv4();
    newStatusId = uuidv4();
    escalatedStatusId = uuidv4();
    highPriorityId = uuidv4();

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
    await scoped.table('priorities').insert({
      tenant,
      priority_id: highPriorityId,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#e11d48',
      created_by: adminUserId,
    });

    // Register the real mobile push post-creation hook so in-app notifications trigger Expo push.
    const { registerInternalNotificationHook } = await import('@alga-psa/notifications');
    const { triggerPushForNotification } = await import('../../lib/pushNotifications/pushNotificationDispatcher');
    const { upsertPushToken } = await import('../../lib/pushNotifications/pushTokenService');
    registerInternalNotificationHook((notification) => {
      hoisted.pendingPushPromises.push(triggerPushForNotification(notification));
    });
    await upsertPushToken(
      tenant,
      dispatchTechId,
      'dev-t020',
      'ExponentPushToken[t020-dispatch-device]',
      'ios',
      '2.2.0',
      'low'
    );

    const actionsMod = await import('../../../../packages/tickets/src/actions/board-actions/boardNotificationActions');
    listAvailableChatNotificationChannelsAction = actionsMod.listAvailableChatNotificationChannelsAction;
    saveBoardNotificationSettings = actionsMod.saveBoardNotificationSettings;
    getBoardNotificationSettings = actionsMod.getBoardNotificationSettings;

    const emailMod = await import('../../lib/eventBus/subscribers/ticketEmailSubscriber');
    emailCreated = emailMod.ticketEmailSubscriberTestHarness.handleTicketCreated;
    emailStatus = emailMod.ticketEmailSubscriberTestHarness.handleTicketStatusChanged;
    emailComment = emailMod.ticketEmailSubscriberTestHarness.handleTicketCommentAdded;

    const inAppMod = await import('../../lib/eventBus/subscribers/internalNotificationSubscriber');
    inAppCreated = inAppMod.internalNotificationSubscriberTestHarness.handleTicketCreated;
    inAppStatus = inAppMod.internalNotificationSubscriberTestHarness.handleTicketStatusChanged;
    inAppComment = inAppMod.internalNotificationSubscriberTestHarness.handleTicketCommentAdded;

    const sweepMod = await import('../../lib/notifications/boardUnassignedEscalationSweep');
    runBoardUnassignedEscalationSweep = sweepMod.runBoardUnassignedEscalationSweep;

    ({ TicketModel } = await import('../../../../shared/models/ticketModel'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    vi.unstubAllGlobals();
    clearChatChannelProvidersForTest();
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();

    if (previousEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = previousEdition;

    if (previousDbNameServer === undefined) delete process.env.DB_NAME_SERVER;
    else process.env.DB_NAME_SERVER = previousDbNameServer;

    if (previousBotAppId === undefined) delete process.env.TEAMS_BOT_APP_ID;
    else process.env.TEAMS_BOT_APP_ID = previousBotAppId;

    if (previousBotTenantId === undefined) delete process.env.TEAMS_BOT_APP_TENANT_ID;
    else process.env.TEAMS_BOT_APP_TENANT_ID = previousBotTenantId;

    if (previousBotPassword === undefined) delete process.env.TEAMS_BOT_APP_PASSWORD;
    else process.env.TEAMS_BOT_APP_PASSWORD = previousBotPassword;

    await destroyTenantConnection().catch(() => undefined);
    await db?.destroy().catch(() => undefined);
    if (migrationsDir) {
      await rm(migrationsDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  beforeEach(async () => {
    hoisted.sentEmails.length = 0;
    hoisted.sentPushMessages.length = 0;
    hoisted.pendingPushPromises.length = 0;
    hoisted.pendingChatDeliveryPromises.length = 0;
    botPosts = [];

    clearChatChannelProvidersForTest();
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();

    await scoped.table('teams_notification_deliveries').delete();
    await scoped.table('teams_conversation_references').delete();
    await scoped.table('teams_integrations').delete();
    await scoped.table('internal_notifications').delete();
    await scoped.table('board_notification_rule_escalations').delete();
    await scoped.table('board_notification_rules').delete();
    await scoped.table('comments').delete();
    await scoped.table('tickets').delete();

    // Seed active Teams integration with channel_bot enabled and interactive actions allowed.
    await scoped.table('teams_integrations').insert({
      tenant,
      install_status: 'active',
      enabled_capabilities: JSON.stringify(['personal_bot', 'channel_bot']),
      notification_categories: JSON.stringify(['new_ticket', 'assignment', 'customer_reply', 'escalation']),
      allowed_actions: JSON.stringify(['assign_ticket', 'change_status', 'add_note', 'reply_to_contact']),
      app_id: 't020-bot-app-id',
      package_metadata: JSON.stringify({ baseUrl: 'https://psa.t020.example.test' }),
    });

    // Seed trusted bot-installed channel conversation reference.
    await upsertTeamsChannelConversationReference({
      tenantId: tenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: CHANNEL_TRIAGE_ID, conversationType: 'channel' },
        channelData: {
          tenant: { id: BOT_TENANT_AAD },
          team: { id: TEAM_AAD_ID, name: 'Service Desk' },
          channel: { id: CHANNEL_TRIAGE_ID, name: 'Customer Triage' },
        },
      },
    });

    // Mock only external HTTP calls (Bot Framework token + channel post; Graph calls return 403 so bot-observed fallback is used cleanly).
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === TOKEN_URL) {
        return new Response(JSON.stringify({ access_token: 'bot-token-t020', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === `${SERVICE_URL}v3/conversations`) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as RecordedBotChannelPost['body'];
        botPosts.push({ url, body: parsed });
        const idx = botPosts.length;
        return new Response(
          JSON.stringify({
            id: `${CHANNEL_TRIAGE_ID};messageid=t020-${idx}`,
            activityId: `t020-activity-${idx}`,
          }),
          {
            status: 201,
            headers: { 'Content-Type': 'application/json', 'x-ms-request-id': `req-t020-${idx}` },
          }
        );
      }

      // Graph endpoints (no Microsoft profile seeded for tenant -> fallback to bot-observed channels).
      return new Response(JSON.stringify({ error: { code: 'Authorization_RequestDenied' } }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  const boardRuleEmails = () =>
    hoisted.sentEmails.filter(
      (email) =>
        email.to === 'dispatch-t020@msp.example' ||
        email.template.toLowerCase().includes('board')
    );

  async function createTicketRow(extra: Record<string, unknown> = {}): Promise<{
    ticketId: string;
    ticketNumber: string;
  }> {
    const ticketId = uuidv4();
    const ticketNumber = `T-${uuidv4().slice(0, 6).toUpperCase()}`;
    await scoped.table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: ticketNumber,
      title: 'VPN gateway unreachable for branch office',
      attributes: JSON.stringify({ description: 'Users cannot reach the primary VPN gateway.' }),
      client_id: clientId,
      contact_name_id: contactId,
      board_id: boardId,
      status_id: newStatusId,
      priority_id: highPriorityId,
      ticket_origin: 'inbound_email',
      source: 'email',
      is_closed: false,
      assigned_to: null,
      entered_by: adminUserId,
      entered_at: new Date('2026-12-10T10:00:00.000Z'),
      updated_at: new Date('2026-12-10T10:00:00.000Z'),
      ...extra,
    });
    return { ticketId, ticketNumber };
  }

  it('executes full plan chain: channel discovery -> rule save/load -> create/filter/status/reply/escalation -> stop on assign', async () => {
    // 1. Register MicrosoftTeamsChatChannelProvider via the EE seam and verify human-readable channel options.
    await eeChatChannelSeam.ensureChatChannelProvidersRegistered();
    const providersResult = await listAvailableChatNotificationChannelsAction();
    expect(Array.isArray(providersResult)).toBe(true);
    const providers = providersResult as ChatChannelProviderListResult[];

    const teamsProvider = providers.find((p) => p.provider === MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID);
    expect(teamsProvider).toBeDefined();
    expect(teamsProvider!.displayName).toBe('Microsoft Teams');
    expect(teamsProvider!.configured).toBe(true);
    expect(teamsProvider!.available).toBe(true);
    expect(teamsProvider!.channels).toHaveLength(1);
    const triageChannel = teamsProvider!.channels[0];
    expect(triageChannel.displayName).toBe('Service Desk / Customer Triage');
    expect(triageChannel.displayName).not.toContain('@thread.tacv2');
    expect(triageChannel.displayName).not.toContain(TEAM_AAD_ID);
    expect(triageChannel.ready).toBe(true);

    // 2. Save filtered Board Notification Rule targeting the Teams channel (Email off, Push on, escalation 15m).
    const saved = await saveBoardNotificationSettings(boardId, {
      rules: [
        {
          notify_on_create: true,
          notify_on_customer_reply: true,
          status_ids: [escalatedStatusId],
          only_when_unassigned: true,
          exclude_automated_alerts: true,
          deliver_email: false,
          deliver_in_app: true,
          unassigned_escalation_minutes: 15,
          escalation_repeat_minutes: 15,
          escalation_max_reminders: 3,
          user_ids: [dispatchTechId],
          team_ids: [],
          email_addresses: [],
          chat_channels: [
            {
              provider: triageChannel.provider,
              channelId: triageChannel.channelId,
              containerId: triageChannel.containerId,
              displayName: triageChannel.displayName,
            },
          ],
          is_enabled: true,
        },
      ],
      default_watcher_user_ids: [],
    });
    expect('actionError' in saved || 'permissionError' in saved).toBe(false);

    // Verify round-trip persistence via getBoardNotificationSettings.
    const reloaded = await getBoardNotificationSettings(boardId);
    expect('actionError' in reloaded || 'permissionError' in reloaded).toBe(false);
    if ('rules' in reloaded) {
      expect(reloaded.rules).toHaveLength(1);
      expect(reloaded.rules[0]).toMatchObject({
        notify_on_create: true,
        notify_on_customer_reply: true,
        status_ids: [escalatedStatusId],
        only_when_unassigned: true,
        exclude_automated_alerts: true,
        deliver_email: false,
        deliver_in_app: true,
        unassigned_escalation_minutes: 15,
        escalation_repeat_minutes: 15,
        escalation_max_reminders: 3,
        user_ids: [dispatchTechId],
        chat_channels: [
          {
            provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
            channelId: CHANNEL_TRIAGE_ID,
            containerId: TEAM_AAD_ID,
            displayName: 'Service Desk / Customer Triage',
          },
        ],
      });
    }

    // 3a. Automated/RMM ticket is filtered out by exclude_automated_alerts -> zero channel posts, push, or email.
    const automatedTicket = await createTicketRow({
      source: 'ninjaone',
      title: 'Automated CPU spike alert',
    });
    await runWithTenant(tenant, async () => {
      const event = {
        id: uuidv4(),
        eventType: 'TICKET_CREATED',
        payload: { tenantId: tenant, ticketId: automatedTicket.ticketId },
      };
      await inAppCreated(event);
      await emailCreated(event);
    });
    await flushPendingDeliveries();
    expect(botPosts).toHaveLength(0);
    expect(hoisted.sentPushMessages).toHaveLength(0);
    expect(boardRuleEmails()).toHaveLength(0);

    // 3b. Unassigned customer ticket created -> Teams interactive Adaptive Card + in-app/push, email suppressed.
    const customerTicket = await createTicketRow();
    await runWithTenant(tenant, async () => {
      const event = {
        id: uuidv4(),
        eventType: 'TICKET_CREATED',
        payload: { tenantId: tenant, ticketId: customerTicket.ticketId },
      };
      await inAppCreated(event);
      await emailCreated(event);
    });
    await flushPendingDeliveries();

    expect(botPosts).toHaveLength(1);
    const createdCardAttachment = botPosts[0].body.activity?.attachments?.[0];
    expect(createdCardAttachment?.contentType).toBe(TEAMS_ADAPTIVE_CARD_CONTENT_TYPE);
    expect(JSON.stringify(createdCardAttachment?.content)).toContain('Claim & Acknowledge');
    expect(JSON.stringify(createdCardAttachment?.content)).toContain(customerTicket.ticketNumber);

    const createdDeliveries = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_type: 'channel', category: 'new_ticket' });
    expect(createdDeliveries).toHaveLength(1);
    expect(createdDeliveries[0].status).toBe('delivered');
    expect(createdDeliveries[0].destination_id).toBe(CHANNEL_TRIAGE_ID);

    const inAppAfterCreate = await scoped
      .table('internal_notifications')
      .where({ user_id: dispatchTechId, template_name: 'ticket-board-created' });
    expect(inAppAfterCreate).toHaveLength(1);
    expect(hoisted.sentPushMessages).toHaveLength(1);
    expect(hoisted.sentPushMessages[0].to).toBe('ExponentPushToken[t020-dispatch-device]');
    expect(boardRuleEmails()).toHaveLength(0);

    // 3c. Ticket enters configured Escalated status -> status card posted to channel, push fires, email suppressed.
    await scoped.table('tickets').where({ ticket_id: customerTicket.ticketId }).update({
      status_id: escalatedStatusId,
      updated_at: new Date('2026-12-10T10:05:00.000Z'),
    });
    await runWithTenant(tenant, async () => {
      const event = {
        id: uuidv4(),
        eventType: 'TICKET_STATUS_CHANGED',
        payload: {
          tenantId: tenant,
          ticketId: customerTicket.ticketId,
          oldStatusId: newStatusId,
          newStatusId: escalatedStatusId,
        },
      };
      await inAppStatus(event);
      await emailStatus(event);
    });
    await flushPendingDeliveries();

    expect(botPosts).toHaveLength(2);
    const statusDeliveries = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_type: 'channel', category: 'status_entered' });
    expect(statusDeliveries).toHaveLength(1);
    expect(statusDeliveries[0].status).toBe('delivered');
    expect(hoisted.sentPushMessages).toHaveLength(2);
    expect(boardRuleEmails()).toHaveLength(0);

    // 3d. Customer replies to ticket -> customer-reply card posted to channel, push fires, email suppressed.
    const replyContent = blockNote('Still down across the whole second floor.');
    const createdComment = await db.transaction((trx) =>
      TicketModel.createComment(
        {
          ticket_id: customerTicket.ticketId,
          content: replyContent,
          is_internal: false,
          is_resolution: false,
          author_type: 'contact',
          contact_id: contactId,
        } as any,
        tenant,
        trx
      )
    );
    await runWithTenant(tenant, async () => {
      const event = {
        id: uuidv4(),
        eventType: 'TICKET_COMMENT_ADDED',
        timestamp: '2026-12-10T10:08:00.000Z',
        payload: {
          tenantId: tenant,
          ticketId: customerTicket.ticketId,
          actorType: 'SYSTEM',
          comment: {
            id: createdComment.comment_id,
            content: replyContent,
            author: 'Pat Customer',
            isInternal: false,
          },
        },
      };
      await inAppComment(event);
      await emailComment(event);
    });
    await flushPendingDeliveries();

    expect(botPosts).toHaveLength(3);
    const replyDeliveries = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_type: 'channel', category: 'customer_reply' });
    expect(replyDeliveries).toHaveLength(1);
    expect(replyDeliveries[0].status).toBe('delivered');
    expect(hoisted.sentPushMessages).toHaveLength(3);
    expect(boardRuleEmails()).toHaveLength(0);

    // 3e. Unassigned escalation sweep runs past 15-minute threshold -> escalation card posted, push fires, email suppressed.
    const escalationResult = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db,
      now: new Date('2026-12-10T10:20:00.000Z'),
    });
    await flushPendingDeliveries();

    expect(escalationResult.sentCount).toBe(1);
    expect(escalationResult.errorCount).toBe(0);
    expect(botPosts).toHaveLength(4);
    const escalationDeliveries = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_type: 'channel', category: 'escalation' });
    expect(escalationDeliveries).toHaveLength(1);
    expect(escalationDeliveries[0].status).toBe('delivered');
    expect(hoisted.sentPushMessages).toHaveLength(4);
    expect(boardRuleEmails()).toHaveLength(0);

    // 3f. Assign ticket -> subsequent escalation sweep stops sending reminders.
    await scoped.table('tickets').where({ ticket_id: customerTicket.ticketId }).update({
      assigned_to: dispatchTechId,
      updated_at: new Date('2026-12-10T10:22:00.000Z'),
    });
    const postAssignResult = await runBoardUnassignedEscalationSweep({
      tenantId: tenant,
      db,
      now: new Date('2026-12-10T10:45:00.000Z'),
    });
    await flushPendingDeliveries();

    expect(postAssignResult.sentCount).toBe(0);
    expect(botPosts).toHaveLength(4);
    expect(hoisted.sentPushMessages).toHaveLength(4);
    expect(boardRuleEmails()).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('verifies docs/integrations/teams-setup.md removes stale paid add-on claim and documents Graph channel-discovery permissions', () => {
    const setupDocPath = path.resolve(__dirname, '../../../../docs/integrations/teams-setup.md');
    const doc = fs.readFileSync(setupDocPath, 'utf8');

    expect(doc).toContain('no separate paid add-on');
    expect(doc).not.toMatch(/requires?\s+(a\s+)?paid\s+add-on/i);
    expect(doc).toContain('Team.ReadBasic.All');
    expect(doc).toContain('Channel.ReadBasic.All');
  });
});
