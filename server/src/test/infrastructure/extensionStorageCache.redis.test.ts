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
/** The longest the service may keep any entry. */
const CACHE_TTL_CAP = 60;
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
  it('sets the requested TTL, never longer than the cap', async () => {
    const extensionId = randomUUID();
    await service(extensionId).set('short', { v: 1 }, { expiresIn: 30 });
    await service(extensionId).set('long', { v: 2 }, { expiresIn: 3600 });
    await service(extensionId).set('forever', { v: 3 });
    await service(extensionId).setBatch({ batched: { v: 4 } });

    for (const [key, v, max] of [['short', 1, 30], ['long', 2, CACHE_TTL_CAP], ['forever', 3, CACHE_TTL_CAP], ['batched', 4, CACHE_TTL_CAP]] as const) {
      await eventuallyCached(extensionId, key).toEqual({ v });
      const ttl = await admin.ttl(cacheKey(extensionId, key));
      expect(ttl, key).toBeGreaterThan(0);
      expect(ttl, key).toBeLessThanOrEqual(max);
    }
  });

  it('expires a stale value left by a fill that lost the race with an invalidation', async () => {
    const extensionId = randomUUID();
    await storageDb.knex('extension_storage').insert({
      extension_id: extensionId,
      tenant_id: tenantId,
      key: 'settings',
      value: JSON.stringify({ v: 'old' }),
    });

    // Gate the reader's cache fill, which starts only after it has read the row.
    const reader = service(extensionId);
    const cache = (reader as any).redisCache;
    const fill = cache.set.bind(cache);
    let releaseFill!: () => void;
    const released = new Promise<void>((resolve) => { releaseFill = resolve; });
    let filled: Promise<void> | undefined;
    vi.spyOn(cache, 'set').mockImplementationOnce((...args: unknown[]) => {
      filled = released.then(() => fill(...args));
      return filled;
    });
    await expect(reader.get('settings')).resolves.toEqual({ v: 'old' });
    expect(filled).toBeDefined();

    let invalidated: Promise<void> | undefined;
    await withTransaction(storageDb.knex, async (trx) => {
      const writer = service(extensionId, trx);
      const writerCache = (writer as any).redisCache;
      const invalidate = writerCache.delete.bind(writerCache);
      vi.spyOn(writerCache, 'delete').mockImplementationOnce((...args: unknown[]) => {
        invalidated = invalidate(...args);
        return invalidated;
      });
      await writer.set('settings', { v: 'new' });
    });
    expect(invalidated).toBeDefined();
    await invalidated;

    releaseFill();
    await filled;

    expect(await cached(extensionId, 'settings')).toEqual({ v: 'old' });
    const ttl = await admin.ttl(cacheKey(extensionId, 'settings'));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(CACHE_TTL_CAP);

    // Stand in for the rest of the TTL.
    await admin.pExpire(cacheKey(extensionId, 'settings'), 20);
    await expect.poll(() => cached(extensionId, 'settings')).toBeNull();
    await expect(service(extensionId).get('settings')).resolves.toEqual({ v: 'new' });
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
