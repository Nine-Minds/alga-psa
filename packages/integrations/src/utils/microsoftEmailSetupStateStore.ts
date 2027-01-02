import { getSharedRedisClient, type SharedRedisClient } from '@alga-psa/core/redis';
import logger from '@alga-psa/core/logger';

const STATE_NAMESPACE = 'microsoft:email_setup';
const DEFAULT_TTL_SECONDS = 10 * 60;

export interface StoredMicrosoftEmailSetupState {
  verifier: string;
  algaTenant: string;
  userId: string;
  oauthNonce: string;
}

const memoryStore = new Map<string, { state: StoredMicrosoftEmailSetupState; expiresAt: number }>();

async function getStateRedisClient(): Promise<SharedRedisClient | null> {
  try {
    return await getSharedRedisClient();
  } catch (error) {
    logger.error(
      '[MicrosoftEmailSetupStateStore] Redis unavailable',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

function buildKey(nonce: string): string {
  return `${STATE_NAMESPACE}:${nonce}`;
}

export async function storeMicrosoftEmailSetupState(
  nonce: string,
  state: StoredMicrosoftEmailSetupState,
  ttlSeconds = DEFAULT_TTL_SECONDS
): Promise<void> {
  const key = buildKey(nonce);
  try {
    const client = await getStateRedisClient();
    if (client) {
      await client.set(key, JSON.stringify(state), { EX: ttlSeconds });
      return;
    }
  } catch (error) {
    logger.warn(
      '[MicrosoftEmailSetupStateStore] Falling back to in-memory state storage',
      error instanceof Error ? error.message : error
    );
  }

  memoryStore.set(key, {
    state,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

export async function consumeMicrosoftEmailSetupState(
  nonce: string
): Promise<StoredMicrosoftEmailSetupState | null> {
  const key = buildKey(nonce);
  try {
    const client = await getStateRedisClient();
    if (client) {
      const raw = await client.getDel(key);
      if (raw) {
        try {
          return JSON.parse(raw) as StoredMicrosoftEmailSetupState;
        } catch (error) {
          logger.error('[MicrosoftEmailSetupStateStore] Failed to parse stored state', error);
          return null;
        }
      }
    }
  } catch (error) {
    logger.warn(
      '[MicrosoftEmailSetupStateStore] Redis unavailable while consuming state',
      error instanceof Error ? error.message : error
    );
  }

  const stored = memoryStore.get(key);
  memoryStore.delete(key);
  if (!stored || stored.expiresAt <= Date.now()) return null;
  return stored.state;
}
