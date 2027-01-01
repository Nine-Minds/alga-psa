import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClientLike } from '@alga-psa/email';

import {
  WebhookDeliveryQueue,
  type WebhookDeliveryJob,
  type WebhookDeliveryProcessor,
} from '@/lib/webhooks/WebhookDeliveryQueue';

function createMockRedis(): RedisClientLike {
  const kv = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();

  function getZset(key: string) {
    let z = zsets.get(key);
    if (!z) {
      z = new Map();
      zsets.set(key, z);
    }
    return z;
  }

  return {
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
  };
}

describe('webhookDelivery ZSET atomicity (T030)', () => {
  let redis: RedisClientLike;

  beforeEach(() => {
    redis = createMockRedis();
    WebhookDeliveryQueue.resetInstance();
  });

  afterEach(async () => {
    // Drain whatever singleton is currently set, then clear.
    try {
      await WebhookDeliveryQueue.getInstance().shutdown();
    } catch {
      // queue may have already been replaced
    }
    WebhookDeliveryQueue.resetInstance();
  });

  it('two racing workers on the same job: one zRem wins, the other exits without invoking the processor', async () => {
    const processorSpy: WebhookDeliveryProcessor = vi.fn(async () => ({ outcome: 'delivered' as const }));

    // Worker A
    const workerA = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await workerA.initialize(async () => redis, processorSpy);

    // Detach the singleton so we can mint a second worker that shares the same Redis state
    // (simulating two pods running side-by-side).
    WebhookDeliveryQueue.resetInstance();

    const workerB = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await workerB.initialize(async () => redis, processorSpy);

    expect(workerA).not.toBe(workerB);

    // Enqueue one job that's immediately ready.
    const job: WebhookDeliveryJob = {
      webhookId: 'webhook-1',
      eventId: 'event-race',
      eventType: 'ticket.assigned',
      occurredAt: '2026-05-06T15:00:00.000Z',
      tenantId: 'tenant-a',
      payload: { ticket_id: 't1', tags: [] } as any,
      attempt: 1,
      deliverAt: Date.now() - 1,
    };
    await workerA.enqueue(job);

    // Race the two workers' process cycles.
    await Promise.all([workerA.process(), workerB.process()]);

    // Drain in-flight on both workers.
    await workerA.shutdown();
    await workerB.shutdown();

    // Exactly one worker won the claim and ran the processor.
    expect(processorSpy).toHaveBeenCalledTimes(1);
  });

  async function twoWorkers(processor: WebhookDeliveryProcessor) {
    const workerA = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await workerA.initialize(async () => redis, processor);
    WebhookDeliveryQueue.resetInstance();
    const workerB = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await workerB.initialize(async () => redis, processor);
    return { workerA, workerB };
  }

  const waitingJob = (): WebhookDeliveryJob => ({
    webhookId: 'webhook-1',
    eventId: 'event-wait',
    eventType: 'ticket.assigned',
    occurredAt: '2026-05-06T15:00:00.000Z',
    tenantId: 'tenant-a',
    payload: { ticket_id: 't1', tags: [] } as any,
    attempt: 1,
    deliverAt: Date.now() - 1,
  });
  const queued = () => redis.zRangeByScore('alga-psa:webhook-out:queue', 0, Number.MAX_SAFE_INTEGER);

  it('two racing workers neither lose nor double a job requeued with the same attempt', async () => {
    const processor = vi.fn<WebhookDeliveryProcessor>()
      .mockResolvedValueOnce({ outcome: 'wait', reason: 'rate_limited', retryDelayMs: 0 })
      .mockResolvedValue({ outcome: 'delivered' });
    const { workerA, workerB } = await twoWorkers(processor);
    await workerA.enqueue(waitingJob());

    for (let i = 0; i < 20; i += 1) {
      await Promise.all([workerA.process(), workerB.process()]);
    }
    await workerA.shutdown();
    await workerB.shutdown();

    expect(processor.mock.calls.map(([job]) => job.attempt)).toEqual([1, 1]);
    expect(await queued()).toEqual([]);
  });

  it('a worker with an outdated ready list puts a waiting job back instead of trying it early', async () => {
    const processor = vi.fn<WebhookDeliveryProcessor>()
      .mockResolvedValue({ outcome: 'wait', reason: 'rate_limited', retryDelayMs: 60_000 });
    const { workerA, workerB } = await twoWorkers(processor);
    await workerA.enqueue(waitingJob());

    // B reads the ready list, then A claims the job and requeues it before B claims.
    const readReady = redis.zRangeByScore.bind(redis);
    vi.spyOn(redis, 'zRangeByScore').mockImplementationOnce(async (...args) => {
      const outdated = await readReady(...args);
      await workerA.process();
      await vi.waitFor(async () => expect(await queued()).toHaveLength(1));
      return outdated;
    });
    await workerB.process();
    await workerA.shutdown();
    await workerB.shutdown();

    expect(processor).toHaveBeenCalledTimes(1);
    expect(await queued()).toEqual(['event-wait:webhook-1:1']);
    expect(await redis.zRangeByScore('alga-psa:webhook-out:queue', 0, Date.now())).toEqual([]);
  });
});
