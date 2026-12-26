import { openDedicatedRedisClient, type DedicatedRedisClient } from '@alga-psa/core/redis';

function resolveRedisUrl(): string {
  if (process.env.DEBUG_STREAM_REDIS_URL && process.env.DEBUG_STREAM_REDIS_URL.trim()) {
    return process.env.DEBUG_STREAM_REDIS_URL.trim();
  }
  if (process.env.REDIS_URL && process.env.REDIS_URL.trim()) {
    return process.env.REDIS_URL.trim();
  }
  const host = process.env.REDIS_HOST || 'localhost';
  const port = process.env.REDIS_PORT || '6379';
  return `redis://${host}:${port}`;
}

function resolveRedisAuth(): { username?: string; password?: string } {
  const username = process.env.DEBUG_STREAM_REDIS_USERNAME || process.env.REDIS_USERNAME || undefined;
  const password = process.env.DEBUG_STREAM_REDIS_PASSWORD || process.env.REDIS_PASSWORD || undefined;
  return { username, password };
}

/**
 * Always a dedicated connection: DEBUG_STREAM_REDIS_URL may name another Redis,
 * and the SSE reader blocks. The caller must close it.
 */
export async function createDebugStreamClient(): Promise<DedicatedRedisClient> {
  return openDedicatedRedisClient('ext-debug-stream', {
    url: resolveRedisUrl(),
    ...resolveRedisAuth(),
  });
}

export function getDebugStreamPrefix(): string {
  return process.env.RUNNER_DEBUG_REDIS_STREAM_PREFIX || 'ext-debug:';
}
