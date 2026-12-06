import { afterAll, describe, expect, it, vi } from 'vitest';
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

vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://127.0.0.1:6379' }) }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => redisPassword }),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const NS = `test-ns-${Date.now()}`;

async function redisReachable(): Promise<boolean> {
  const c = createClient({ url: 'redis://127.0.0.1:6379', password: redisPassword || undefined, socket: { reconnectStrategy: false } });
  c.on('error', () => undefined);
  try {
    await c.connect();
    await c.quit();
    return true;
  } catch {
    return false;
  }
}

const reachable = await redisReachable();

// Needs the real redis client: run with REAL_REDIS=1 (the default vitest alias stubs `redis`).
describe.skipIf(process.env.REAL_REDIS !== '1' || !reachable)('OAuth nonce store atomic consume against real Redis (T015)', () => {
  afterAll(() => vi.resetModules());

  it('exactly one of many concurrent consumers (independent connections) wins', async () => {
    // Each fresh module instance holds its own Redis connection.
    const stores: Array<typeof import('@alga-psa/integrations/utils/oauth/oauthNonceStore')> = [];
    for (let i = 0; i < 4; i++) {
      vi.resetModules();
      stores.push(await import('@alga-psa/integrations/utils/oauth/oauthNonceStore'));
    }
    const nonce = `nonce-${Math.random()}`;
    await stores[0].storeOAuthNonce(NS, nonce);
    const results = await Promise.all(stores.flatMap((s) => [s.consumeOAuthNonce(NS, nonce), s.consumeOAuthNonce(NS, nonce)]));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await stores[1].consumeOAuthNonce(NS, nonce)).toBe(false);
  });

  it('an unknown nonce is never consumable', async () => {
    const store = await import('@alga-psa/integrations/utils/oauth/oauthNonceStore');
    expect(await store.consumeOAuthNonce(NS, 'never-stored')).toBe(false);
  });
});

describe('OAuth nonce store in-memory fallback (no Redis)', () => {
  it('a nonce is consumable exactly once even under concurrent callers', async () => {
    vi.resetModules();
    vi.doMock('redis', () => ({ createClient: () => { throw new Error('redis unavailable'); } }));
    const store = await import('@alga-psa/integrations/utils/oauth/oauthNonceStore');
    await store.storeOAuthNonce('mem-ns', 'n1');
    const results = await Promise.all(Array.from({ length: 10 }, () => store.consumeOAuthNonce('mem-ns', 'n1')));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
