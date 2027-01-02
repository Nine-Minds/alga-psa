import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const eventBusState = vi.hoisted(() => ({
  handlers: new Map<string, Set<(event: unknown) => Promise<void>>>(),
}));

const webhookModelState = vi.hoisted(() => ({
  listForEventTypeMock: vi.fn(),
}));

const queueState = vi.hoisted(() => ({
  enqueueMock: vi.fn(),
}));

const payloadState = vi.hoisted(() => ({
  buildProjectWebhookPayloadMock: vi.fn(),
  buildProjectTaskWebhookPayloadMock: vi.fn(),
  fetchProjectPhasesForWebhookMock: vi.fn(),
  fetchProjectTaskCountsForWebhookMock: vi.fn(),
}));

const tagState = vi.hoisted(() => ({
  getByEntityMock: vi.fn(),
}));

vi.mock('@/lib/eventBus', () => ({
  getEventBus: () => ({
    subscribe: async (eventType: string, handler: any) => {
      let set = eventBusState.handlers.get(eventType);
      if (!set) {
        set = new Set();
        eventBusState.handlers.set(eventType, set);
      }
      set.add(handler);
    },
    unsubscribe: async (eventType: string, handler: any) => {
      eventBusState.handlers.get(eventType)?.delete(handler);
    },
  }),
}));

vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: {
    listForEventType: (...args: unknown[]) => webhookModelState.listForEventTypeMock(...args),
  },
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => ({})),
}));

vi.mock('@/lib/eventBus/subscribers/webhook/webhookProjectPayload', () => ({
  buildProjectWebhookPayload: (...args: unknown[]) =>
    payloadState.buildProjectWebhookPayloadMock(...args),
  buildProjectTaskWebhookPayload: (...args: unknown[]) =>
    payloadState.buildProjectTaskWebhookPayloadMock(...args),
  fetchProjectPhasesForWebhook: (...args: unknown[]) =>
    payloadState.fetchProjectPhasesForWebhookMock(...args),
  fetchProjectTaskCountsForWebhook: (...args: unknown[]) =>
    payloadState.fetchProjectTaskCountsForWebhookMock(...args),
}));

vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: {
    getInstance: () => ({
      enqueue: (...args: unknown[]) => queueState.enqueueMock(...args),
    }),
  },
}));

vi.mock('@alga-psa/tags/models/tagMapping', () => ({
  default: { getByEntity: (...args: unknown[]) => tagState.getByEntityMock(...args) },
}));

import {
  registerProjectWebhookSubscriber,
  unregisterProjectWebhookSubscriber,
} from '../projectWebhookSubscriber';

const TENANT = 'tenant-a';

describe('projectWebhookSubscriber', () => {
  beforeEach(async () => {
    eventBusState.handlers.clear();
    webhookModelState.listForEventTypeMock.mockReset();
    queueState.enqueueMock.mockReset();
    queueState.enqueueMock.mockResolvedValue(undefined);
    payloadState.buildProjectWebhookPayloadMock.mockReset();
    payloadState.buildProjectTaskWebhookPayloadMock.mockReset();
    payloadState.fetchProjectPhasesForWebhookMock.mockReset();
    payloadState.fetchProjectTaskCountsForWebhookMock.mockReset();
    tagState.getByEntityMock.mockReset();
    tagState.getByEntityMock.mockResolvedValue([]);

    payloadState.buildProjectWebhookPayloadMock.mockResolvedValue({
      project_id: 'project-1',
      project_name: 'Migration',
      client_name: 'Acme',
    });
    payloadState.buildProjectTaskWebhookPayloadMock.mockResolvedValue({
      project_id: 'project-1',
      task_id: 'task-1',
      task_name: 'Draft plan',
      client_name: 'Acme',
    });
    payloadState.fetchProjectPhasesForWebhookMock.mockResolvedValue([
      { phase_id: 'phase-1', phase_name: 'Planning' },
    ]);
    payloadState.fetchProjectTaskCountsForWebhookMock.mockResolvedValue({
      total: 1,
      completed: 0,
      overdue: 0,
      by_status: { Open: 1 },
    });

    await unregisterProjectWebhookSubscriber();
    await registerProjectWebhookSubscriber();
  });

  afterEach(async () => {
    await unregisterProjectWebhookSubscriber();
  });

  it('enqueues project-level payloads for matching project filters and fetches opt-in sections once', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      {
        webhookId: 'webhook-1',
        eventFilter: { entity_ids: ['project-1'] },
        payloadFields: { project: ['project_name', 'phases'] },
      },
      {
        webhookId: 'webhook-2',
        eventFilter: { entity_ids: ['project-1'] },
        payloadFields: { project: ['client_name', 'phases'] },
      },
      {
        webhookId: 'webhook-3',
        eventFilter: { entity_ids: ['project-2'] },
        payloadFields: { project: ['project_name'] },
      },
    ]);

    const handlers = eventBusState.handlers.get('PROJECT_CREATED');
    expect(handlers).toBeDefined();
    const [handler] = Array.from(handlers!) as Array<(event: unknown) => Promise<void>>;

    await handler({
      id: 'event-project-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_CREATED',
      payload: {
        tenantId: TENANT,
        projectId: 'project-1',
      },
    });

    expect(webhookModelState.listForEventTypeMock).toHaveBeenCalledWith(TENANT, 'project.created');
    expect(payloadState.fetchProjectPhasesForWebhookMock).toHaveBeenCalledTimes(1);
    expect(payloadState.fetchProjectTaskCountsForWebhookMock).not.toHaveBeenCalled();
    expect(queueState.enqueueMock).toHaveBeenCalledTimes(2);
    expect(queueState.enqueueMock.mock.calls[0][0]).toMatchObject({
      webhookId: 'webhook-1',
      eventType: 'project.created',
      payload: {
        project_id: 'project-1',
        project_name: 'Migration',
        phases: [{ phase_id: 'phase-1', phase_name: 'Planning' }],
      },
    });
    expect(queueState.enqueueMock.mock.calls[1][0]).toMatchObject({
      webhookId: 'webhook-2',
      payload: {
        project_id: 'project-1',
        client_name: 'Acme',
        phases: [{ phase_id: 'phase-1', phase_name: 'Planning' }],
      },
    });
  });

  it('sends ids only to ids_only rows and skips the opt-in sections', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'webhook-ids', eventFilter: null, payloadFields: null, payloadMode: 'ids_only' },
    ]);

    for (const [eventType, extra] of [
      ['PROJECT_CREATED', {}],
      ['PROJECT_TASK_UPDATED', { taskId: 'task-1' }],
    ] as const) {
      const [handler] = Array.from(eventBusState.handlers.get(eventType)!);
      await handler({
        id: `event-${eventType}`,
        timestamp: '2026-05-15T13:00:00.000Z',
        eventType,
        payload: { tenantId: TENANT, projectId: 'project-1', ...extra },
      });
    }

    expect(queueState.enqueueMock.mock.calls.map(([job]) => job.payload)).toEqual([
      { project_id: 'project-1' },
      { task_id: 'task-1' },
    ]);
    expect(payloadState.fetchProjectPhasesForWebhookMock).not.toHaveBeenCalled();
    expect(payloadState.fetchProjectTaskCountsForWebhookMock).not.toHaveBeenCalled();
  });

  it('filters task-level events on task id and always retains task_id through projection', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      {
        webhookId: 'webhook-task',
        eventFilter: { entity_ids: ['task-1'] },
        payloadFields: { project: ['task_name'] },
      },
    ]);

    const handlers = eventBusState.handlers.get('PROJECT_TASK_UPDATED');
    expect(handlers).toBeDefined();
    const [handler] = Array.from(handlers!) as Array<(event: unknown) => Promise<void>>;

    await handler({
      id: 'event-task-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_TASK_UPDATED',
      payload: {
        tenantId: TENANT,
        projectId: 'project-1',
        taskId: 'task-1',
        changes: {
          tags: {
            previous: [],
            new: ['urgent'],
          },
        },
      },
    });

    expect(queueState.enqueueMock).toHaveBeenCalledTimes(1);
    expect(queueState.enqueueMock.mock.calls[0][0]).toMatchObject({
      webhookId: 'webhook-task',
      eventType: 'project.task.updated',
      payload: {
        project_id: 'project-1',
        task_id: 'task-1',
        task_name: 'Draft plan',
      },
    });
  });

  const emitProjectCreated = async () => {
    const handlers = eventBusState.handlers.get('PROJECT_CREATED');
    const [handler] = Array.from(handlers!) as Array<(event: unknown) => Promise<void>>;
    await handler({
      id: 'event-project-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_CREATED',
      payload: { tenantId: TENANT, projectId: 'project-1' },
    });
  };

  it('gates the enqueue on event_filter.conditions, before the allowlist projection', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      {
        webhookId: 'match',
        eventFilter: { conditions: [{ field: 'client_name', operator: 'equals', value: 'Acme' }] },
        // client_name is filtered on but not delivered: conditions see the full payload.
        payloadFields: { project: ['project_name'] },
      },
      {
        webhookId: 'miss',
        eventFilter: { conditions: [{ field: 'client_name', operator: 'equals', value: 'Globex' }] },
        payloadFields: null,
      },
      {
        webhookId: 'and-fails',
        eventFilter: {
          conditions: [
            { field: 'project_name', operator: 'contains', value: 'migration' },
            { field: 'client_name', operator: 'not_equals', value: 'Acme' },
          ],
        },
        payloadFields: null,
      },
      {
        webhookId: 'absent-field',
        eventFilter: { conditions: [{ field: 'status_name', operator: 'not_equals', value: 'Closed' }] },
        payloadFields: null,
      },
    ]);

    await emitProjectCreated();

    expect(queueState.enqueueMock).toHaveBeenCalledTimes(1);
    expect(queueState.enqueueMock.mock.calls[0][0]).toMatchObject({
      webhookId: 'match',
      payload: { project_id: 'project-1', project_name: 'Migration' },
    });
  });

  it('resolves project tags tenant-scoped for a tags filter and matches case-insensitively', async () => {
    tagState.getByEntityMock.mockResolvedValue([{ tag_text: 'Strategic' }]);
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'tag-match', eventFilter: { tags: ['STRATEGIC'] }, payloadFields: null },
      { webhookId: 'tag-miss', eventFilter: { tags: ['internal'] }, payloadFields: null },
    ]);

    await emitProjectCreated();

    expect(tagState.getByEntityMock).toHaveBeenCalledTimes(1);
    expect(tagState.getByEntityMock).toHaveBeenCalledWith({}, TENANT, 'project-1', 'project');
    expect(queueState.enqueueMock.mock.calls.map((c) => c[0].webhookId)).toEqual(['tag-match']);
  });

  it('delivers a persisted name filter for case variants created after configuration', async () => {
    tagState.getByEntityMock.mockResolvedValue([{ tag_id: 'new-variant', tag_text: 'VIP' }]);
    webhookModelState.listForEventTypeMock.mockResolvedValue([{
      webhookId: 'tag-match',
      eventFilter: { tags: ['VIP'], tag_bindings: { '["project","vip"]': ['existing-variant'] } },
      payloadFields: null,
    }]);

    await emitProjectCreated();

    expect(queueState.enqueueMock.mock.calls.map((c) => c[0].webhookId)).toEqual(['tag-match']);
  });

  it('does not look up tags when no subscriber filters on them', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'plain', eventFilter: { entity_ids: ['project-1'] }, payloadFields: null },
    ]);

    await emitProjectCreated();

    expect(tagState.getByEntityMock).not.toHaveBeenCalled();
    expect(queueState.enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('uses the tag snapshot a task payload already carries', async () => {
    payloadState.buildProjectTaskWebhookPayloadMock.mockResolvedValue({
      project_id: 'project-1',
      task_id: 'task-1',
      task_name: 'Draft plan',
      tags: ['Urgent'],
    });
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'tag-match', eventFilter: { tags: ['urgent'] }, payloadFields: null },
      { webhookId: 'tag-miss', eventFilter: { tags: ['later'] }, payloadFields: null },
    ]);

    const handlers = eventBusState.handlers.get('PROJECT_TASK_UPDATED');
    const [handler] = Array.from(handlers!) as Array<(event: unknown) => Promise<void>>;
    await handler({
      id: 'event-task-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_TASK_UPDATED',
      payload: { tenantId: TENANT, projectId: 'project-1', taskId: 'task-1' },
    });

    expect(tagState.getByEntityMock).not.toHaveBeenCalled();
    expect(queueState.enqueueMock.mock.calls.map((c) => c[0].webhookId)).toEqual(['tag-match']);
  });

  it('delivers checklist events, with the item ids alone to a thin subscriber', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'ids', eventFilter: null, payloadFields: null, payloadMode: 'ids_only' },
      { webhookId: 'full', eventFilter: null, payloadFields: null },
      { webhookId: 'picked', eventFilter: null, payloadFields: { project: ['checklist_items'] } },
    ]);
    const checklist = { added: [], changed: ['item-1'], completed: ['item-1'], removed: [] };
    const checklist_items = [{ checklist_item_id: 'item-1', item_name: 'Buy paint', completed: true }];
    const body = { project_id: 'project-1', task_id: 'task-1', task_name: 'Draft plan', checklist, checklist_items };
    payloadState.buildProjectTaskWebhookPayloadMock.mockResolvedValue(body);

    const [handler] = Array.from(eventBusState.handlers.get('PROJECT_TASK_CHECKLIST_UPDATED')!);
    await handler({
      id: 'event-checklist-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_TASK_CHECKLIST_UPDATED',
      payload: { tenantId: TENANT, projectId: 'project-1', taskId: 'task-1', checklist },
    });

    expect(webhookModelState.listForEventTypeMock).toHaveBeenCalledWith(TENANT, 'project.task.checklist.updated');
    expect(queueState.enqueueMock.mock.calls.map(([job]) => job.payload)).toEqual([
      { task_id: 'task-1', checklist },
      body,
      { project_id: 'project-1', task_id: 'task-1', checklist_items },
    ]);
  });

  it('delivers the origin of a task change to every kind of subscriber', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'ids', eventFilter: null, payloadFields: null, payloadMode: 'ids_only' },
      { webhookId: 'full', eventFilter: null, payloadFields: null },
      { webhookId: 'picked', eventFilter: null, payloadFields: { project: ['task_name'] } },
    ]);
    const origin = { kind: 'inbound_webhook', id: 'hook-1' };
    const body = { project_id: 'project-1', task_id: 'task-1', task_name: 'Draft plan', client_name: 'Acme', origin };
    payloadState.buildProjectTaskWebhookPayloadMock.mockResolvedValue(body);

    const [handler] = Array.from(eventBusState.handlers.get('PROJECT_TASK_UPDATED')!);
    await handler({
      id: 'event-origin-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_TASK_UPDATED',
      payload: { tenantId: TENANT, projectId: 'project-1', taskId: 'task-1', origin },
    });

    expect(queueState.enqueueMock.mock.calls.map(([job]) => job.payload)).toEqual([
      { task_id: 'task-1', origin },
      body,
      { project_id: 'project-1', task_id: 'task-1', task_name: 'Draft plan', origin },
    ]);
  });

  it('delivers comment events with the comment id and nothing for a payload that is held back', async () => {
    webhookModelState.listForEventTypeMock.mockResolvedValue([
      { webhookId: 'ids', eventFilter: null, payloadFields: null, payloadMode: 'ids_only' },
      { webhookId: 'full', eventFilter: { entity_ids: ['task-1'] }, payloadFields: { project: ['comment'] } },
    ]);
    const [handler] = Array.from(eventBusState.handlers.get('PROJECT_TASK_COMMENT_CREATED')!);
    const event = {
      id: 'event-comment-1',
      timestamp: '2026-05-15T13:00:00.000Z',
      eventType: 'PROJECT_TASK_COMMENT_CREATED',
      payload: { tenantId: TENANT, projectId: 'project-1', taskId: 'task-1', taskCommentId: 'comment-1' },
    };
    const comment = { comment_id: 'comment-1', text: 'Looks good' };
    payloadState.buildProjectTaskWebhookPayloadMock.mockResolvedValue({ project_id: 'project-1', task_id: 'task-1', comment_id: 'comment-1', comment });

    await handler(event);

    expect(webhookModelState.listForEventTypeMock).toHaveBeenCalledWith(TENANT, 'project.task.comment.added');
    expect(queueState.enqueueMock.mock.calls.map(([job]) => job.payload)).toEqual([
      { task_id: 'task-1', comment_id: 'comment-1' },
      { project_id: 'project-1', task_id: 'task-1', comment },
    ]);

    queueState.enqueueMock.mockClear();
    payloadState.buildProjectTaskWebhookPayloadMock.mockResolvedValue(null);
    await handler(event);
    expect(queueState.enqueueMock).not.toHaveBeenCalled();
  });
});
