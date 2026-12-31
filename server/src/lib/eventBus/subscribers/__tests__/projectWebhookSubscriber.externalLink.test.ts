/** From the real link publisher to the webhook queue: only the Redis bus and the rows behind the payload are stand-ins.
 * projectWebhookDelivery.integration.test.ts runs the queries behind the payload against Postgres. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  bus: null as any,
  row: {} as Record<string, unknown>,
  subscribers: [] as unknown[],
  enqueue: vi.fn(),
}));

vi.mock('@/lib/eventBus', () => ({ getEventBus: () => state.bus }));
vi.mock('../../../../../../packages/event-bus/src/index', () => ({ getEventBus: () => state.bus }));
vi.mock('@/lib/db/db', () => ({
  getConnection: async () => Object.assign(
    () => {
      const chain: any = {
        leftJoin: () => chain, join: () => chain, select: () => chain, where: () => chain, orderByRaw: () => chain,
        first: async () => state.row,
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
      };
      return chain;
    },
    { raw: (sql: string) => sql },
  ),
}));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntity: async () => [] } }));
vi.mock('@/lib/webhooks/webhookModel', () => ({ webhookModel: { listForEventType: async () => state.subscribers } }));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: state.enqueue }) },
}));

import { publishExternalLinkChange } from '@alga-psa/shared/services/externalLinks/externalLinkLifecycle';
import { registerProjectWebhookSubscriber, unregisterProjectWebhookSubscriber } from '../projectWebhookSubscriber';
import { clearProjectWebhookPayloadCache } from '../webhook/webhookProjectPayload';
import { createExternalLinkBus, externalLinkFixture } from './externalLinkBus';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const USER = '77777777-7777-4777-8777-777777777777';

const cases = (['ADDED', 'UPDATED', 'REMOVED'] as const).flatMap((change) => [
  { change, kind: 'project', source: 'PROJECT', own: { project_id: PROJECT }, requiredIds: { project_id: PROJECT } },
  { change, kind: 'project.task', source: 'PROJECT_TASK', own: { task_id: TASK }, requiredIds: { project_id: PROJECT, task_id: TASK } },
]);

describe('project and task external link events', () => {
  let workflowEvents: ReturnType<typeof createExternalLinkBus>['workflowEvents'];

  beforeEach(async () => {
    ({ bus: state.bus, workflowEvents } = createExternalLinkBus());
    state.enqueue.mockReset();
    clearProjectWebhookPayloadCache();
    state.row = { project_id: PROJECT, project_name: 'Office move', task_id: TASK, task_name: 'Rack the switch' };
    await unregisterProjectWebhookSubscriber();
    await registerProjectWebhookSubscriber();
  });

  it.each(cases)('delivers $kind $change to a subscriber and to workflow triggers', async ({ change, kind, source, own, requiredIds }) => {
    const isTask = kind === 'project.task';
    const link = externalLinkFixture(isTask
      ? { entity_type: 'project_task', entity_id: TASK, project_id: PROJECT, task_id: TASK, ticket_id: null }
      : { entity_type: 'project', entity_id: PROJECT, project_id: PROJECT, ticket_id: null });
    state.subscribers = [
      { webhookId: 'full', eventFilter: null, payloadFields: { project: null } },
      { webhookId: 'link-only', eventFilter: null, payloadFields: { project: ['external_link'] } },
      { webhookId: 'ids', eventFilter: null, payloadFields: null, payloadMode: 'ids_only' },
      { webhookId: 'other', eventFilter: { entity_ids: [USER] }, payloadFields: null },
    ];

    await publishExternalLinkChange(change, TENANT, link.row, { type: 'user', userId: USER });

    const jobs = Object.fromEntries(state.enqueue.mock.calls.map(([job]) => [job.webhookId, job]));
    expect(Object.keys(jobs).sort()).toEqual(['full', 'ids', 'link-only']);
    expect(jobs['link-only'].eventType).toBe(`${kind}.external_link.${change.toLowerCase()}`);
    expect(jobs['link-only'].payload).toEqual({
      ...requiredIds, external_link: link.delivered, ...(isTask ? { origin: null } : {}),
    });
    expect(jobs.full.payload).toMatchObject({ ...(isTask ? { task_name: 'Rack the switch' } : { project_name: 'Office move' }), external_link: link.delivered });
    expect(jobs.ids.payload).toEqual({ ...own, link_id: link.delivered.link_id, ...(isTask ? { origin: null } : {}) });

    expect(workflowEvents).toEqual([expect.objectContaining({
      event_type: `${source}_EXTERNAL_LINK_${change}`,
      payload: expect.objectContaining({
        ...(isTask ? { taskId: TASK } : {}), projectId: PROJECT, externalId: 'OPS-42', realm: 'acme.atlassian.net',
        url: link.delivered.url, externalStatus: 'In Progress',
      }),
    })]);
  });
});
