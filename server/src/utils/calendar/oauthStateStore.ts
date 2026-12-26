import { getSharedRedisClient, type SharedRedisClient } from '@alga-psa/core/redis';
import logger from '@alga-psa/core/logger';
import type { CalendarOAuthState } from '@/interfaces/calendar.interfaces';

const STATE_NAMESPACE = 'calendar:oauth_state';
const DEFAULT_TTL_SECONDS = 10 * 60; // 10 minutes

type StoredCalendarOAuthState = CalendarOAuthState;

const memoryStore = new Map<string, { state: StoredCalendarOAuthState; expiresAt: number }>();

async function getStateRedisClient(): Promise<SharedRedisClient | null> {
  try {
    return await getSharedRedisClient();
  } catch (error) {
    logger.error(
      '[CalendarOAuthStateStore] Redis unavailable',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

function buildKey(nonce: string): string {
  return `${STATE_NAMESPACE}:${nonce}`;
}

export async function storeCalendarOAuthState(
  nonce: string,
  state: StoredCalendarOAuthState,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): Promise<void> {
  const key = buildKey(nonce);

  try {
    const client = await getStateRedisClient();
    if (client) {
      await client.set(key, JSON.stringify(state), {
        EX: ttlSeconds
      });
      return;
    }
  } catch (error) {
    logger.warn(
      '[CalendarOAuthStateStore] Falling back to in-memory store for OAuth state',
      error instanceof Error ? error.message : error
    );
  }

  memoryStore.set(key, {
    state,
    expiresAt: Date.now() + ttlSeconds * 1000
  });
}

export async function consumeCalendarOAuthState(
  nonce: string
): Promise<StoredCalendarOAuthState | null> {
  const key = buildKey(nonce);

  try {
    const client = await getStateRedisClient();
    if (client) {
      const raw = await client.get(key);
      if (raw) {
        await client.del(key).catch(() => {});
        try {
          return JSON.parse(raw) as StoredCalendarOAuthState;
        } catch (error) {
          logger.error('[CalendarOAuthStateStore] Failed to parse stored OAuth state', error);
          return null;
        }
      }
    }
  } catch (error) {
    logger.warn(
      '[CalendarOAuthStateStore] Redis unavailable when consuming OAuth state; checking memory fallback',
      error instanceof Error ? error.message : error
    );
  }

  const fallback = memoryStore.get(key);
  if (!fallback) {
    return null;
  }

  memoryStore.delete(key);

  if (fallback.expiresAt < Date.now()) {
    return null;
  }

  return fallback.state;
}
