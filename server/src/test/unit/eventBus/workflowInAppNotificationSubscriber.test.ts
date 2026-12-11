import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  subscribeMock,
  unsubscribeMock,
  getConnectionMock,
  broadcastNotificationMock,
  runPostCreationHooksMock,
  publishEventMock,
  loggerWarnMock,
  loggerErrorMock,
} = vi.hoisted(() => ({
  subscribeMock: vi.fn(async () => undefined),
  unsubscribeMock: vi.fn(async () => undefined),
  getConnectionMock: vi.fn(),
  broadcastNotificationMock: vi.fn(async () => undefined),
  runPostCreationHooksMock: vi.fn(),
  publishEventMock: vi.fn(async () => undefined),
  loggerWarnMock: vi.fn(),
  loggerErrorMock: vi.fn(),
}));

vi.mock('../../../lib/eventBus/index', () => ({
  getEventBus: () => ({
    subscribe: subscribeMock,
    unsubscribe: unsubscribeMock,
  }),
}));

vi.mock('../../../lib/db/db', () => ({
  getConnection: (...args: unknown[]) => getConnectionMock(...args),
}));

vi.mock('@alga-psa/notifications', () => ({
  broadcastNotification: (...args: unknown[]) => broadcastNotificationMock(...args),
  runPostCreationHooks: (...args: unknown[]) => runPostCreationHooksMock(...args),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: unknown[]) => publishEventMock(...args),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: vi.fn(),
    warn: (...args: unknown[]) => loggerWarnMock(...args),
    error: (...args: unknown[]) => loggerErrorMock(...args),
  },
}));

import { EventSchemas } from '@alga-psa/event-schemas';
import {
  getWorkflowInAppNotificationDispatcher,
  publishWorkflowInAppNotificationCreatedEvent,
  registerWorkflowInAppNotificationEventPublisher,
  resetWorkflowInAppNotificationDispatcher,
} from '@alga-psa/shared/workflow/runtime';
import {
  handleWorkflowInAppNotificationCreated,
  registerWorkflowInAppNotificationSubscriber,
  unregisterWorkflowInAppNotificationSubscriber,
} from '../../../lib/eventBus/subscribers/workflowInAppNotificationSubscriber';

function createFakeKnex(row: unknown) {
  const builder: Record<string, unknown> = {};
  builder.where = vi.fn(() => builder);
  builder.andWhere = vi.fn(() => builder);
  builder.whereNull = vi.fn(() => builder);
  builder.first = vi.fn(async () => row);
  return vi.fn(() => builder);
}

describe('workflowInAppNotificationSubscriber', () => {
  const tenantId = '11111111-2222-4333-8444-555555555555';
  const notificationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const userId = '99999999-8888-4777-8666-555555555555';

  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkflowInAppNotificationDispatcher();
  });

  afterEach(async () => {
    await unregisterWorkflowInAppNotificationSubscriber();
    resetWorkflowInAppNotificationDispatcher();
  });

  it('subscribes and unsubscribes idempotently to WORKFLOW_IN_APP_NOTIFICATION_CREATED', async () => {
    await registerWorkflowInAppNotificationSubscriber();
    await registerWorkflowInAppNotificationSubscriber();

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledWith(
      'WORKFLOW_IN_APP_NOTIFICATION_CREATED',
      handleWorkflowInAppNotificationCreated,
    );

    await unregisterWorkflowInAppNotificationSubscriber();
    await unregisterWorkflowInAppNotificationSubscriber();

    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('loads the persisted notification row and runs broadcastNotification and runPostCreationHooks', async () => {
    const row = {
      internal_notification_id: notificationId,
      tenant: tenantId,
      user_id: userId,
      template_name: 'workflow-custom',
      language_code: 'en',
      title: 'Workflow Alert',
      message: 'Triggered from worker',
      type: 'info',
      priority: 'normal',
      category: 'workflow',
      link: null,
      metadata: { source: 'workflow' },
      is_read: false,
      read_at: null,
      deleted_at: null,
      delivery_status: 'pending',
      delivery_attempts: 0,
      last_delivery_attempt: null,
      delivery_error: null,
      created_at: '2026-12-08T00:00:00.000Z',
      updated_at: '2026-12-08T00:00:00.000Z',
    };
    getConnectionMock.mockResolvedValue(createFakeKnex(row));

    await handleWorkflowInAppNotificationCreated({
      id: '12345678-1234-4123-8123-123456789012',
      eventType: 'WORKFLOW_IN_APP_NOTIFICATION_CREATED',
      timestamp: '2026-12-08T00:00:00.000Z',
      payload: {
        tenantId,
        occurredAt: '2026-12-08T00:00:00.000Z',
        actorType: 'SYSTEM',
        notificationId,
      },
    });

    expect(getConnectionMock).toHaveBeenCalledWith(tenantId);
    expect(broadcastNotificationMock).toHaveBeenCalledWith(row);
    expect(runPostCreationHooksMock).toHaveBeenCalledWith(row);
    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it('skips cleanly when the notification row is not found', async () => {
    getConnectionMock.mockResolvedValue(createFakeKnex(undefined));

    await handleWorkflowInAppNotificationCreated({
      id: '12345678-1234-4123-8123-123456789012',
      eventType: 'WORKFLOW_IN_APP_NOTIFICATION_CREATED',
      timestamp: '2026-12-08T00:00:00.000Z',
      payload: {
        tenantId,
        occurredAt: '2026-12-08T00:00:00.000Z',
        actorType: 'SYSTEM',
        notificationId,
      },
    });

    expect(broadcastNotificationMock).not.toHaveBeenCalled();
    expect(runPostCreationHooksMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalled();
  });

  it('worker publisher emits a schema-valid WORKFLOW_IN_APP_NOTIFICATION_CREATED event', async () => {
    registerWorkflowInAppNotificationEventPublisher();
    const dispatcher = getWorkflowInAppNotificationDispatcher();
    expect(dispatcher).toBeTypeOf('function');

    await publishWorkflowInAppNotificationCreatedEvent({
      internal_notification_id: notificationId,
      tenant: tenantId,
    });

    expect(publishEventMock).toHaveBeenCalledTimes(1);
    const [published] = publishEventMock.mock.calls[0] as [{ eventType: string; payload: Record<string, unknown> }];
    expect(published.eventType).toBe('WORKFLOW_IN_APP_NOTIFICATION_CREATED');
    const parsed = EventSchemas.WORKFLOW_IN_APP_NOTIFICATION_CREATED.parse({
      id: '12345678-1234-4123-8123-123456789012',
      eventType: published.eventType,
      timestamp: new Date().toISOString(),
      payload: published.payload,
    });
    expect(parsed.payload.tenantId).toBe(tenantId);
    expect(parsed.payload.notificationId).toBe(notificationId);
  });
});
