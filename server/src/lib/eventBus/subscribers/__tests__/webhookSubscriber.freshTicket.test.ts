import { beforeEach, expect, it, vi } from 'vitest';

// The real payload builder and the real filter, over a ticket row that changes between events.
const state = vi.hoisted(() => ({
  ticket: {} as Record<string, unknown>,
  subscribers: [] as unknown[],
  enqueue: vi.fn(),
  handlers: new Map<string, (event: unknown) => Promise<void>>(),
}));

vi.mock('@/lib/eventBus', () => ({
  getEventBus: () => ({
    subscribe: async (eventType: string, handler: any) => { state.handlers.set(eventType, handler); },
    unsubscribe: async (eventType: string) => { state.handlers.delete(eventType); },
  }),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: async () => Object.assign(
    (table: string) => {
      const chain: any = {
        leftJoin: () => chain,
        select: () => chain,
        where: () => chain,
        first: async () => (table.startsWith('tickets') ? state.ticket : undefined),
      };
      return chain;
    },
    { raw: (sql: string) => sql },
  ),
}));

vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntity: async () => [] } }));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: { listForEventType: async () => state.subscribers },
}));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: state.enqueue }) },
}));
vi.mock('@alga-psa/shared/services/email/inboundEmailConsumerDedupe', () => ({
  INBOUND_OUTBOX_EVENT_TYPES: new Set<string>(),
  withInboundOutboxDelivery: vi.fn(),
  newInboundDeliveryOwner: () => 'owner',
}));

import { registerWebhookSubscriber, unregisterWebhookSubscriber } from '../webhookSubscriber';

const TENANT = '11111111-1111-4111-8111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';

const sub = (webhookId: string, field: string, value: unknown) => ({
  webhookId,
  payloadFields: { ticket: ['is_closed'] },
  eventFilter: { conditions: [{ field, operator: 'equals', value }] },
});

const receivers = async (eventType: string, extra: Record<string, unknown> = {}) => {
  state.enqueue.mockClear();
  await state.handlers.get(eventType)!({
    id: '44444444-4444-4444-8444-444444444444',
    timestamp: '2026-12-22T09:00:00.000Z',
    eventType,
    payload: { tenantId: TENANT, ticketId: TICKET, ...extra },
  });
  return state.enqueue.mock.calls.map(([job]) => job.webhookId).sort();
};

beforeEach(async () => {
  state.ticket = { ticket_id: TICKET, status_id: 's-open', status_name: 'Open', is_closed: false, assigned_to: 'u-1' };
  state.subscribers = [
    sub('open', 'is_closed', false),
    sub('closed', 'is_closed', true),
    sub('status-open', 'status_name', 'Open'),
    sub('status-closed', 'status_name', 'Closed'),
    sub('user-1', 'assigned_to', 'u-1'),
    sub('user-2', 'assigned_to', 'u-2'),
  ];
  await unregisterWebhookSubscriber();
  await registerWebhookSubscriber();
});

it('matches status and assignee filters against the ticket after each change', async () => {
  expect(await receivers('TICKET_UPDATED')).toEqual(['open', 'status-open', 'user-1']);

  state.ticket = { ...state.ticket, assigned_to: 'u-2' };
  expect(await receivers('TICKET_ASSIGNED', { userId: 'u-2' })).toEqual(['open', 'status-open', 'user-2']);

  state.ticket = { ...state.ticket, status_id: 's-closed', status_name: 'Closed', is_closed: true };
  expect(await receivers('TICKET_CLOSED')).toEqual(['closed', 'status-closed', 'user-2']);
});
