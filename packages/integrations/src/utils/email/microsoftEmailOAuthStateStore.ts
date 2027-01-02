/**
 * Single-use nonce store for the Microsoft inbound-email mailbox OAuth state.
 *
 * A successful callback consumes the nonce so the same signed state cannot be
 * replayed to swap credentials twice. Redis-backed with an in-memory fallback,
 * mirroring the Microsoft email setup state store.
 */

import { getSharedRedisClient, type SharedRedisClient } from '@alga-psa/core/redis';
import logger from '@alga-psa/core/logger';

const STATE_NAMESPACE = 'microsoft:email_oauth';
const DEFAULT_TTL_SECONDS = 10 * 60;

const memoryStore = new Map<string, { consumed: boolean; expiresAt: number }>();

async function getStateRedisClient(): Promise<SharedRedisClient | null> {
  try {
    return await getSharedRedisClient();
  } catch (error) {
    logger.error(
      '[MicrosoftEmailOAuthStateStore] Redis unavailable',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

function buildKey(nonce: string): string {
  return `${STATE_NAMESPACE}:${nonce}`;
}

export async function storeMicrosoftEmailOAuthNonce(
  nonce: string,
  ttlSeconds = DEFAULT_TTL_SECONDS
): Promise<void> {
  const key = buildKey(nonce);
  try {
    const client = await getStateRedisClient();
    if (client) {
      await client.set(key, '1', { EX: ttlSeconds });
      return;
    }
  } catch (error) {
    logger.warn(
      '[MicrosoftEmailOAuthStateStore] Falling back to in-memory nonce storage',
      error instanceof Error ? error.message : error
    );
  }

  memoryStore.set(key, {
    consumed: false,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

/**
 * Atomically mark a nonce as used. Returns `true` only on the first successful
 * consume; a replayed state (second use of the same nonce) returns `false`.
 */
export async function consumeMicrosoftEmailOAuthNonce(
  nonce: string
): Promise<boolean> {
  const key = buildKey(nonce);
  try {
    const client = await getStateRedisClient();
    if (client) {
      const removed = await client.del(key);
      if (removed === 1) return true;
      // A missing key means it was already consumed or never stored, unless it
      // was stored in memory during an outage. Unknown nonces still fail below.
    }
  } catch (error) {
    logger.warn(
      '[MicrosoftEmailOAuthStateStore] Redis unavailable while consuming nonce',
      error instanceof Error ? error.message : error
    );
  }

  const stored = memoryStore.get(key);
  if (!stored || stored.consumed || stored.expiresAt <= Date.now()) return false;
  stored.consumed = true;
  return true;
}
