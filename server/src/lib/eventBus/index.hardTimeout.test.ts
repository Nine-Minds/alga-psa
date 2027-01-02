import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { trackReadiness } from '../../../../packages/event-bus/src/testing/fakeRedis';

// Captured before vi.useFakeTimers() replaces the globals, so these keep
// driving the real event loop and the real clock while fake timers are active.
const realSetTimeout = globalThis.setTimeout;
const realDateNow = Date.now.bind(Date);

// The legacy entry point now shares the package bus. Keep secret lookup at the
// real dependency boundary so filesystem I/O cannot race fake-timer advances.
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: vi.fn(async () => undefined) }));

type FakeRedisClient = EventEmitter & {
  isOpen: boolean;
  isReady: boolean;
  connect: () => Promise<void>;
  disconnect: () => void;
  quit: () => Promise<void>;
  xGroupCreate: () => Promise<void>;
  xReadGroup: (...args: any[]) => Promise<any>;
  xAck: () => Promise<number>;
  xPending: () => Promise<{ pending: number }>;
  xPendingRange: () => Promise<any[]>;
  xClaim: () => Promise<any>;
  sIsMember: () => Promise<boolean>;
  sAdd: () => Promise<number>;
  expire: () => Promise<number>;
};

describe('EventBus Redis consumer hard-timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    // The shared Redis client is process-wide and survives vi.resetModules().
    delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('alga.core.redis')];
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('replaces only the consumer connection if xReadGroup hangs beyond the hard timeout', { timeout: 45_000 }, async () => {
    const createdClients: FakeRedisClient[] = [];
    const disconnects: ReturnType<typeof vi.fn>[] = [];
    const reads: ReturnType<typeof vi.fn>[] = [];

    vi.doMock('redis', () => {
      return {
        createClient: () => {
          const client = trackReadiness(new EventEmitter()) as FakeRedisClient;
          let rejectRead: ((error: Error) => void) | undefined;

          client.connect = vi.fn(async () => {
            client.emit('connect');
            client.emit('ready');
          });

          // The shared client disables these on the object, so keep the spies.
          const disconnect = vi.fn(async () => {
            client.emit('end');
            rejectRead?.(new Error('Synthetic reader disconnected'));
          });
          client.disconnect = disconnect;
          disconnects.push(disconnect);

          client.xGroupCreate = vi.fn(async () => undefined);
          client.xAck = vi.fn(async () => 1);
          client.xPending = vi.fn(async () => ({ pending: 0 }));
          client.xPendingRange = vi.fn(async () => []);
          client.xClaim = vi.fn(async () => undefined);
          client.sIsMember = vi.fn(async () => false);
          client.sAdd = vi.fn(async () => 1);
          client.expire = vi.fn(async () => 1);

          const read = vi.fn(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
          client.xReadGroup = read;
          reads.push(read);

          createdClients.push(client);
          return client;
        }
      };
    });

    const { getEventBus } = await import('./index');
    const { EventSchemas } = await import('@alga-psa/workflow-streams/eventBusSchema');

    const eventBus = getEventBus();
    const eventType = Object.keys(EventSchemas)[0] as any;
    await eventBus.subscribe(eventType, async () => undefined);

    // Default hard timeout: max(blockingTimeout + 10000, 15000) => 15000ms (blockingTimeout=5000).
    // Add 1000ms to allow the loop to detect the first subscription before calling xReadGroup.
    await vi.advanceTimersByTimeAsync(16000);

    // After the hard timeout the bus closes the consumer connection and
    // reschedules the loop via setTimeout(..., 0); that next iteration opens a
    // new one. Opening awaits getSecret(), whose filesystem lookups run on the
    // libuv threadpool in real time. Alternate fake-time advances (to fire the
    // loop's scheduled timers) with short real sleeps (to let pending I/O
    // complete), bounded by a real-clock deadline rather than a fixed iteration
    // budget so a loaded machine cannot starve the wait.
    const waitDeadline = realDateNow() + 30_000;
    while (createdClients.length < 3 && realDateNow() < waitDeadline) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((resolve) => realSetTimeout(resolve, 5));
    }

    // Shared connection, the stuck reader, and its replacement.
    expect(createdClients.length).toBeGreaterThanOrEqual(3);
    expect(reads[0]).not.toHaveBeenCalled();
    expect(disconnects[0]).not.toHaveBeenCalled();
    expect(createdClients[0].isReady).toBe(true);
    expect(reads[1]).toHaveBeenCalled();
    expect(disconnects[1]).toHaveBeenCalledOnce();
    expect(createdClients[1].isOpen).toBe(false);

    await eventBus.close();
    expect(createdClients.slice(1).every(reader => !reader.isOpen)).toBe(true);
    expect(disconnects[0]).not.toHaveBeenCalled();
  });
});
