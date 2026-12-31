import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';

const dbRef = vi.hoisted(() => ({
  knex: null as Knex | null,
}));

const {
  mockSendPushNotificationsAsync,
  mockBroadcastNotification,
  mockPublishEvent,
} = vi.hoisted(() => ({
  mockSendPushNotificationsAsync: vi.fn(),
  mockBroadcastNotification: vi.fn(async () => undefined),
  mockPublishEvent: vi.fn(async () => undefined),
}));

// Route server DB lookups (pushTokenService, workflowInAppNotificationSubscriber)
// to the real per-suite Postgres test database created below.
vi.mock('../../lib/db/db', () => ({
  getConnection: vi.fn(async () => {
    if (!dbRef.knex) throw new Error('Test DB connection not initialized');
    return dbRef.knex;
  }),
}));

// Mock only the external Expo Push HTTP network call; keep token validation and chunking real.
vi.mock('expo-server-sdk', () => {
  class MockExpo {
    chunkPushNotifications(messages: unknown[]) {
      return [messages];
    }
    sendPushNotificationsAsync(...args: unknown[]) {
      return mockSendPushNotificationsAsync(...args);
    }
    static isExpoPushToken(token: string) {
      return typeof token === 'string' && token.startsWith('ExponentPushToken[');
    }
  }
  return { default: MockExpo, __esModule: true };
});

// Intercept Redis pub/sub broadcast so tests can assert realtime broadcasts without Redis subscribers.
vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastNotification: (...args: unknown[]) => mockBroadcastNotification(...args),
  broadcastNotificationRead: vi.fn(async () => undefined),
  broadcastAllNotificationsRead: vi.fn(async () => undefined),
  broadcastUnreadCount: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: unknown[]) => mockPublishEvent(...args),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import {
  broadcastNotification,
  registerInternalNotificationHook,
  runPostCreationHooks,
} from '@alga-psa/notifications';
import {
  getActionRegistryV2,
  registerWorkflowInAppNotificationDispatcher,
  registerWorkflowInAppNotificationEventPublisher,
  resetWorkflowInAppNotificationDispatcher,
} from '@alga-psa/shared/workflow/runtime';
import { registerNotificationActions } from '../../../../shared/workflow/runtime/actions/businessOperations/notifications';
import { upsertPushToken } from '../../lib/pushNotifications/pushTokenService';
import { triggerPushForNotification } from '../../lib/pushNotifications/pushNotificationDispatcher';
import { handleWorkflowInAppNotificationCreated } from '../../lib/eventBus/subscribers/workflowInAppNotificationSubscriber';

const describeDb = await describeWithDb();

async function createTestUser(db: Knex, tenantId: string): Promise<string> {
  const userId = uuidv4();
  await tenantDb(db, tenantId).table('users').insert({
    user_id: userId,
    tenant: tenantId,
    username: `push.test.${userId}`,
    first_name: 'Push',
    last_name: 'Tech',
    email: `push-test-${userId.slice(0, 8)}@example.com`,
    hashed_password: 'hashed_password_here',
    created_at: new Date(),
    two_factor_enabled: false,
    is_google_user: false,
    is_inactive: false,
    user_type: 'internal',
  });
  return userId;
}

async function createTestWorkflowRun(db: Knex, tenantId: string, actorUserId: string): Promise<string> {
  const workflowId = uuidv4();
  const runId = uuidv4();
  const now = new Date().toISOString();

  await tenantDb(db, tenantId).table('workflow_definitions').insert({
    workflow_id: workflowId,
    tenant: tenantId,
    name: `Push test workflow ${workflowId.slice(0, 8)}`,
    payload_schema_ref: 'payload.TicketCreated.v1',
    draft_definition: JSON.stringify({ nodes: [], edges: [] }),
    draft_version: 1,
    status: 'published',
    created_by: actorUserId,
    updated_by: actorUserId,
    created_at: now,
    updated_at: now,
  });

  await tenantDb(db, tenantId).table('workflow_definition_versions').insert({
    version_id: uuidv4(),
    workflow_id: workflowId,
    tenant: tenantId,
    version: 1,
    definition_json: JSON.stringify({ nodes: [], edges: [] }),
    published_by: actorUserId,
    published_at: now,
    created_at: now,
    updated_at: now,
  });

  await tenantDb(db, tenantId).table('workflow_runs').insert({
    run_id: runId,
    workflow_id: workflowId,
    tenant: tenantId,
    workflow_version: 1,
    status: 'running',
    started_at: now,
    updated_at: now,
  });

  return runId;
}

describeDb('T003: Mobile push for SLA alerts, board notifications, and workflow notifications.send_in_app (DB-backed)', () => {
  let db: Knex;
  let tenantId: string;
  let actorUserId: string;
  let recipientUserId: string;
  let runId: string;
  let pushHookRegistered = false;

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName: 'mobile_push_sla_workflow_test' });
    dbRef.knex = db;

    if (!getActionRegistryV2().get('notifications.send_in_app', 1)) {
      registerNotificationActions();
    }

    if (!pushHookRegistered) {
      pushHookRegistered = true;
      registerInternalNotificationHook((notification) => {
        void triggerPushForNotification(notification);
      });
    }
  }, 300_000);

  afterAll(async () => {
    resetWorkflowInAppNotificationDispatcher();
    dbRef.knex = null;
    await db?.destroy();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    resetWorkflowInAppNotificationDispatcher();
    mockSendPushNotificationsAsync.mockImplementation(async (chunk: Array<{ to: string }>) =>
      chunk.map(() => ({ status: 'ok', id: uuidv4() })),
    );

    tenantId = await createTenant(db, 'Mobile Push S3 Tenant');
    actorUserId = await createTestUser(db, tenantId);
    recipientUserId = await createTestUser(db, tenantId);
    runId = await createTestWorkflowRun(db, tenantId, actorUserId);

    // Seed three real mobile_push_tokens rows covering all three priority thresholds.
    await upsertPushToken(tenantId, recipientUserId, 'dev-low', 'ExponentPushToken[low-device]', 'ios', '1.0.0', 'low');
    await upsertPushToken(tenantId, recipientUserId, 'dev-normal', 'ExponentPushToken[normal-device]', 'android', '1.0.0', 'normal');
    await upsertPushToken(tenantId, recipientUserId, 'dev-high', 'ExponentPushToken[high-device]', 'ios', '1.0.0', 'high');
  });

  afterEach(() => {
    resetWorkflowInAppNotificationDispatcher();
  });

  it('dispatches Expo pushes for SLA, board, and workflow-custom templates while honoring per-device priority thresholds', async () => {
    const ticketId = uuidv4();

    // 1. SLA templates (with snake_case metadata.ticket_id and no link)
    for (const template of ['sla-warning', 'sla-breach', 'sla-escalation'] as const) {
      mockSendPushNotificationsAsync.mockClear();

      await triggerPushForNotification({
        tenant: tenantId,
        user_id: recipientUserId,
        template_name: template,
        title: `SLA ${template}`,
        message: 'Response SLA approaching',
        priority: template === 'sla-breach' ? 'high' : 'normal',
        link: null,
        metadata: { ticket_id: ticketId, sla_template: template },
      });

      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
      const sent = mockSendPushNotificationsAsync.mock.calls[0][0] as Array<Record<string, any>>;
      const tokens = sent.map((m) => m.to).sort();
      if (template === 'sla-breach') {
        expect(tokens).toEqual([
          'ExponentPushToken[high-device]',
          'ExponentPushToken[low-device]',
          'ExponentPushToken[normal-device]',
        ]);
      } else {
        expect(tokens).toEqual([
          'ExponentPushToken[low-device]',
          'ExponentPushToken[normal-device]',
        ]);
      }
      for (const msg of sent) {
        expect(msg.data).toMatchObject({
          ticketId,
          url: `alga://ticket/${ticketId}`,
          priority: template === 'sla-breach' ? 'high' : 'normal',
        });
      }
    }

    // 2. Board notification templates (low priority only reaches 'low' threshold device)
    for (const template of ['ticket-board-customer-reply', 'ticket-board-unassigned-escalation'] as const) {
      mockSendPushNotificationsAsync.mockClear();

      await triggerPushForNotification({
        tenant: tenantId,
        user_id: recipientUserId,
        template_name: template,
        title: `Board ${template}`,
        message: 'Unassigned customer reply',
        priority: 'low',
        link: `/msp/tickets/${ticketId}`,
        metadata: { ticketId },
      });

      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
      const sent = mockSendPushNotificationsAsync.mock.calls[0][0] as Array<Record<string, any>>;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        to: 'ExponentPushToken[low-device]',
        sound: null,
        priority: 'normal',
        interruptionLevel: 'passive',
        channelId: 'alga-priority-low',
        data: {
          ticketId,
          url: `alga://ticket/${ticketId}`,
          priority: 'low',
        },
      });
    }

    // 3. workflow-custom ticket-linked -> buildTicketPushMessage
    mockSendPushNotificationsAsync.mockClear();
    await triggerPushForNotification({
      tenant: tenantId,
      user_id: recipientUserId,
      template_name: 'workflow-custom',
      title: 'Workflow Ticket Alert',
      message: 'VIP ticket needs attention',
      priority: 'high',
      link: `/msp/tickets/${ticketId}`,
      metadata: { source: 'workflow' },
    });
    expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    const linkedMessages = mockSendPushNotificationsAsync.mock.calls[0][0] as Array<Record<string, any>>;
    expect(linkedMessages).toHaveLength(3);
    expect(linkedMessages[0].data).toMatchObject({
      ticketId,
      url: `alga://ticket/${ticketId}`,
      priority: 'high',
    });

    // 4. workflow-custom unlinked -> buildGenericPushMessage
    mockSendPushNotificationsAsync.mockClear();
    await triggerPushForNotification({
      tenant: tenantId,
      user_id: recipientUserId,
      template_name: 'workflow-custom',
      title: 'Workflow Generic Alert',
      message: 'Daily check completed',
      priority: 'normal',
      link: '/msp/dashboard',
      metadata: { source: 'workflow' },
    });
    expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    const genericMessages = mockSendPushNotificationsAsync.mock.calls[0][0] as Array<Record<string, any>>;
    expect(genericMessages.map((m) => m.to).sort()).toEqual([
      'ExponentPushToken[low-device]',
      'ExponentPushToken[normal-device]',
    ]);
    for (const msg of genericMessages) {
      expect(msg.data).toEqual({
        kind: 'generic',
        link: '/msp/dashboard',
        priority: 'normal',
      });
      expect(msg.data).not.toHaveProperty('ticketId');
      expect(msg.data).not.toHaveProperty('taskId');
    }
  });

  it('notifications.send_in_app broadcasts and pushes after commit (in-process server wiring)', async () => {
    const ticketId = uuidv4();

    // Wire the same in-process dispatcher that server/src/lib/initializeApp.ts installs.
    registerWorkflowInAppNotificationDispatcher(async (notification) => {
      await broadcastNotification(notification);
      runPostCreationHooks(notification);
    });

    const action = getActionRegistryV2().get('notifications.send_in_app', 1)!;

    // Case A: ticket-linked workflow notification
    const linkedInput = action.inputSchema.parse({
      recipients: { user_ids: [recipientUserId] },
      title: 'Unassigned VIP ticket',
      body: 'Customer replied on ticket',
      severity: 'warning',
      link: `/msp/tickets/${ticketId}`,
    });

    const linkedResult = (await action.handler(linkedInput, {
      runId,
      stepPath: 'steps.notify_ticket',
      idempotencyKey: uuidv4(),
      attempt: 1,
      nowIso: () => new Date().toISOString(),
      env: {},
      tenantId,
      knex: db,
    } as any)) as { notification_ids: string[]; delivered_count: number };

    expect(linkedResult.delivered_count).toBe(1);

    // Wait for the fire-and-forget post-creation push hook promise to settle.
    await vi.waitFor(() => {
      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    });

    expect(mockBroadcastNotification).toHaveBeenCalledTimes(1);
    expect(mockBroadcastNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        internal_notification_id: linkedResult.notification_ids[0],
        tenant: tenantId,
        user_id: recipientUserId,
        template_name: 'workflow-custom',
        priority: 'normal',
        link: `/msp/tickets/${ticketId}`,
      }),
    );

    // Priority defaults to 'normal' in Postgres, so low + normal devices receive push and high-only is filtered out.
    const sentLinked = mockSendPushNotificationsAsync.mock.calls[0][0] as Array<Record<string, any>>;
    expect(sentLinked.map((m) => m.to).sort()).toEqual([
      'ExponentPushToken[low-device]',
      'ExponentPushToken[normal-device]',
    ]);
    expect(sentLinked[0].data).toMatchObject({
      ticketId,
      url: `alga://ticket/${ticketId}`,
      priority: 'normal',
    });

    // Case B: unlinked workflow notification -> generic push
    mockBroadcastNotification.mockClear();
    mockSendPushNotificationsAsync.mockClear();

    const genericInput = action.inputSchema.parse({
      recipients: { user_ids: [recipientUserId] },
      title: 'Scheduled backup complete',
      body: 'No errors detected',
      severity: 'info',
    });

    const genericResult = (await action.handler(genericInput, {
      runId,
      stepPath: 'steps.notify_generic',
      idempotencyKey: uuidv4(),
      attempt: 1,
      nowIso: () => new Date().toISOString(),
      env: {},
      tenantId,
      knex: db,
    } as any)) as { notification_ids: string[]; delivered_count: number };

    await vi.waitFor(() => {
      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    });

    expect(mockBroadcastNotification).toHaveBeenCalledTimes(1);
    expect(mockBroadcastNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        internal_notification_id: genericResult.notification_ids[0],
        template_name: 'workflow-custom',
        priority: 'normal',
        link: null,
      }),
    );
    const sentGeneric = mockSendPushNotificationsAsync.mock.calls[0][0] as Array<Record<string, any>>;
    expect(sentGeneric.map((m) => m.to).sort()).toEqual([
      'ExponentPushToken[low-device]',
      'ExponentPushToken[normal-device]',
    ]);
    expect(sentGeneric[0].data).toEqual({
      kind: 'generic',
      priority: 'normal',
    });
  });

  it('rolled-back notifications.send_in_app transaction persists zero rows and fires zero broadcasts or pushes', async () => {
    registerWorkflowInAppNotificationDispatcher(async (notification) => {
      await broadcastNotification(notification);
      runPostCreationHooks(notification);
    });

    const action = getActionRegistryV2().get('notifications.send_in_app', 1)!;
    const input = action.inputSchema.parse({
      recipients: { user_ids: [recipientUserId] },
      title: 'Should never deliver',
      body: 'Transaction rolls back',
      severity: 'error',
    });

    let rolledBackNotificationIds: string[] = [];

    await expect(
      withTransaction(db, async (trx) => {
        const result = (await action.handler(input, {
          runId,
          stepPath: 'steps.notify_rollback',
          idempotencyKey: uuidv4(),
          attempt: 1,
          nowIso: () => new Date().toISOString(),
          env: {},
          tenantId,
          knex: trx,
        } as any)) as { notification_ids: string[]; delivered_count: number };

        rolledBackNotificationIds = result.notification_ids;
        throw new Error('simulated failure before commit');
      }),
    ).rejects.toThrow('simulated failure before commit');

    // Allow any stray microtasks to settle before asserting zero side effects.
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(rolledBackNotificationIds).toHaveLength(1);
    const persisted = await tenantDb(db, tenantId)
      .table('internal_notifications')
      .whereIn('internal_notification_id', rolledBackNotificationIds)
      .select('internal_notification_id');
    expect(persisted).toHaveLength(0);
    expect(mockBroadcastNotification).not.toHaveBeenCalled();
    expect(mockSendPushNotificationsAsync).not.toHaveBeenCalled();
  });

  it('worker event-bus handoff publishes after commit and server subscriber broadcasts and pushes', async () => {
    registerWorkflowInAppNotificationEventPublisher();

    const action = getActionRegistryV2().get('notifications.send_in_app', 1)!;
    const input = action.inputSchema.parse({
      recipients: { user_ids: [recipientUserId] },
      title: 'Worker workflow alert',
      body: 'Delivered via event-bus handoff',
      severity: 'info',
    });

    const result = (await action.handler(input, {
      runId,
      stepPath: 'steps.notify_worker',
      idempotencyKey: uuidv4(),
      attempt: 1,
      nowIso: () => new Date().toISOString(),
      env: {},
      tenantId,
      knex: db,
    } as any)) as { notification_ids: string[]; delivered_count: number };

    expect(mockPublishEvent).toHaveBeenCalledTimes(1);
    const [published] = mockPublishEvent.mock.calls[0] as [{ eventType: string; payload: Record<string, unknown> }];
    expect(published.eventType).toBe('WORKFLOW_IN_APP_NOTIFICATION_CREATED');
    expect(published.payload).toMatchObject({
      tenantId,
      notificationId: result.notification_ids[0],
    });

    // Deliver the event to the server subscriber against the real DB row.
    await handleWorkflowInAppNotificationCreated({
      id: uuidv4(),
      eventType: published.eventType,
      timestamp: new Date().toISOString(),
      payload: published.payload,
    });

    await vi.waitFor(() => {
      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    });
    expect(mockBroadcastNotification).toHaveBeenCalledTimes(1);
    expect(mockBroadcastNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        internal_notification_id: result.notification_ids[0],
        template_name: 'workflow-custom',
        priority: 'normal',
      }),
    );
  });
});
