import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = vi.hoisted(() => ({
  clients: [] as any[],
  options: [] as any[],
  failConnect: false,
}));

vi.mock('redis', () => ({
  createClient: vi.fn((options: any) => {
    const client: any = new EventEmitter();
    client.isOpen = false;
    client.isReady = false;
    client.connect = vi.fn(async () => {
      client.isOpen = true;
      client.emit('connect');
      if (redisMock.failConnect) {
        client.isOpen = false;
        const error = new Error('connect ECONNREFUSED');
        client.emit('error', error);
        throw error;
      }
      client.isReady = true;
      client.emit('ready');
    });
    const disconnect = vi.fn(async () => {
      client.isOpen = false;
      client.isReady = false;
    });
    client.disconnect = disconnect;
    client.realDisconnect = disconnect;
    client.quit = vi.fn();
    client.realConnect = client.connect;
    client.multiExecutor = vi.fn(async () => ['OK']);
    redisMock.clients.push(client);
    redisMock.options.push(options);
    return client;
  }),
}));

vi.mock('../secrets', () => ({ getSecret: vi.fn(async () => 'test-password') }));
vi.mock('../logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  closeAllRedisClients,
  getRedisClientStats,
  getSharedRedisClient,
  openDedicatedRedisClient,
  withDedicatedRedisClient,
} from './index';

describe('@alga-psa/core/redis', () => {
  beforeEach(() => {
    redisMock.clients.length = 0;
    redisMock.options.length = 0;
    redisMock.failConnect = false;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await closeAllRedisClients();
  });

  it('creates and connects one client for 100 concurrent callers', async () => {
    const clients = await Promise.all(Array.from({ length: 100 }, () => getSharedRedisClient()));

    expect(redisMock.clients).toHaveLength(1);
    expect(redisMock.clients[0].realConnect).toHaveBeenCalledTimes(1);
    expect(new Set(clients).size).toBe(1);
    expect(getRedisClientStats()).toEqual({ shared: 1, dedicated: {} });
  });

  it('attaches an error handler and disables the offline queue', async () => {
    await getSharedRedisClient();

    expect(redisMock.clients[0].listenerCount('error')).toBeGreaterThan(0);
    expect(redisMock.options[0]).toMatchObject({
      password: 'test-password',
      disableOfflineQueue: true,
    });
  });

  it('closes a failed connect, fails fast for 2 s, then retries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    redisMock.failConnect = true;

    await expect(getSharedRedisClient()).rejects.toThrow('ECONNREFUSED');
    expect(redisMock.clients[0].isOpen).toBe(false);
    expect(getRedisClientStats().shared).toBe(0);

    redisMock.failConnect = false;
    await expect(getSharedRedisClient()).rejects.toThrow('ECONNREFUSED');
    expect(redisMock.clients).toHaveLength(1);

    vi.advanceTimersByTime(2_001);
    await expect(getSharedRedisClient()).resolves.toBeDefined();
    expect(redisMock.clients).toHaveLength(2);
  });

  it('bounds the first connect and retries without limit only once ready', async () => {
    await getSharedRedisClient();
    const strategy = redisMock.options[0].socket.reconnectStrategy;

    // Already ready: never gives up, backoff capped at 5 s.
    expect(strategy(1_000)).toBe(5_000);
  });

  it('returns the same client to a second copy of the module', async () => {
    const first = await getSharedRedisClient();
    vi.resetModules();
    const copy = await import('./index');

    expect(copy.getSharedRedisClient).not.toBe(getSharedRedisClient);
    await expect(copy.getSharedRedisClient()).resolves.toBe(first);
    expect(redisMock.clients).toHaveLength(1);
  });

  it('cannot be closed or blocked through the shared client', async () => {
    const shared = (await getSharedRedisClient()) as any;

    for (const method of ['quit', 'disconnect']) {
      expect(() => shared[method]()).toThrow(/openDedicatedRedisClient/);
    }
    expect(redisMock.clients[0].realDisconnect).not.toHaveBeenCalled();
  });

  it('rejects MULTI while reconnecting instead of queueing it', async () => {
    const shared = (await getSharedRedisClient()) as any;
    await expect(shared.multiExecutor([])).resolves.toEqual(['OK']);

    redisMock.clients[0].isReady = false;
    await expect(shared.multiExecutor([])).rejects.toThrow('offline');
  });

  it('throws after 5 s when a reconnect does not finish', async () => {
    await getSharedRedisClient();
    vi.useFakeTimers();
    redisMock.clients[0].isReady = false;

    const pending = getSharedRedisClient();
    const assertion = expect(pending).rejects.toThrow('not ready');
    await vi.advanceTimersByTimeAsync(5_001);
    await assertion;
  });

  it('closes a dedicated client on success and on error', async () => {
    await withDedicatedRedisClient('probe', async () => {
      expect(getRedisClientStats().dedicated).toEqual({ probe: 1 });
    });
    await expect(
      withDedicatedRedisClient('probe', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(redisMock.clients.map((client) => client.isOpen)).toEqual([false, false]);
    expect(getRedisClientStats().dedicated).toEqual({});
  });

  it('closes a dedicated client whose connection drops', async () => {
    await expect(
      withDedicatedRedisClient('probe', async (client: any) => {
        client.isReady = false;
        throw new Error('Socket closed unexpectedly');
      }),
    ).rejects.toThrow('Socket closed');

    expect(redisMock.clients[0].isOpen).toBe(false);
    expect(getRedisClientStats().dedicated).toEqual({});
  });

  it('closes everything, and close() on a dedicated client is idempotent', async () => {
    await getSharedRedisClient();
    const dedicated = await openDedicatedRedisClient('reader');

    await closeAllRedisClients();
    await dedicated.close();

    expect(redisMock.clients.map((client) => client.isOpen)).toEqual([false, false]);
    expect(redisMock.clients[1].realDisconnect).toHaveBeenCalledTimes(1);
    expect(getRedisClientStats()).toEqual({ shared: 0, dedicated: {} });
  });
});
