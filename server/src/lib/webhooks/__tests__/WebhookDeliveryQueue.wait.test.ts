import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClientLike } from '@alga-psa/email';

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: logger }));

import { WebhookDeliveryQueue, type WebhookDeliveryJob, type WebhookDeliveryProcessResult } from '../WebhookDeliveryQueue';

const START = new Date('2026-12-22T12:00:00.000Z').getTime();
const MEMBER = 'event-1:webhook-1';
const job: WebhookDeliveryJob = {
  webhookId: 'webhook-1', eventId: 'event-1', eventType: 'ticket.created', occurredAt: '2026-12-22T00:00:00.000Z',
  tenantId: 'tenant-a', payload: {}, attempt: 1, deliverAt: START,
};

function memoryRedis() {
  const kv = new Map<string, string>();
  const scores = new Map<string, number>();
  return {
    scores,
    stored: (member: string) => JSON.parse(kv.get(`alga-psa:webhook-out:data:${member}`)!) as WebhookDeliveryJob,
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: string) => { kv.set(key, value); return 'OK'; },
    del: async (key: string | string[]) => [key].flat().filter((k) => kv.delete(k)).length,
    zAdd: async (_key: string, item: { score: number; value: string }) => { scores.set(item.value, item.score); return 1; },
    zRem: async (_key: string, member: string) => (scores.delete(member) ? 1 : 0),
    zRangeByScore: async (_key: string, min: number, max: number) =>
      [...scores].filter(([, score]) => score >= min && score <= max).map(([member]) => member),
    zCard: async () => scores.size,
  };
}

describe('waiting deliveries', () => {
  let redis: ReturnType<typeof memoryRedis>;
  let queue: WebhookDeliveryQueue;
  const processor = vi.fn<(job: WebhookDeliveryJob) => Promise<WebhookDeliveryProcessResult>>();

  const processAt = async (time: number, result: WebhookDeliveryProcessResult) => {
    vi.setSystemTime(time);
    processor.mockResolvedValueOnce(result);
    await queue.process();
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(async () => {
    vi.useFakeTimers({ now: START });
    vi.clearAllMocks();
    processor.mockReset();
    WebhookDeliveryQueue.resetInstance();
    redis = memoryRedis();
    queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await queue.initialize(async () => redis as unknown as RedisClientLike, processor);
  });

  afterEach(async () => {
    await queue.shutdown();
    vi.useRealTimers();
  });

  it('keep the attempt and the first queue time, and start one waiting clock', async () => {
    await queue.enqueue(job);
    const { messageId } = redis.stored(`${MEMBER}:1`);

    // More waits than there are attempts.
    for (let wait = 0; wait < 8; wait += 1) {
      const at = START + 1_000 + wait * 10_000;
      await processAt(at, { outcome: 'wait', reason: 'rate_limited', retryDelayMs: 7_000 });
      expect([...redis.scores]).toEqual([[`${MEMBER}:1`, at + 7_000]]);
      expect(redis.stored(`${MEMBER}:1`)).toMatchObject({
        attempt: 1, queuedAt: START, waitingSince: START + 1_000, deliverAt: at + 7_000, messageId,
      });
    }
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('stop the waiting clock on a real attempt, which counts and backs off as before', async () => {
    await queue.enqueue(job);
    await processAt(START, { outcome: 'wait', reason: 'lease_held', retryDelayMs: 5_000 });
    await processAt(START + 5_000, { outcome: 'retry' });

    expect([...redis.scores]).toEqual([[`${MEMBER}:2`, START + 65_000]]);
    expect(redis.stored(`${MEMBER}:2`)).toMatchObject({ attempt: 2, queuedAt: START });
    expect(redis.stored(`${MEMBER}:2`)).not.toHaveProperty('waitingSince');
  });

  it('are put back unprocessed when claimed before their time', async () => {
    await queue.enqueue({ ...job, deliverAt: START + 60_000, waitingSince: START - 1_000 });
    vi.spyOn(redis, 'zRangeByScore').mockResolvedValueOnce([`${MEMBER}:1`]);
    await queue.process();

    expect(processor).not.toHaveBeenCalled();
    expect([...redis.scores]).toEqual([[`${MEMBER}:1`, START + 60_000]]);
    expect(redis.stored(`${MEMBER}:1`)).toMatchObject({ attempt: 1, queuedAt: START, waitingSince: START - 1_000 });
  });
});
