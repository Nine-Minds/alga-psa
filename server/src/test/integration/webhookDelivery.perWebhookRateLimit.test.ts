import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { type RedisClientLike } from '@alga-psa/email';

const webhookModelState = vi.hoisted(() => ({
  getByIdMock: vi.fn(),
  getSigningSecretMock: vi.fn(),
  recordDeliveryMock: vi.fn(),
  updateStatsMock: vi.fn(),
}));

vi.mock('@/lib/webhooks/deliveryReceipt', () => ({ withWebhookDeliveryReceipt: async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver() }));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: {
    getById: (...args: unknown[]) => webhookModelState.getByIdMock(...args),
    getSigningSecret: (...args: unknown[]) => webhookModelState.getSigningSecretMock(...args),
    recordDelivery: (...args: unknown[]) => webhookModelState.recordDeliveryMock(...args),
    updateStats: (...args: unknown[]) => webhookModelState.updateStatsMock(...args),
  },
}));

vi.mock('@/lib/webhooks/autoDisable', () => ({
  maybeAutoDisable: vi.fn(async () => undefined),
}));

import {
  WebhookDeliveryQueue,
  type WebhookDeliveryJob,
} from '@/lib/webhooks/WebhookDeliveryQueue';
import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';
import { resetWaitSlots } from '@/lib/webhooks/waitSlots';
import { interleavingRateLimitRedis } from '../unit/api/interleavingRateLimitRedis';

function createMockRedis(): RedisClientLike & {
  inspectQueue(): Array<{ member: string; score: number }>;
} {
  const kv = new Map<string, string>();
  const { eval: consumeAtomically } = interleavingRateLimitRedis();
  const zsets = new Map<string, Map<string, number>>();
  const QUEUE_KEY = 'alga-psa:webhook-out:queue';

  function getZset(key: string) {
    let z = zsets.get(key);
    if (!z) {
      z = new Map();
      zsets.set(key, z);
    }
    return z;
  }

  return {
    eval: consumeAtomically,
    async get(key) {
      return kv.get(key) ?? null;
    },
    async set(key, value) {
      kv.set(key, value);
      return 'OK';
    },
    async del(key) {
      const keys = Array.isArray(key) ? key : [key];
      let removed = 0;
      for (const k of keys) {
        if (kv.delete(k)) removed += 1;
      }
      return removed;
    },
    async zAdd(key, item) {
      const z = getZset(key);
      const isNew = !z.has(item.value);
      z.set(item.value, item.score);
      return isNew ? 1 : 0;
    },
    async zRem(key, member) {
      return getZset(key).delete(member) ? 1 : 0;
    },
    async zRangeByScore(key, min, max, options) {
      const z = getZset(key);
      const entries = Array.from(z.entries())
        .filter(([, score]) => score >= min && score <= max)
        .sort(([, a], [, b]) => a - b)
        .map(([member]) => member);
      const offset = options?.LIMIT?.offset ?? 0;
      const count = options?.LIMIT?.count ?? entries.length;
      return entries.slice(offset, offset + count);
    },
    async zCard(key) {
      return getZset(key).size;
    },
    inspectQueue() {
      const z = getZset(QUEUE_KEY);
      return Array.from(z.entries()).map(([member, score]) => ({ member, score }));
    },
  };
}

async function startStubServer(): Promise<{ url: string; hits: () => number; attempts: () => unknown[]; close: () => Promise<void> }> {
  const attempts: unknown[] = [];
  const server = http.createServer((req, res) => {
    attempts.push(req.headers['x-alga-delivery-attempt']);
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind stub server');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits: () => attempts.length,
    attempts: () => attempts,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

// Counts polls instead of reading the clock, which the tests fake.
async function waitFor(fn: () => boolean, timeoutMs = 5_000): Promise<void> {
  for (let polls = timeoutMs / 5; polls > 0; polls -= 1) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor timed out');
}

describe('webhookDelivery per-webhook rate limit (T029)', () => {
  const TENANT = 'tenant-a';
  const WEBHOOK_ID = 'webhook-1';
  const RATE_LIMIT = 10;
  const TOKEN_INTERVAL_MS = 60_000 / RATE_LIMIT;
  const EVENTS = 30;
  const originalAllowPrivate = process.env.WEBHOOK_SSRF_ALLOW_PRIVATE;
  let stub: Awaited<ReturnType<typeof startStubServer>>;
  let redis: ReturnType<typeof createMockRedis>;

  beforeEach(async () => {
    process.env.WEBHOOK_SSRF_ALLOW_PRIVATE = 'true';
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-06T15:00:00.000Z') });
    resetWaitSlots();
    webhookModelState.getByIdMock.mockReset();
    webhookModelState.getSigningSecretMock.mockReset();
    webhookModelState.recordDeliveryMock.mockReset();
    webhookModelState.updateStatsMock.mockReset();
    webhookModelState.recordDeliveryMock.mockResolvedValue(undefined);
    webhookModelState.updateStatsMock.mockResolvedValue(null);
    webhookModelState.getSigningSecretMock.mockResolvedValue('shh');

    TokenBucketRateLimiter.resetInstance();
    WebhookDeliveryQueue.resetInstance();
    redis = createMockRedis();

    await TokenBucketRateLimiter.getInstance().initialize(
      async () => redis,
      { 'webhook-out': async () => ({ maxTokens: RATE_LIMIT, refillRate: RATE_LIMIT / 60 }) },
    );

    stub = await startStubServer();
    webhookModelState.getByIdMock.mockResolvedValue({
      tenant: TENANT,
      webhookId: WEBHOOK_ID,
      url: stub.url,
      method: 'POST',
      eventTypes: ['ticket.assigned'],
      customHeaders: null,
      verifySsl: false,
      isActive: true,
      rateLimitPerMin: RATE_LIMIT,
    });

    const queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await queue.initialize(async () => redis, processWebhookDeliveryJob);
  });

  afterEach(async () => {
    await WebhookDeliveryQueue.getInstance().shutdown();
    WebhookDeliveryQueue.resetInstance();
    TokenBucketRateLimiter.resetInstance();
    await stub.close();
    vi.useRealTimers();
    if (originalAllowPrivate === undefined) {
      delete process.env.WEBHOOK_SSRF_ALLOW_PRIVATE;
    } else {
      process.env.WEBHOOK_SSRF_ALLOW_PRIVATE = originalAllowPrivate;
    }
  });

  async function enqueueBurst(): Promise<void> {
    const queue = WebhookDeliveryQueue.getInstance();
    await Promise.all(Array.from({ length: EVENTS }, (_unused, i) => {
      const job: WebhookDeliveryJob = {
        webhookId: WEBHOOK_ID,
        eventId: `event-${i}`,
        eventType: 'ticket.assigned',
        occurredAt: '2026-05-06T15:00:00.000Z',
        tenantId: TENANT,
        payload: { ticket_id: `ticket-${i}`, tags: [] } as any,
        attempt: 1,
        deliverAt: Date.now() - 1,
      };
      return queue.enqueue(job);
    }));
  }

  const recorded = () => webhookModelState.recordDeliveryMock.mock.calls.map(([delivery]) => delivery);

  /** One poll of the queue; done when every event is either recorded or back in the queue. */
  async function poll(): Promise<void> {
    await WebhookDeliveryQueue.getInstance().process();
    await waitFor(() => recorded().length + redis.inspectQueue().length === EVENTS);
  }

  it('with rate_limit_per_min=10, 30 simultaneous jobs deliver 10 and space out the other 20 as attempt 1', async () => {
    const startedAt = Date.now();
    await enqueueBurst();
    expect(redis.inspectQueue()).toHaveLength(EVENTS);

    await poll();

    // Exactly 10 HTTP deliveries fired; waiting jobs leave no delivery row.
    expect(stub.hits()).toBe(RATE_LIMIT);
    expect(recorded()).toHaveLength(RATE_LIMIT);
    for (const delivery of recorded()) {
      expect(delivery).toMatchObject({ status: 'delivered', attemptNumber: 1 });
    }

    const waiting = redis.inspectQueue();
    expect(waiting).toHaveLength(EVENTS - RATE_LIMIT);
    expect(waiting.every(({ member }) => member.endsWith(':1'))).toBe(true);
    const wakeTimes = waiting.map(({ score }) => score).sort((a, b) => a - b);
    expect(wakeTimes).toEqual(waiting.map((_job, i) => startedAt + (i + 1) * TOKEN_INTERVAL_MS));
  });

  it('delivers every event of a burst exactly once, each as attempt 1', async () => {
    const tryConsume = vi.spyOn(TokenBucketRateLimiter.getInstance(), 'tryConsumeAtomic');
    await enqueueBurst();
    await poll();
    for (let polls = 0; polls < 100 && redis.inspectQueue().length > 0; polls += 1) {
      vi.setSystemTime(Date.now() + 2_000);
      await poll();
    }

    expect(redis.inspectQueue()).toEqual([]);
    expect(recorded()).toHaveLength(EVENTS);
    expect(new Set(recorded().map((delivery) => delivery.eventId)).size).toBe(EVENTS);
    expect(recorded().every((delivery) => delivery.status === 'delivered' && delivery.attemptNumber === 1)).toBe(true);
    expect(stub.attempts()).toEqual(Array(EVENTS).fill('1'));
    // No busy loop: 30 first tries, then about one wake per waiting job.
    expect(tryConsume.mock.calls.length).toBeLessThanOrEqual(EVENTS + 2 * (EVENTS - RATE_LIMIT));
  });
});
