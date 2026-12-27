import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClientLike } from '@alga-psa/email';

const state = vi.hoisted(() => ({
  webhook: null as Record<string, any> | null,
  tryConsumeAtomic: vi.fn(),
  send: vi.fn(),
  recordDelivery: vi.fn(),
  updateStats: vi.fn(),
  autoDisable: vi.fn(),
}));

vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('../deliveryReceipt', () => ({
  withWebhookDeliveryReceipt: async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver(),
}));
vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: { getInstance: () => ({ tryConsumeAtomic: state.tryConsumeAtomic }) },
}));
vi.mock('../autoDisable', () => ({ maybeAutoDisable: state.autoDisable }));
vi.mock('../transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('../webhookModel', () => ({
  webhookModel: {
    getById: async () => state.webhook,
    getSigningSecret: async () => 'secret',
    recordDelivery: state.recordDelivery,
    updateStats: state.updateStats,
  },
}));

import { WebhookDeliveryQueue, type WebhookDeliveryJob } from '../WebhookDeliveryQueue';
import { enqueueDeliveryRetry } from '../deliveryRetry';
import { MAX_WEBHOOK_WAIT_MS, processWebhookDeliveryJob } from '../processWebhookDeliveryJob';
import { resetWaitSlots } from '../waitSlots';

const NOW = new Date('2026-12-22T12:00:00.000Z').getTime();
const TENANT = '11111111-1111-4111-8111-111111111111';
const WEBHOOK = '22222222-2222-4222-8222-222222222222';
const EVENT = '33333333-3333-4333-8333-333333333333';
const REFUSED = { allowed: false, remaining: 0, retryAfterMs: 600 };

const job = (over: Partial<WebhookDeliveryJob> = {}): WebhookDeliveryJob => ({
  webhookId: WEBHOOK, eventId: EVENT, eventType: 'ticket.created', occurredAt: '2026-12-22T10:59:00.000Z',
  tenantId: TENANT, payload: { ticket_id: 't-1' }, attempt: 1, deliverAt: 0, ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  resetWaitSlots();
  state.tryConsumeAtomic.mockResolvedValue(REFUSED);
  state.send.mockResolvedValue({ ok: true, status: 200, headers: {}, text: '' });
  state.webhook = {
    tenant: TENANT, webhookId: WEBHOOK, url: 'https://client.example.org/hook', method: 'POST',
    customHeaders: null, verifySsl: true, isActive: true, rateLimitPerMin: 100,
  };
});
afterEach(() => vi.useRealTimers());

describe('waiting limit', () => {
  it('waits without a log entry until the limit is reached', async () => {
    await expect(processWebhookDeliveryJob(job({ waitingSince: NOW - MAX_WEBHOOK_WAIT_MS + 5_000 })))
      .resolves.toEqual({ outcome: 'wait', reason: 'rate_limited', retryDelayMs: 600 });
    expect(state.recordDelivery).not.toHaveBeenCalled();
  });

  it('wakes no later than the limit when the backlog is longer', async () => {
    state.webhook!.rateLimitPerMin = 1;
    state.tryConsumeAtomic.mockResolvedValue({ ...REFUSED, retryAfterMs: 60_000 });
    const waitingSince = NOW - MAX_WEBHOOK_WAIT_MS + 90_000;
    const delays: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const result = await processWebhookDeliveryJob(job({ waitingSince }));
      delays.push((result as { retryDelayMs: number }).retryDelayMs);
    }
    expect(delays).toEqual([60_000, 90_000, 90_000]);
  });

  it('gives up past the limit, leaving an entry that can be retried', async () => {
    WebhookDeliveryQueue.resetInstance();
    const kv = new Map<string, string>();
    const members = new Set<string>();
    const queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await queue.initialize(async () => ({
      get: async (key: string) => kv.get(key) ?? null,
      set: async (key: string, value: string) => { kv.set(key, value); return 'OK'; },
      del: async (key: string) => Number(kv.delete(key)),
      zAdd: async (_key: string, item: { value: string }) => { members.add(item.value); return 1; },
      zRem: async (_key: string, member: string) => Number(members.delete(member)),
      zRangeByScore: async () => [...members],
      zCard: async () => members.size,
    }) as unknown as RedisClientLike, processWebhookDeliveryJob);

    try {
      await queue.enqueue(job({ attempt: 2, waitingSince: NOW - MAX_WEBHOOK_WAIT_MS }));
      await queue.process();
      await vi.advanceTimersByTimeAsync(0);

      expect(members.size).toBe(0);
      expect(state.recordDelivery).toHaveBeenCalledTimes(1);
      const entry = state.recordDelivery.mock.calls[0]![0];
      expect(entry).toMatchObject({
        tenant: TENANT, webhookId: WEBHOOK, eventId: EVENT, status: 'wait_expired', errorMessage: 'rate_limited', attemptNumber: 2,
        requestBody: { event_id: EVENT, event_type: 'ticket.created', tenant_id: TENANT, data: { ticket_id: 't-1' } },
      });
      expect(state.send).not.toHaveBeenCalled();
      expect(state.updateStats).not.toHaveBeenCalled();
      expect(state.autoDisable).not.toHaveBeenCalled();

      await expect(enqueueDeliveryRetry(entry, TENANT)).resolves.toEqual({ queued: true, eventId: EVENT });
      expect([...members]).toEqual([`${EVENT}:${WEBHOOK}:1`]);
      expect(JSON.parse([...kv.values()][0]!)).not.toHaveProperty('waitingSince');
    } finally {
      await queue.shutdown();
    }
  });

  it('sends a delivery that may go when it wakes, however long it waited', async () => {
    state.tryConsumeAtomic.mockResolvedValue({ allowed: true, remaining: 0 });
    await expect(processWebhookDeliveryJob(job({ waitingSince: NOW - 2 * MAX_WEBHOOK_WAIT_MS })))
      .resolves.toEqual({ outcome: 'delivered' });
    expect(state.recordDelivery.mock.calls[0]![0]).toMatchObject({ status: 'delivered', attemptNumber: 1 });
  });

  it('records nothing for a webhook that was paused or removed meanwhile', async () => {
    state.webhook!.isActive = false;
    await expect(processWebhookDeliveryJob(job({ waitingSince: NOW - MAX_WEBHOOK_WAIT_MS })))
      .resolves.toMatchObject({ outcome: 'abandoned' });
    expect(state.recordDelivery).not.toHaveBeenCalled();
  });
});
