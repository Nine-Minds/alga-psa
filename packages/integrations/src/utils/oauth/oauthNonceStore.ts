/**
 * Namespaced single-use nonce store for signed OAuth state (mechanism A).
 *
 * `consumeOAuthNonce` is atomic: Redis `DEL` returns 1 for exactly one caller.
 * Redis is shared across processes; the in-memory fallback is per-process and
 * only used when Redis is unavailable (same trade-off as the Microsoft email
 * nonce store).
 */
import { createClient, type RedisClientType } from 'redis';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getRedisConfig } from '@alga-psa/event-bus';

const DEFAULT_TTL_SECONDS = 10 * 60;

let redisClientPromise: Promise<RedisClientType | null> | null = null;
const memoryStore = new Map<string, { consumed: boolean; expiresAt: number }>();

async function getRedisClient(): Promise<RedisClientType | null> {
  if (!redisClientPromise) {
    redisClientPromise = (async () => {
      try {
        const config = getRedisConfig();
        const secretProvider = await getSecretProviderInstance();
        const password =
          (await secretProvider.getAppSecret('redis_password')) || process.env.REDIS_PASSWORD || undefined;
        const client = createClient({ url: config.url, password });
        client.on('error', (error) => logger.error('[OAuthNonceStore] Redis client error', error));
        await client.connect();
        return client as RedisClientType;
      } catch (error) {
        logger.error('[OAuthNonceStore] Failed to create Redis client', error);
        return null;
      }
    })();
  }
  return redisClientPromise;
}

const key = (namespace: string, nonce: string) => `oauth_state:${namespace}:${nonce}`;

export async function storeOAuthNonce(
  namespace: string,
  nonce: string,
  ttlSeconds = DEFAULT_TTL_SECONDS
): Promise<void> {
  const k = key(namespace, nonce);
  try {
    const client = await getRedisClient();
    if (client) {
      await client.set(k, '1', { EX: ttlSeconds });
      return;
    }
  } catch (error) {
    logger.warn('[OAuthNonceStore] Falling back to in-memory nonce storage', error instanceof Error ? error.message : error);
  }
  memoryStore.set(k, { consumed: false, expiresAt: Date.now() + ttlSeconds * 1000 });
}

/** Returns true only for the first successful consume of a stored nonce. */
export async function consumeOAuthNonce(namespace: string, nonce: string): Promise<boolean> {
  const k = key(namespace, nonce);
  try {
    const client = await getRedisClient();
    if (client) {
      return (await client.del(k)) === 1;
    }
  } catch (error) {
    logger.warn('[OAuthNonceStore] Redis unavailable while consuming nonce', error instanceof Error ? error.message : error);
  }
  const stored = memoryStore.get(k);
  if (!stored || stored.consumed || stored.expiresAt <= Date.now()) return false;
  stored.consumed = true;
  return true;
}

/** Shared signing-secret resolver (NEXTAUTH_SECRET with secret-provider fallback). */
export async function getOAuthStateSigningSecret(): Promise<string | null> {
  const fromEnv = process.env.NEXTAUTH_SECRET?.trim();
  if (fromEnv) return fromEnv;
  try {
    const provider = await getSecretProviderInstance();
    return (await provider.getAppSecret('NEXTAUTH_SECRET'))?.trim() || null;
  } catch {
    return null;
  }
}
