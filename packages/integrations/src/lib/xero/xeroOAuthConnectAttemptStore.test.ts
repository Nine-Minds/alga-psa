import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSharedRedisClient: vi.fn(),
}));

vi.mock('@alga-psa/core/redis', () => ({
  getSharedRedisClient: mocks.getSharedRedisClient,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import {
  consumeXeroConnectAttempt,
  storeXeroConnectAttempt,
  _resetXeroConnectAttemptStoreForTests,
  _peekXeroConnectAttemptForTests,
  XERO_CONNECT_ATTEMPT_PROVIDER
} from './xeroOAuthConnectAttemptStore';

function makeAttempt(overrides: Record<string, unknown> = {}): any {
  return {
    verifier: 'enc:c2VjcmV0LXZlcmlmaWVy',
    tenantId: 'tenant-1',
    userId: 'user-1',
    provider: XERO_CONNECT_ATTEMPT_PROVIDER,
    redirectUri: 'https://example.com/api/integrations/xero/callback',
    csrf: 'a'.repeat(64),
    createdAt: Date.now(),
    expiresAt: Date.now() + 600 * 1000,
    ...overrides,
  };
}

describe('Xero connect attempt store', () => {
  beforeEach(() => {
    _resetXeroConnectAttemptStoreForTests();
    mocks.getSharedRedisClient.mockReset().mockRejectedValue(new Error('redis unavailable'));
  });

  describe('memory fallback', () => {
    it('returns the stored attempt exactly once and rejects a replay', async () => {
      await storeXeroConnectAttempt('nonce-1', makeAttempt());

      const first = await consumeXeroConnectAttempt('nonce-1');
      expect(first).toMatchObject({ tenantId: 'tenant-1', userId: 'user-1' });

      expect(await consumeXeroConnectAttempt('nonce-1')).toBeNull();
    });

    it('rejects an unknown nonce', async () => {
      expect(await consumeXeroConnectAttempt('never-stored')).toBeNull();
    });

    it('rejects an expired attempt at consume time', async () => {
      await storeXeroConnectAttempt('nonce-1', makeAttempt(), 600);
      const future = Date.now() + 601 * 1000;

      expect(await consumeXeroConnectAttempt('nonce-1', { now: future })).toBeNull();
    });

    it('peeks a stored attempt without consuming it', async () => {
      await storeXeroConnectAttempt('nonce-1', makeAttempt());

      expect(_peekXeroConnectAttemptForTests('nonce-1')).toMatchObject({ tenantId: 'tenant-1' });
      expect(await consumeXeroConnectAttempt('nonce-1')).not.toBeNull();
      expect(_peekXeroConnectAttemptForTests('nonce-1')).toBeNull();
    });

    it('keys attempts by nonce so parallel attempts do not collide', async () => {
      await storeXeroConnectAttempt('nonce-a', makeAttempt({ userId: 'user-a' }));
      await storeXeroConnectAttempt('nonce-b', makeAttempt({ userId: 'user-b' }));

      expect(await consumeXeroConnectAttempt('nonce-a')).toMatchObject({ userId: 'user-a' });
      expect(await consumeXeroConnectAttempt('nonce-b')).toMatchObject({ userId: 'user-b' });
    });
  });

  // Connecting, deadlines and reconnects belong to @alga-psa/core/redis and are tested there.
  describe('Redis path', () => {
    function fakeRedis() {
      const data = new Map<string, string>();
      return {
        set: vi.fn(async (key: string, value: string) => {
          data.set(key, value);
          return 'OK';
        }),
        getDel: vi.fn(async (key: string) => {
          const value = data.get(key);
          data.delete(key);
          return value ?? null;
        }),
      };
    }

    it('consumes atomically via GETDEL and rejects a replay', async () => {
      const client = fakeRedis();
      mocks.getSharedRedisClient.mockResolvedValue(client);

      await storeXeroConnectAttempt('nonce-redis', makeAttempt());
      expect(_peekXeroConnectAttemptForTests('nonce-redis')).toBeNull();

      expect(await consumeXeroConnectAttempt('nonce-redis')).toMatchObject({ tenantId: 'tenant-1' });
      expect(await consumeXeroConnectAttempt('nonce-redis')).toBeNull();
    });

    it('falls back to memory while Redis is unavailable and recovers on later calls', async () => {
      const client = fakeRedis();
      mocks.getSharedRedisClient
        .mockRejectedValueOnce(new Error('Redis connect timed out'))
        .mockResolvedValue(client);

      await storeXeroConnectAttempt('nonce-stalled', makeAttempt());
      expect(_peekXeroConnectAttemptForTests('nonce-stalled')).toMatchObject({ tenantId: 'tenant-1' });

      // Redis is back: GETDEL misses, and the attempt preserved in memory is consumed once.
      expect(await consumeXeroConnectAttempt('nonce-stalled')).toMatchObject({ tenantId: 'tenant-1' });
      expect(client.getDel).toHaveBeenCalledTimes(1);
      expect(await consumeXeroConnectAttempt('nonce-stalled')).toBeNull();

      await storeXeroConnectAttempt('nonce-recovered', makeAttempt({ userId: 'user-2' }));
      expect(client.set).toHaveBeenCalledTimes(1);
    });

    it('asks for the shared client on every operation instead of caching it', async () => {
      const first = fakeRedis();
      const second = fakeRedis();
      mocks.getSharedRedisClient.mockResolvedValueOnce(first).mockResolvedValue(second);

      await storeXeroConnectAttempt('nonce-1', makeAttempt());
      await storeXeroConnectAttempt('nonce-2', makeAttempt({ userId: 'user-2' }));

      expect(first.set).toHaveBeenCalledTimes(1);
      expect(second.set).toHaveBeenCalledTimes(1);
      expect(await consumeXeroConnectAttempt('nonce-2')).toMatchObject({ userId: 'user-2' });
    });
  });
});
