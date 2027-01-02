import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const passwordFile = process.env.EMAIL_RATE_LIMIT_TEST_REDIS_PASSWORD_FILE || `${homedir()}/alga-psa/secrets/redis_password`;
const redisPassword = (() => {
  if (process.env.REDIS_PASSWORD) return process.env.REDIS_PASSWORD;
  try {
    return readFileSync(passwordFile, 'utf8').trim();
  } catch {
    return '';
  }
})();

vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const { openDedicatedRedisClient } = await vi.importActual<typeof import('@alga-psa/core/redis')>('@alga-psa/core/redis');

const openConnection = () =>
  openDedicatedRedisClient('test:calendar-oauth-state', {
    url: 'redis://127.0.0.1:6379',
    ...(redisPassword ? { password: redisPassword } : {}),
  });

async function redisReachable(): Promise<boolean> {
  try {
    await (await openConnection()).close();
    return true;
  } catch {
    return false;
  }
}

const runsAgainstRedis = process.env.REAL_REDIS === '1' && (await redisReachable());

// Needs the real redis client: run with vitest.redis.config.ts (the default config stubs `redis`).
describe.skipIf(!runsAgainstRedis)('calendar OAuth state store against real Redis', () => {
  it('returns the record to exactly one of many concurrent consumers on independent connections', async () => {
    const connections: Array<Awaited<ReturnType<typeof openConnection>>> = [];
    try {
      // The process-wide shared client survives vi.resetModules(), so each store
      // instance is handed its own real connection in place of it.
      const stores: Array<typeof import('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore')> = [];
      for (let i = 0; i < 4; i++) {
        const connection = await openConnection();
        connections.push(connection);
        vi.resetModules();
        vi.doMock('@alga-psa/core/redis', () => ({ getSharedRedisClient: async () => connection.client }));
        stores.push(await import('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore'));
      }
      const clientIds = await Promise.all(connections.map(({ client }) => client.clientId()));
      expect(new Set(clientIds).size).toBe(4);

      const nonce = `test-${Date.now()}-${Math.random()}`;
      const record = { tenant: 't1', provider: 'google' as const, nonce, timestamp: Date.now(), userId: 'u1', calendarProviderId: 'cal1' };
      await stores[0].storeCalendarOAuthState(nonce, record as any, 60);
      // In Redis, not in the first store's memory fallback.
      expect(await connections[3].client.get(`calendar:oauth_state:${nonce}`)).toBe(JSON.stringify(record));

      const results = await Promise.all(
        stores.flatMap((s) => [s.consumeCalendarOAuthState(nonce), s.consumeCalendarOAuthState(nonce)])
      );
      expect(results.filter(Boolean)).toEqual([record]);
    } finally {
      vi.doUnmock('@alga-psa/core/redis');
      await Promise.all(connections.map((connection) => connection.close()));
    }
  });
});
