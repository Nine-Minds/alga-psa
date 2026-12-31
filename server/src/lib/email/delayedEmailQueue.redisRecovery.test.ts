import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { DelayedEmailQueue, type RedisClientLike } from '../../../../packages/email/src/DelayedEmailQueue';

function makeRedis(overrides: Partial<RedisClientLike>): RedisClientLike {
  return {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    del: vi.fn().mockResolvedValue(0),
    zAdd: vi.fn().mockResolvedValue(0),
    zRem: vi.fn().mockResolvedValue(0),
    zRangeByScore: vi.fn().mockResolvedValue([]),
    zCard: vi.fn().mockResolvedValue(0),
    ...overrides,
  };
}

describe('DelayedEmailQueue Redis recovery', () => {
  afterEach(async () => {
    try {
      await DelayedEmailQueue.getInstance().shutdown();
    } catch {
      // ignore
    }
    DelayedEmailQueue.resetInstance();
    vi.useRealTimers();
  });

  it('recreates the Redis client after a zRangeByScore timeout', async () => {
    vi.useFakeTimers();

    const hangingRedis = makeRedis({
      zRangeByScore: vi.fn(() => new Promise<string[]>(() => {})),
    });

    const workingRedis = makeRedis({
      zRangeByScore: vi.fn().mockResolvedValue([]),
    });

    const redisGetter = vi
      .fn()
      .mockResolvedValueOnce(hangingRedis)
      .mockResolvedValueOnce(workingRedis);

    const queue = DelayedEmailQueue.getInstance({
      checkIntervalMs: 60_000,
      redisTimeoutMs: 10,
      batchSize: 10,
    });

    await queue.initialize(redisGetter, vi.fn().mockResolvedValue(undefined));

    const resultPromise = queue.processReady();
    await vi.advanceTimersByTimeAsync(20);
    await expect(resultPromise).resolves.toBe(0);

    expect(redisGetter).toHaveBeenCalledTimes(2);
    expect(hangingRedis.zRangeByScore).toHaveBeenCalledTimes(1);
    expect(workingRedis.zRangeByScore).toHaveBeenCalledTimes(1);
  });

  it.runIf(Boolean(process.env.RENDER_PROVENANCE_REDIS_URL))(
    'clears a settled attempt without removing a newer claim for the same PDF',
    async () => {
      const { createClient } = createRequire(import.meta.url)('redis') as typeof import('redis');
      const redis = createClient({ url: process.env.RENDER_PROVENANCE_REDIS_URL });
      await redis.connect();
      const queue = DelayedEmailQueue.getInstance({ checkIntervalMs: 60_000 });
      const first = {
        tenant: randomUUID(), invoiceId: randomUUID(), documentId: randomUUID(), fileId: randomUUID(),
        generationKey: randomUUID(), attemptId: randomUUID(), sha256: 'digest',
      };
      const second = { ...first, attemptId: randomUUID() };
      try {
        await queue.initialize(async () => redis, vi.fn());
        const claim = await queue.beginImmediatePdfDelivery(first, 'shared-operation');
        if (claim.existing) throw new Error('The first attempt did not acquire its claim');
        await claim.finish('failed');
        const next = await queue.beginImmediatePdfDelivery(second, 'shared-operation');
        expect(next.existing).toBeUndefined();

        await queue.clearSettledPdf(first, 'shared-operation');
        await expect(queue.readPdfOperation(first.tenant, 'shared-operation')).resolves.toMatchObject({
          attemptId: second.attemptId,
        });
        await expect(queue.beginImmediatePdfDelivery({ ...second, attemptId: randomUUID() }))
          .resolves.toMatchObject({ existing: 'unconfirmed' });
      } finally {
        await queue.clearSettledPdf(second, 'shared-operation');
        await redis.quit();
      }
    },
  );
});

