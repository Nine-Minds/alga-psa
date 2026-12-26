/**
 * Extension storage cache against a real Redis and Postgres.
 *
 *   npx vitest run -c vitest.redis.config.ts src/test/infrastructure/extensionStorageCache.redis.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction } from '@alga-psa/db';
import { closeAllRedisClients } from '@alga-psa/core/redis';
import { ExtensionStorageService } from '@ee/lib/extensions/storage/storageService';
import { REDIS_TARGET, createStorageDatabase, redisPassword, sleep } from './redis/redisTestHarness';

const tenantId = randomUUID();
let admin: any;
let storageDb: Awaited<ReturnType<typeof createStorageDatabase>>;

beforeAll(async () => {
  if (process.env.REAL_REDIS !== '1') return;
  // The quota usage query is broken (knex quotes the SUM expression as a column), so it
  // returns 0 outside a transaction and aborts the transaction inside one. Keep today's 0.
  vi.spyOn(ExtensionStorageService.prototype as any, 'getCurrentUsage').mockResolvedValue(0);
  const actual = await vi.importActual<typeof import('redis')>('redis');
  const password = redisPassword();
  if (password) vi.stubEnv('REDIS_PASSWORD', password);
  vi.stubEnv('REDIS_HOST', REDIS_TARGET.host);
  vi.stubEnv('REDIS_PORT', String(REDIS_TARGET.port));
  admin = actual.createClient({ socket: REDIS_TARGET, password });
  await admin.connect();
  storageDb = await createStorageDatabase();
});

afterAll(async () => {
  if (process.env.REAL_REDIS !== '1') return;
  await closeAllRedisClients();
  for (const key of await keys()) await admin.del(key);
  await admin.quit();
  await storageDb?.drop();
});

async function keys(match = `*${tenantId}*`): Promise<string[]> {
  const found: string[] = [];
  for await (const key of admin.scanIterator({ MATCH: match, COUNT: 500 })) found.push(key);
  return found.sort();
}

function service(extensionId: string, knex: any = storageDb.knex) {
  return new ExtensionStorageService(extensionId, tenantId, knex);
}

const cacheKey = (extensionId: string, key: string) => `v2:tenant:${tenantId}:ext:${extensionId}:${key}`;
const cached = async (extensionId: string, key: string) => {
  const raw = await admin.get(cacheKey(extensionId, key));
  return raw === null ? null : JSON.parse(raw);
};
/** Cache writes outside a transaction are fire-and-forget. */
const eventuallyCached = (extensionId: string, key: string) =>
  expect.poll(() => cached(extensionId, key), { timeout: 3_000 });

describe.skipIf(process.env.REAL_REDIS !== '1')('extension storage cache', () => {
  it('sets the requested TTL, and no TTL without one', async () => {
    const extensionId = randomUUID();
    await service(extensionId).set('short', { v: 1 }, { expiresIn: 60 });
    await service(extensionId).set('forever', { v: 2 });

    await eventuallyCached(extensionId, 'short').toEqual({ v: 1 });
    await eventuallyCached(extensionId, 'forever').toEqual({ v: 2 });
    const ttl = await admin.ttl(cacheKey(extensionId, 'short'));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    expect(await admin.ttl(cacheKey(extensionId, 'forever'))).toBe(-1);
  });

  it('does not cache an entry with under a second left', async () => {
    const extensionId = randomUUID();
    await storageDb.knex('extension_storage').insert({
      extension_id: extensionId,
      tenant_id: tenantId,
      key: 'dying',
      value: JSON.stringify({ v: 1 }),
      expires_at: new Date(Date.now() + 900),
    });

    await expect(service(extensionId).get('dying')).resolves.toEqual({ v: 1 });
    await sleep(200);
    expect(await cached(extensionId, 'dying')).toBeNull();
  });

  it('ignores entries written under the old, never-expiring prefix', async () => {
    const extensionId = randomUUID();
    await admin.set(`tenant:${tenantId}:ext:${extensionId}:stale`, JSON.stringify({ stale: true }));

    await expect(service(extensionId).get('stale')).resolves.toBeNull();
  });

  it('clear() removes every key, including namespaced ones', async () => {
    const extensionId = randomUUID();
    const root = service(extensionId);
    const nested = root.getNamespace('prefs');
    await root.set('a', 1);
    await root.set('b', 2);
    await nested.set('c', 3);
    await eventuallyCached(extensionId, 'prefs:c').toBe(3);
    await eventuallyCached(extensionId, 'b').toBe(2);

    await nested.clear();
    await expect.poll(() => keys(`*${extensionId}*`)).toEqual([cacheKey(extensionId, 'a'), cacheKey(extensionId, 'b')]);

    await root.clear();
    await expect.poll(() => keys(`*${extensionId}*`)).toEqual([]);
  });

  it('getNamespace() keeps the database connection', async () => {
    const extensionId = randomUUID();
    const nested = service(extensionId).getNamespace('ns');
    await nested.set('k', 'v');

    await admin.del(cacheKey(extensionId, 'ns:k'));
    await expect(nested.get('k')).resolves.toBe('v');
  });

  it('getStats() reports the database size', async () => {
    const stats = await (service(randomUUID()) as any).redisCache.getStats();
    expect(stats.circuitStatus).toBe('CLOSED');
    expect(stats.memoryUsage).not.toBe('unavailable');
  });

  it('does not cache a rolled-back write, and keeps the committed value', async () => {
    const extensionId = randomUUID();
    await service(extensionId).set('settings', { v: 'committed' });
    await eventuallyCached(extensionId, 'settings').toEqual({ v: 'committed' });

    await expect(
      withTransaction(storageDb.knex, async (trx) => {
        const storage = service(extensionId, trx);
        await storage.set('settings', { v: 'uncommitted' });
        // Reads its own write, and must not publish it to the cache.
        await expect(storage.get('settings')).resolves.toEqual({ v: 'uncommitted' });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');

    await sleep(200);
    expect(await cached(extensionId, 'settings')).toEqual({ v: 'committed' });
    await expect(service(extensionId).get('settings')).resolves.toEqual({ v: 'committed' });
  });

  it.each([
    ['set', async (storage: ExtensionStorageService) => storage.set('settings', { v: 'new' }), { v: 'new' }],
    ['setBatch', async (storage: ExtensionStorageService) => storage.setBatch({ settings: { v: 'new' } }), { v: 'new' }],
    ['delete', async (storage: ExtensionStorageService) => { await storage.delete('settings'); }, null],
    ['clear', async (storage: ExtensionStorageService) => storage.clear(), null],
  ])('%s inside a transaction invalidates the cache after commit, not before', async (_name, write, expected) => {
    const extensionId = randomUUID();
    await service(extensionId).set('settings', { v: 'old' });
    await eventuallyCached(extensionId, 'settings').toEqual({ v: 'old' });

    await withTransaction(storageDb.knex, async (trx) => {
      await write(service(extensionId, trx));
      expect(await cached(extensionId, 'settings')).toEqual({ v: 'old' });
    });

    await eventuallyCached(extensionId, 'settings').toBeNull();
    await expect(service(extensionId).get('settings')).resolves.toEqual(expected);
  });

  it('does not fill the cache from inside a transaction', async () => {
    const extensionId = randomUUID();
    await withTransaction(storageDb.knex, async (trx) => {
      await service(extensionId, trx).set('k', 1);
      await service(extensionId, trx).get('k');
    });
    await sleep(200);
    expect(await cached(extensionId, 'k')).toBeNull();
  });
});
