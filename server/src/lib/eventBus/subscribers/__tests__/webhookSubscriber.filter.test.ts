import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  listForEventType: vi.fn(),
  enqueue: vi.fn(),
  buildTicketWebhookPayload: vi.fn(),
  fetchTicketCommentsForWebhook: vi.fn(),
  handlers: new Map<string, Set<(event: unknown) => Promise<void>>>(),
}));

vi.mock('@/lib/eventBus', () => ({
  getEventBus: () => ({
    subscribe: async (eventType: string, handler: any) => {
      if (!state.handlers.has(eventType)) state.handlers.set(eventType, new Set());
      state.handlers.get(eventType)!.add(handler);
    },
    unsubscribe: async (eventType: string, handler: any) => {
      state.handlers.get(eventType)?.delete(handler);
    },
  }),
}));

vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));

vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: { listForEventType: (...a: unknown[]) => state.listForEventType(...a) },
}));

vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: (...a: unknown[]) => state.enqueue(...a) }) },
}));

vi.mock('@/lib/eventBus/subscribers/webhook/webhookTicketPayload', () => ({
  buildTicketWebhookPayload: (...a: unknown[]) => state.buildTicketWebhookPayload(...a),
  fetchTicketCommentsForWebhook: (...a: unknown[]) => state.fetchTicketCommentsForWebhook(...a),
}));

// Keeps dispatch on the direct path instead of the inbound-outbox ledger,
// which is not what this suite is about.
vi.mock('@alga-psa/shared/services/email/inboundEmailConsumerDedupe', () => ({
  INBOUND_OUTBOX_EVENT_TYPES: new Set<string>(),
  withInboundOutboxDelivery: vi.fn(),
  newInboundDeliveryOwner: () => 'owner',
}));

import {
  registerWebhookSubscriber,
  unregisterWebhookSubscriber,
} from '../webhookSubscriber';

const TENANT = '11111111-1111-4111-8111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';
const OTHER_TICKET = '33333333-3333-4333-8333-333333333333';

const sub = (over: Record<string, unknown> = {}) => ({
  webhookId: 'w1',
  eventFilter: null,
  payloadFields: null,
  ...over,
});

const emitTicketUpdated = async () => {
  const [handler] = Array.from(state.handlers.get('TICKET_UPDATED')!);
  await handler({
    id: '44444444-4444-4444-8444-444444444444',
    timestamp: '2026-11-30T09:05:00.000Z',
    eventType: 'TICKET_UPDATED',
    payload: { tenantId: TENANT, ticketId: TICKET },
  });
};

beforeEach(async () => {
  state.handlers.clear();
  state.listForEventType.mockReset();
  state.enqueue.mockReset();
  state.fetchTicketCommentsForWebhook.mockReset();
  state.fetchTicketCommentsForWebhook.mockResolvedValue([]);
  state.buildTicketWebhookPayload.mockReset();
  state.buildTicketWebhookPayload.mockResolvedValue({
    ticket_id: TICKET,
    title: 'VPN tunnel down at Branch 4',
    status_name: 'In Progress',
    is_closed: false,
    board_id: 'board-1',
    assigned_to: null,
    tags: ['Escalated', 'vip'],
  });

  await unregisterWebhookSubscriber();
  await registerWebhookSubscriber();
});

describe('ticket webhook subscriber: event_filter gating', () => {
  it('still honours entity_ids', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'match', eventFilter: { entity_ids: [TICKET] } }),
      sub({ webhookId: 'miss', eventFilter: { entity_ids: [OTHER_TICKET] } }),
      sub({ webhookId: 'all', eventFilter: null }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(['all', 'match']);
  });

  it('applies entity_types against the payload entity', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'ticket', eventFilter: { entity_types: ['ticket'] } }),
      sub({ webhookId: 'project', eventFilter: { entity_types: ['project'] } }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId)).toEqual(['ticket']);
  });

  it('ANDs conditions and never delivers on a field the event did not carry', async () => {
    state.listForEventType.mockResolvedValue([
      sub({
        webhookId: 'board-in',
        eventFilter: { conditions: [{ field: 'board_id', operator: 'in', value: ['board-1', 'board-2'] }] },
      }),
      sub({
        webhookId: 'open-and-vpn',
        eventFilter: {
          conditions: [
            { field: 'is_closed', operator: 'equals', value: false },
            { field: 'title', operator: 'contains', value: 'vpn' },
          ],
        },
      }),
      sub({
        webhookId: 'one-fails',
        eventFilter: {
          conditions: [
            { field: 'is_closed', operator: 'equals', value: false },
            { field: 'status_name', operator: 'equals', value: 'Closed' },
          ],
        },
      }),
      sub({
        webhookId: 'absent-field',
        eventFilter: { conditions: [{ field: 'priority_name', operator: 'not_equals', value: 'Low' }] },
      }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(
      ['board-in', 'open-and-vpn'],
    );
  });

  it('filters on the full payload even when the allowlist drops the field', async () => {
    state.listForEventType.mockResolvedValue([
      sub({
        webhookId: 'ids-only',
        payloadFields: { ticket: [] },
        eventFilter: { conditions: [{ field: 'board_id', operator: 'equals', value: 'board-1' }] },
      }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.enqueue.mock.calls[0][0].payload).toEqual({ ticket_id: TICKET });
  });

  it('matches the payload tags any-of and case-insensitively', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'vip', eventFilter: { tags: ['VIP'] } }),
      sub({ webhookId: 'any-of', eventFilter: { tags: ['onsite', 'escalated'] } }),
      sub({ webhookId: 'miss', eventFilter: { tags: ['onsite'] } }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(['any-of', 'vip']);
  });

  it('never delivers a tags filter for an untagged ticket', async () => {
    state.buildTicketWebhookPayload.mockResolvedValue({ ticket_id: TICKET, tags: [] });
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'tagged', eventFilter: { tags: ['vip'] } }),
      sub({ webhookId: 'untagged', eventFilter: null }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId)).toEqual(['untagged']);
  });

  it('skips the comment-thread fetch when the filter rejects every subscriber', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ eventFilter: { conditions: [{ field: 'is_closed', operator: 'equals', value: true }] } }),
    ]);

    await emitTicketUpdated();

    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.fetchTicketCommentsForWebhook).not.toHaveBeenCalled();
  });
});

describe('ticket webhook subscriber: ids_only rows', () => {
  const emit = async (eventType: string, extra: Record<string, unknown> = {}) => {
    const [handler] = Array.from(state.handlers.get(eventType)!);
    await handler({
      id: '44444444-4444-4444-8444-444444444444',
      timestamp: '2026-11-30T09:05:00.000Z',
      eventType,
      payload: { tenantId: TENANT, ticketId: TICKET, ...extra },
    });
  };
  const payloads = () =>
    Object.fromEntries(state.enqueue.mock.calls.map(([job]) => [job.webhookId, job.payload]));

  it('sends ids only, filters on the full payload and leaves full rows unchanged', async () => {
    state.listForEventType.mockResolvedValue([
      sub({
        webhookId: 'ids',
        payloadMode: 'ids_only',
        eventFilter: { conditions: [{ field: 'title', operator: 'contains', value: 'vpn' }] },
      }),
      sub({ webhookId: 'ids-miss', payloadMode: 'ids_only', eventFilter: { entity_ids: [OTHER_TICKET] } }),
      sub({ webhookId: 'full', payloadMode: 'full' }),
    ]);

    await emit('TICKET_UPDATED');

    const sent = payloads();
    expect(Object.keys(sent).sort()).toEqual(['full', 'ids']);
    expect(sent.ids).toEqual({ ticket_id: TICKET, board_id: 'board-1' });
    expect(sent.full).toMatchObject({ title: 'VPN tunnel down at Branch 4', tags: ['Escalated', 'vip'] });
  });

  it.each([
    ['commentId', { commentId: 'comment-1' }],
    ['comment.id', { comment: { id: 'comment-1', content: 'secret text' } }],
  ])('adds comment_id from %s without loading the thread', async (_label, extra) => {
    state.buildTicketWebhookPayload.mockResolvedValue({
      ticket_id: TICKET,
      board_id: 'board-1',
      comment: { text: 'secret text', author: 'A' },
    });
    state.listForEventType.mockResolvedValue([sub({ webhookId: 'ids', payloadMode: 'ids_only' })]);

    await emit('TICKET_COMMENT_ADDED', extra);

    expect(payloads().ids).toEqual({ ticket_id: TICKET, board_id: 'board-1', comment_id: 'comment-1' });
    expect(state.fetchTicketCommentsForWebhook).not.toHaveBeenCalled();
  });
});
