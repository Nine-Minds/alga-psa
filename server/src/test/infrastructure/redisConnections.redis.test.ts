/**
 * Connection counts against a real Redis. Repeated use must not add connections.
 *
 *   npx vitest run -c vitest.redis.config.ts src/test/infrastructure/redisConnections.redis.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REDIS_TARGET,
  createProxy,
  createStorageDatabase,
  redisPassword,
  sleep,
} from './redis/redisTestHarness';

const harness = vi.hoisted(() => {
  const tag = `redisconn-${process.pid}-${Date.now()}`;
  return {
    tag,
    created: 0,
    afterConnect: null as null | (() => void),
  };
});

vi.mock('redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('redis')>();
  return {
    ...actual,
    createClient: (options: any) => {
      const client = actual.createClient({ ...options, clientInfoTag: harness.tag });
      harness.created += 1;
      const connect = client.connect.bind(client);
      client.connect = () => {
        const attempt = connect();
        harness.afterConnect?.();
        return attempt;
      };
      return client;
    },
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(async () => undefined) }));
vi.mock('../../../../packages/notifications/src/realtime/teamsNotificationDelivery', () => ({
  deliverTeamsNotification: vi.fn(async () => undefined),
}));

const prefix = `${harness.tag}:`;
const proxy = createProxy();
let admin: any;
let storageDb: Awaited<ReturnType<typeof createStorageDatabase>>;
let commandHook: ((name: string) => Promise<unknown> | undefined) | null = null;

async function taggedClientIds(): Promise<string[]> {
  const list = String(await admin.sendCommand(['CLIENT', 'LIST']));
  return list
    .split('\n')
    .filter((line) => line.includes(`(${harness.tag})`))
    .map((line) => /^id=(\d+)/.exec(line)![1]);
}

const connectionCount = async () => (await taggedClientIds()).length;

/** Reaches `expected` and stays there, so a late reconnect cannot slip through. */
async function expectConnections(expected: number, label: string, timeout = 10_000) {
  await expect.poll(connectionCount, { timeout, interval: 100, message: label }).toBe(expected);
  await sleep(1_000);
  expect(await connectionCount(), label).toBe(expected);
}

async function closeAll() {
  const { closeAllRedisClients } = await import('@alga-psa/core/redis');
  await closeAllRedisClients();
}

const REAL_REDIS = process.env.REAL_REDIS === '1';

beforeAll(async () => {
  if (!REAL_REDIS) return;
  const actual = await vi.importActual<typeof import('redis')>('redis');
  const password = redisPassword();
  admin = actual.createClient({ socket: REDIS_TARGET, password });
  await admin.connect();

  const port = await proxy.listen();
  vi.stubEnv('REDIS_HOST', '127.0.0.1');
  vi.stubEnv('REDIS_PORT', String(port));
  vi.stubEnv('REDIS_PREFIX', prefix);
  if (password) vi.stubEnv('REDIS_PASSWORD', password);
  vi.stubEnv('REDIS_STREAM_BLOCKING_TIMEOUT', '500');

  // Command methods live on one prototype, shared by duplicated clients too.
  let prototype: any = actual.createClient();
  while (!Object.prototype.hasOwnProperty.call(prototype, 'publish')) {
    prototype = Object.getPrototypeOf(prototype);
  }
  for (const method of ['publish', 'xReadGroup']) {
    const original = prototype[method];
    vi.spyOn(prototype, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
      return commandHook?.(method) ?? original.apply(this, args);
    });
  }

  storageDb = await createStorageDatabase();
});

// Start every test from no connections. A closed client leaves CLIENT LIST
// asynchronously, and the event bus loop of the previous test can finish its
// last pass after closeAll() and reopen the shared client.
beforeEach(async () => {
  let previous = -1;
  await expect.poll(async () => {
    const current = await connectionCount();
    const settled = current === 0 && previous === 0;
    previous = current;
    if (current > 0) await closeAll();
    return settled;
  }, { interval: 300, timeout: 10_000 }).toBe(true);
});

afterEach(async () => {
  commandHook = null;
  harness.afterConnect = null;
  proxy.restore();
  await closeAll();
});

afterAll(async () => {
  if (!REAL_REDIS) return;
  await closeAll().catch(() => undefined);
  for await (const key of admin.scanIterator({ MATCH: `*${harness.tag}*`, COUNT: 200 })) {
    await admin.del(key);
  }
  await admin.quit();
  await proxy.close();
  await storageDb?.drop();
});

function notification(userId: string) {
  return {
    internal_notification_id: randomUUID(),
    tenant: harness.tag,
    user_id: userId,
    template_name: 'test',
  } as any;
}

describe.skipIf(!REAL_REDIS)('repeated use does not add connections', () => {
  it('200 extension storage operations', async () => {
    const { ExtensionStorageService } = await import('@ee/lib/extensions/storage/storageService');
    const tenantId = randomUUID();
    const extensionId = randomUUID();
    const before = await connectionCount();
    const createdBefore = harness.created;

    for (let i = 0; i < 100; i += 1) {
      const storage = new ExtensionStorageService(extensionId, tenantId, storageDb.knex);
      await storage.set(`key-${i}`, { i });
      await storage.get(`key-${i}`);
    }

    await sleep(500);
    expect({
      open: (await connectionCount()) - before,
      created: harness.created - createdBefore,
    }).toEqual({ open: 1, created: 1 });
    for await (const key of admin.scanIterator({ MATCH: `*${tenantId}*`, COUNT: 200 })) await admin.del(key);
  }, 60_000);

  it.each([
    ['succeeding', false],
    ['failing', true],
  ])('200 notification broadcasts with publishing %s', async (_label, fail) => {
    const broadcaster = await import('../../../../packages/notifications/src/realtime/internalNotificationBroadcaster');
    let failures = 0;
    if (fail) {
      commandHook = (name) => {
        if (name !== 'publish') return undefined;
        failures += 1;
        return Promise.reject(new Error('forced publish failure'));
      };
    }
    const before = await connectionCount();
    const createdBefore = harness.created;

    for (let i = 0; i < 200; i += 1) {
      await broadcaster.broadcastNotificationRead(harness.tag, `user-${i}`, randomUUID());
    }

    await sleep(500);
    expect(failures).toBe(fail ? 200 : 0);
    expect({
      open: (await connectionCount()) - before,
      created: harness.created - createdBefore,
    }).toEqual({ open: 1, created: 1 });
  }, 60_000);

  it('200 portal domain sightings', async () => {
    const portal = await import('@/lib/portal-domains/portalDomainSeen');
    const before = await connectionCount();
    const createdBefore = harness.created;

    for (let i = 0; i < 100; i += 1) {
      await portal.recordPortalDomainSeen(`${harness.tag}-${i}.example.test`);
      expect(await portal.getPortalDomainLastSeen(`${harness.tag}-${i}.example.test`)).not.toBeNull();
    }

    await sleep(500);
    expect({
      open: (await connectionCount()) - before,
      created: harness.created - createdBefore,
    }).toEqual({ open: 1, created: 1 });
    for await (const key of admin.scanIterator({ MATCH: `portal-domain:*${harness.tag}*`, COUNT: 200 })) await admin.del(key);
  }, 60_000);

  it('CLIENT KILL three times returns to the same count', async () => {
    const { getSharedRedisClient } = await import('@alga-psa/core/redis');
    await (await getSharedRedisClient()).ping();
    await expectConnections(1, 'before kill');

    for (let round = 0; round < 3; round += 1) {
      const [id] = await taggedClientIds();
      await admin.sendCommand(['CLIENT', 'KILL', 'ID', id]);
      await expect.poll(async () => {
        const ids = await taggedClientIds();
        return ids.length === 1 && ids[0] !== id;
      }, { timeout: 10_000 }).toBe(true);
      await expect((await getSharedRedisClient()).ping()).resolves.toBe('PONG');
    }
    await expectConnections(1, 'after kills');
  }, 30_000);
});

describe.skipIf(!REAL_REDIS)('dedicated connections', () => {
  it('shared commands respond during a blocking read, and closeAll leaves nothing', async () => {
    const { getSharedRedisClient, openDedicatedRedisClient, getRedisClientStats } =
      await import('@alga-psa/core/redis');
    const reader = await openDedicatedRedisClient('test-reader');
    const read = reader.client.xRead({ key: `${prefix}idle`, id: '$' }, { BLOCK: 0 }).catch(() => 'interrupted');

    const started = Date.now();
    await expect((await getSharedRedisClient()).ping()).resolves.toBe('PONG');
    expect(Date.now() - started).toBeLessThan(1_000);
    await expectConnections(2, 'shared + reader');

    await closeAll();
    await expect(read).resolves.toBe('interrupted');
    await expectConnections(0, 'after closeAll');
    expect(getRedisClientStats()).toEqual({ shared: 0, dedicated: {} });
  });

  it('closing while the socket is still being created orphans nothing', async () => {
    const { openDedicatedRedisClient } = await import('@alga-psa/core/redis');
    let closing: Promise<void> | undefined;
    harness.afterConnect = () => {
      closing = closeAll();
    };

    await expect(openDedicatedRedisClient('raced')).rejects.toThrow();
    await closing;

    await expectConnections(0, 'after raced close');
    expect(proxy.open()).toBe(0);
  });

  it('a handshake that never answers fails and leaves no socket', async () => {
    const { getSharedRedisClient } = await import('@alga-psa/core/redis');
    proxy.stall();

    await expect(getSharedRedisClient()).rejects.toThrow('timed out');

    await expect.poll(() => proxy.open()).toBe(0);
  }, 20_000);

  it('closing during a reconnect leaves no socket', async () => {
    const { getSharedRedisClient } = await import('@alga-psa/core/redis');
    await getSharedRedisClient();
    proxy.down();
    await sleep(1_000);
    proxy.restore();

    await closeAll();

    await sleep(6_000);
    await expectConnections(0, 'after close during reconnect');
    expect(proxy.open()).toBe(0);
  }, 20_000);
});

describe.skipIf(!REAL_REDIS)('event bus', () => {
  const channel = 'redis-connection-test';
  const event = () => ({
    eventType: 'TICKET_CREATED' as const,
    payload: { tenantId: randomUUID(), ticketId: randomUUID(), userId: randomUUID() },
  });

  async function startBus() {
    const { getEventBus } = await import('@alga-psa/event-bus');
    const delivered: string[] = [];
    const bus = getEventBus();
    await bus.subscribe('TICKET_CREATED', async (received) => {
      delivered.push(received.id);
    }, { channel });
    const publishAndReceive = async () => {
      const eventId = randomUUID();
      await bus.publish(event(), { channel, eventId, strict: true });
      await expect.poll(() => delivered.includes(eventId), { timeout: 15_000 }).toBe(true);
    };
    return { bus, publishAndReceive };
  }

  it('returns to two connections after a forced hard timeout', async () => {
    const before = await connectionCount();
    const { bus, publishAndReceive } = await startBus();
    try {
      await publishAndReceive();
      await expectConnections(before + 2, 'running');

      let hung = false;
      commandHook = (name) => {
        if (name !== 'xReadGroup' || hung) return undefined;
        hung = true;
        return new Promise(() => undefined);
      };
      await expect.poll(() => hung, { timeout: 5_000 }).toBe(true);
      await sleep(17_000);

      await publishAndReceive();
      await expectConnections(before + 2, 'after hard timeout');
    } finally {
      await bus.close();
    }
  }, 60_000);

  it('returns to two connections after a reconnect longer than 5 s', async () => {
    const before = await connectionCount();
    const { bus, publishAndReceive } = await startBus();
    try {
      await publishAndReceive();
      await expectConnections(before + 2, 'running');

      proxy.down();
      // Several callers waiting out the same outage, strict and non-strict.
      const during = Promise.allSettled([
        bus.publish(event(), { channel }),
        bus.publish(event(), { channel, strict: true }),
        bus.publish(event(), { channel, strict: true }),
      ]);
      await sleep(8_000);
      proxy.restore();
      await during;

      await publishAndReceive();
      await expectConnections(before + 2, 'after reconnect', 20_000);
    } finally {
      await bus.close();
    }
  }, 60_000);

  it('delivers a publish made during a short reconnect', async () => {
    const { bus, publishAndReceive } = await startBus();
    try {
      await publishAndReceive();
      const { isSharedRedisClientReady } = await import('@alga-psa/core/redis');
      proxy.down();
      // A command already on the wire can still fail; publish once the drop is noticed.
      await expect.poll(isSharedRedisClientReady).toBe(false);
      const published = publishAndReceive();
      await sleep(1_500);
      proxy.restore();
      await published;
    } finally {
      await bus.close();
    }
  }, 30_000);
});
