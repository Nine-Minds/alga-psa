import { createClient, RedisClientType } from 'redis';
import { getSecret } from '../../utils/getSecret';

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

async function resolveRedisAuth(): Promise<{ username?: string; password?: string }> {
  const username = process.env.DEBUG_STREAM_REDIS_USERNAME || process.env.REDIS_USERNAME || undefined;
  // Docker Compose mounts the password as the redis_password secret file.
  const password = process.env.DEBUG_STREAM_REDIS_PASSWORD
    || await getSecret('redis_password', 'REDIS_PASSWORD')
    || undefined;
  return { username, password };
}

export async function createDebugStreamClient(): Promise<RedisClientType> {
  const url = resolveRedisUrl();
  const { username, password } = await resolveRedisAuth();

  const client = createClient({ url, username, password }) as RedisClientType;
  client.on('error', (err) => {
    console.error('[ext-debug] redis error', err);
  });
  await client.connect();
  return client;
}

export function getDebugStreamPrefix(): string {
  return process.env.RUNNER_DEBUG_REDIS_STREAM_PREFIX || 'ext-debug:';
}
