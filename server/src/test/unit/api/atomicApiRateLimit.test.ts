import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TokenBucketRateLimiter, type TokenBucketRedisClient } from '@alga-psa/core/rateLimit';
import { interleavingRateLimitRedis } from './interleavingRateLimitRedis';
import { enforceApiRateLimit } from '@/lib/api/rateLimit/enforce';

const config = vi.hoisted(() => ({ maxTokens: 7, refillRate: 0.001 }));
vi.mock('@/lib/api/rateLimit/apiRateLimitConfigGetter', () => ({ apiRateLimitConfigGetter: async () => config }));

afterEach(() => {
  TokenBucketRateLimiter.resetInstance();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function exerciseApi(redis: TokenBucketRedisClient, override?: number) {
  vi.stubEnv('RATE_LIMIT_ENFORCE', 'true');
  const limiter = TokenBucketRateLimiter.getInstance();
  await limiter.initialize(async () => redis);
  const legacy = vi.spyOn(limiter, 'tryConsume');
  const atomic = vi.spyOn(limiter, 'tryConsumeAtomic');
  const expected = override ?? config.maxTokens;
  const context = {
    tenant: randomUUID(), userId: randomUUID(), apiKeyId: randomUUID(),
    ...(override ? { rateLimitConfig: { ...config, maxTokens: override } } : {}),
  };
  const results = await Promise.allSettled(Array.from({ length: 200 }, () => enforceApiRateLimit('/api/v1/tickets', context)));
  const accepted = results.filter((result) => result.status === 'fulfilled');
  expect(accepted).toHaveLength(expected);
  expect(accepted.map((result) => result.value?.limit)).toEqual(Array(expected).fill(expected));
  for (const result of results.filter((item) => item.status === 'rejected')) {
    expect(result.reason).toMatchObject({ headers: { 'X-RateLimit-Limit': String(expected), 'X-RateLimit-Remaining': '0' } });
  }
  expect(atomic).toHaveBeenCalledTimes(200);
  expect(legacy).not.toHaveBeenCalled();
}

describe('T005: concurrent API enforcement', () => {
  it.each([undefined, 13])('allows exactly the enforced capacity (override %s)', async (override) => {
    await exerciseApi(interleavingRateLimitRedis(), override);
  });

  if (process.env.TEST_RESOURCE_REDIS_URL) {
    it('runs the same burst against real Redis Lua execution', async () => {
      const redis = createClient({ url: process.env.TEST_RESOURCE_REDIS_URL });
      await redis.connect();
      try {
        await exerciseApi(redis, 13);
      } finally {
        await redis.quit();
      }
    });
  }
});

describe('T006: atomic failure policy', () => {
  it.each(['open', 'closed'] as const)('distinguishes corrupt buckets from unavailable Redis (%s)', async (failurePolicy) => {
    const redis = interleavingRateLimitRedis();
    const limiter = TokenBucketRateLimiter.getInstance();
    const evalScript = vi.spyOn(redis, 'eval');
    await limiter.initialize(async () => redis);
    const consume = () => limiter.tryConsumeAtomic('test', 'tenant', 'subject', 1, { failurePolicy, config });
    await redis.set('alga-psa:ratelimit:bucket:test:tenant:subject', '{"tokens":-2}');
    await expect(consume()).resolves.toMatchObject({ allowed: false, remaining: -1 });
    await expect(consume()).resolves.toMatchObject({ allowed: true, remaining: 6 });
    evalScript.mockRejectedValueOnce(new Error('Redis transport unavailable'));
    await expect(consume()).resolves.toMatchObject({ allowed: failurePolicy === 'open', remaining: -1, failure: 'eval-error' });
    delete redis.eval;
    await expect(consume()).resolves.toMatchObject({ allowed: failurePolicy === 'open', remaining: -1, failure: 'unavailable' });
  });
});
