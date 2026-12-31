/** From the real link publisher to the webhook queue: only the Redis bus and the rows behind the payload are stand-ins. */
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
      const chain: any = { leftJoin: () => chain, join: () => chain, select: () => chain, where: () => chain, orderBy: async () => [], whereRaw: () => chain, first: async () => state.row };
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
vi.mock('@alga-psa/shared/services/email/inboundEmailConsumerDedupe', () => ({
  INBOUND_OUTBOX_EVENT_TYPES: new Set<string>(),
  withInboundOutboxDelivery: vi.fn(),
  newInboundDeliveryOwner: () => 'owner',
}));

import { publishExternalLinkChange } from '@alga-psa/shared/services/externalLinks/externalLinkLifecycle';
import { registerWebhookSubscriber, unregisterWebhookSubscriber } from '../webhookSubscriber';
import { createExternalLinkBus, externalLinkFixture } from './externalLinkBus';

const TENANT = '11111111-1111-4111-8111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';
const BOARD = '66666666-6666-4666-8666-666666666666';
const link = externalLinkFixture({ entity_type: 'ticket', entity_id: TICKET, ticket_id: TICKET });

describe('ticket external link events', () => {
  let workflowEvents: ReturnType<typeof createExternalLinkBus>['workflowEvents'];

  beforeEach(async () => {
    ({ bus: state.bus, workflowEvents } = createExternalLinkBus());
    state.enqueue.mockReset();
    state.row = { ticket_id: TICKET, title: 'Switch is down', board_id: BOARD };
    await unregisterWebhookSubscriber();
    await registerWebhookSubscriber();
  });

  it.each(['ADDED', 'UPDATED', 'REMOVED'] as const)('delivers %s to a subscriber and to workflow triggers', async (change) => {
    state.subscribers = [
      { webhookId: 'full', eventFilter: null, payloadFields: null },
      { webhookId: 'link-only', eventFilter: null, payloadFields: { ticket: ['external_link'] } },
      { webhookId: 'no-link', eventFilter: null, payloadFields: { ticket: ['title'] } },
      { webhookId: 'ids', eventFilter: null, payloadFields: null, payloadMode: 'ids_only' },
      { webhookId: 'other', eventFilter: { entity_ids: [BOARD] }, payloadFields: null },
    ];

    await publishExternalLinkChange(change, TENANT, link.row, { type: 'integration', name: 'Jira' });

    const jobs = Object.fromEntries(state.enqueue.mock.calls.map(([job]) => [job.webhookId, job]));
    expect(Object.keys(jobs).sort()).toEqual(['full', 'ids', 'link-only', 'no-link']);
    expect(jobs.full.eventType).toBe(`ticket.external_link.${change.toLowerCase()}`);
    expect(jobs.full.payload).toMatchObject({ ticket_id: TICKET, title: 'Switch is down', external_link: link.delivered });
    expect(jobs['link-only'].payload).toEqual({ ticket_id: TICKET, origin: null, external_link: link.delivered });
    expect(jobs['no-link'].payload).not.toHaveProperty('external_link');
    expect(jobs.ids.payload).toEqual({ ticket_id: TICKET, board_id: BOARD, link_id: link.delivered.link_id, origin: null });

    expect(workflowEvents).toEqual([expect.objectContaining({
      event_type: `TICKET_EXTERNAL_LINK_${change}`,
      payload: expect.objectContaining({
        ticketId: TICKET, externalId: 'OPS-42', realm: 'acme.atlassian.net', url: link.delivered.url, externalStatus: 'In Progress',
      }),
    })]);
  });
});
