import { afterEach, describe, expect, it, vi } from 'vitest';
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
  openDedicatedRedisClient('test:oauth-nonce', {
    url: 'redis://127.0.0.1:6379',
    ...(redisPassword ? { password: redisPassword } : {}),
  });

const NS = `test-ns-${Date.now()}`;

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
describe.skipIf(!runsAgainstRedis)('OAuth nonce store atomic consume against real Redis (T015)', () => {
  const connections: Array<Awaited<ReturnType<typeof openConnection>>> = [];

  // The process-wide shared client survives vi.resetModules(), so each store
  // instance is handed its own real connection in place of it.
  async function storeOnOwnConnection() {
    const connection = await openConnection();
    connections.push(connection);
    vi.resetModules();
    vi.doMock('@alga-psa/core/redis', () => ({ getSharedRedisClient: async () => connection.client }));
    return import('@alga-psa/integrations/utils/oauth/oauthNonceStore');
  }

  afterEach(async () => {
    vi.doUnmock('@alga-psa/core/redis');
    vi.resetModules();
    await Promise.all(connections.splice(0).map((connection) => connection.close()));
  });

  it('exactly one of many concurrent consumers (independent connections) wins', async () => {
    const stores: Array<typeof import('@alga-psa/integrations/utils/oauth/oauthNonceStore')> = [];
    for (let i = 0; i < 4; i++) stores.push(await storeOnOwnConnection());
    const clientIds = await Promise.all(connections.map(({ client }) => client.clientId()));
    expect(new Set(clientIds).size).toBe(4);

    const nonce = `nonce-${Math.random()}`;
    await stores[0].storeOAuthNonce(NS, nonce);
    // In Redis, not in the first store's memory fallback.
    expect(await connections[3].client.get(`oauth_state:${NS}:${nonce}`)).toBe('1');
    const results = await Promise.all(stores.flatMap((s) => [s.consumeOAuthNonce(NS, nonce), s.consumeOAuthNonce(NS, nonce)]));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await stores[1].consumeOAuthNonce(NS, nonce)).toBe(false);
  });

  it('an unknown nonce is never consumable', async () => {
    const store = await storeOnOwnConnection();
    expect(await store.consumeOAuthNonce(NS, 'never-stored')).toBe(false);
  });

  it('a nonce stored in memory during an outage is consumable once after Redis returns', async () => {
    const connection = await openConnection();
    connections.push(connection);
    let down = true;
    vi.resetModules();
    vi.doMock('@alga-psa/core/redis', () => ({
      getSharedRedisClient: async () => {
        if (down) throw new Error('redis unavailable');
        return connection.client;
      },
    }));
    const store = await import('@alga-psa/integrations/utils/oauth/oauthNonceStore');
    await store.storeOAuthNonce(NS, 'outage');
    down = false;
    expect(await store.consumeOAuthNonce(NS, 'outage')).toBe(true);
    expect(await store.consumeOAuthNonce(NS, 'outage')).toBe(false);
  });
});

describe('OAuth nonce store in-memory fallback (no Redis)', () => {
  it('a nonce is consumable exactly once even under concurrent callers', async () => {
    vi.resetModules();
    vi.doMock('@alga-psa/core/redis', () => ({ getSharedRedisClient: async () => { throw new Error('redis unavailable'); } }));
    const store = await import('@alga-psa/integrations/utils/oauth/oauthNonceStore');
    await store.storeOAuthNonce('mem-ns', 'n1');
    const results = await Promise.all(Array.from({ length: 10 }, () => store.consumeOAuthNonce('mem-ns', 'n1')));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
