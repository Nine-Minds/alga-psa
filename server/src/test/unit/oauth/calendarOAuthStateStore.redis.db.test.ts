import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createClient } from 'redis';

const passwordFile = process.env.EMAIL_RATE_LIMIT_TEST_REDIS_PASSWORD_FILE || `${homedir()}/alga-psa/secrets/redis_password`;
const redisPassword = (() => {
  if (process.env.REDIS_PASSWORD) return process.env.REDIS_PASSWORD;
  try {
    return readFileSync(passwordFile, 'utf8').trim();
  } catch {
    return '';
  }
})();

vi.mock('@alga-psa/event-bus', () => ({
  getRedisConfig: () => ({
    url: 'redis://127.0.0.1:6379',
    eventBus: { reconnectStrategy: { retries: 1, initialDelay: 50, maxDelay: 100 } },
  }),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => redisPassword }),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

async function redisReachable(): Promise<boolean> {
  const client = createClient({ url: 'redis://127.0.0.1:6379', password: redisPassword || undefined, socket: { reconnectStrategy: false } });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.quit();
    return true;
  } catch {
    return false;
  }
}

const runsAgainstRedis = process.env.REAL_REDIS === '1' && (await redisReachable());

// Needs the real redis client: run with vitest.redis.config.ts (the default config stubs `redis`).
describe.skipIf(!runsAgainstRedis)('calendar OAuth state store against real Redis', () => {
  it('returns the record to exactly one of many concurrent consumers on independent connections', async () => {
    // Each fresh module instance holds its own Redis connection and memory fallback.
    const stores: Array<typeof import('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore')> = [];
    for (let i = 0; i < 4; i++) {
      vi.resetModules();
      stores.push(await import('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore'));
    }
    // Connect every instance first so the consumes really race.
    await Promise.all(stores.map((s, i) => s.consumeCalendarOAuthState(`warmup-${i}`)));

    const nonce = `test-${Date.now()}-${Math.random()}`;
    const record = { tenant: 't1', provider: 'google' as const, nonce, timestamp: Date.now(), userId: 'u1', calendarProviderId: 'cal1' };
    await stores[0].storeCalendarOAuthState(nonce, record as any, 60);

    const results = await Promise.all(
      stores.flatMap((s) => [s.consumeCalendarOAuthState(nonce), s.consumeCalendarOAuthState(nonce)])
    );
    expect(results.filter(Boolean)).toEqual([record]);
  });
});
