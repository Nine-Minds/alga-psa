import type { TokenBucketRedisClient } from '@alga-psa/core/rateLimit';

const yieldToOtherRequests = () => new Promise<void>((resolve) => queueMicrotask(resolve));

/** GET and SET can interleave across callers. EVAL performs the consume without yielding. */
export function interleavingRateLimitRedis(): TokenBucketRedisClient {
  const buckets = new Map<string, string>();
  return {
    async get(key) {
      const stored = buckets.get(key) ?? null;
      await yieldToOtherRequests();
      return stored;
    },
    async set(key, value) {
      await yieldToOtherRequests();
      buckets.set(key, value);
    },
    async eval(script, { keys: [key], arguments: [capacity, refill, tokensNeeded] }) {
      if (!script.includes("redis.call('TIME')")) throw new Error('Expected atomic consume script');
      await yieldToOtherRequests();
      const now = Date.now();
      let tokens = Number(capacity);
      if (buckets.has(key)) {
        try {
          const prior = JSON.parse(buckets.get(key)!);
          if (typeof prior.tokens !== 'number' || prior.tokens < 0 || prior.tokens > tokens ||
              typeof prior.lastRefillMs !== 'number' || prior.lastRefillMs <= 0) throw new Error('corrupt');
          tokens = Math.min(tokens, prior.tokens + Math.max(0, now - prior.lastRefillMs) * Number(refill) / 1000);
        } catch {
          buckets.delete(key);
          return [0, -1, 0];
        }
      }
      const requested = Number(tokensNeeded);
      const allowed = tokens >= requested;
      if (allowed) tokens -= requested;
      buckets.set(key, JSON.stringify({ tokens, lastRefillMs: now }));
      return [Number(allowed), Math.floor(tokens), allowed ? 0 : Math.ceil(1000 * (requested - tokens) / Number(refill))];
    },
  };
}
