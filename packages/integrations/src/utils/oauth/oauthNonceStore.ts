/**
 * Namespaced single-use nonce store for signed OAuth state (mechanism A).
 *
 * `consumeOAuthNonce` is atomic: Redis `DEL` returns 1 for exactly one caller.
 * Redis is shared across processes; the in-memory fallback is per-process and
 * only used when Redis is unavailable (same trade-off as the Microsoft email
 * nonce store).
 */
import { getSharedRedisClient, type SharedRedisClient } from '@alga-psa/core/redis';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';

const DEFAULT_TTL_SECONDS = 10 * 60;

const memoryStore = new Map<string, { consumed: boolean; expiresAt: number }>();

async function getNonceRedisClient(): Promise<SharedRedisClient | null> {
  try {
    return await getSharedRedisClient();
  } catch (error) {
    logger.error('[OAuthNonceStore] Redis unavailable', error instanceof Error ? error.message : error);
    return null;
  }
}

const key = (namespace: string, nonce: string) => `oauth_state:${namespace}:${nonce}`;

export async function storeOAuthNonce(
  namespace: string,
  nonce: string,
  ttlSeconds = DEFAULT_TTL_SECONDS
): Promise<void> {
  const k = key(namespace, nonce);
  try {
    const client = await getNonceRedisClient();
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
    const client = await getNonceRedisClient();
    if (client) {
      if ((await client.del(k)) === 1) return true;
      // Already consumed or never stored, unless it was stored in memory during
      // an outage. Unknown nonces still fail below.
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
