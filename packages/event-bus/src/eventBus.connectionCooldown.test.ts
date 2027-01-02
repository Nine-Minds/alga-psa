/**
 * T316 — F154 of `ee/plans/2026-11-21-itil-remediation`.
 *
 * While Redis is down, a failed connect attempt is remembered for a short cool-down: callers inside
 * the window are answered at once with the last error instead of each spending a whole connect
 * cycle, so a request that publishes does not hang on it. The first caller after the window tries
 * again. A subscriber registered during the outage keeps its handler and ends up fully registered
 * once Redis returns, whatever moment that is.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIsolatedEventBusModules } from './testing/isolatedEventBusModules';
import { connectionsTo, trackReadiness } from './testing/fakeRedis';

const mocks = vi.hoisted(() => ({ createClient: vi.fn(), getSecret: vi.fn() }));

vi.mock('redis', () => ({ createClient: mocks.createClient }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: mocks.getSecret }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** The cool-down in `eventBus.ts`. */
const COOLDOWN_MS = 2_000;

function fakeClient() {
  const client = Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => {
      client.emit('connect');
      client.emit('ready');
    }),
    disconnect: vi.fn(() => { client.emit('end'); }),
    quit: vi.fn(async () => { client.emit('end'); }),
    xGroupCreate: vi.fn(async () => undefined),
    xAdd: vi.fn(async () => '1-0'),
    xReadGroup: vi.fn<(...args: any[]) => Promise<any>>(() => new Promise(() => {})),
    xAck: vi.fn(async () => 1),
    xPending: vi.fn(async () => ({ pending: 0 })),
    sIsMember: vi.fn(async () => false),
    sAdd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    executeIsolated: async (callback: (reader: any) => Promise<any>) => callback(client),
  });
  return trackReadiness(client);
}

describe('EventBus connect cool-down', () => {
  useIsolatedEventBusModules();

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.createClient.mockReset();
    mocks.getSecret.mockReset().mockResolvedValue('');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('T316: makes no new attempt inside the window and one after it', async () => {
    const failed = fakeClient();
    const error = new Error('Max reconnection attempts reached');
    failed.connect.mockRejectedValue(error);
    const recovered = fakeClient();
    mocks.createClient.mockReturnValueOnce(failed).mockImplementation(connectionsTo(recovered));
    const { getEventBus } = await import('./eventBus');
    const bus = getEventBus();

    await expect(bus.initialize()).rejects.toBe(error);
    expect(mocks.createClient).toHaveBeenCalledOnce();

    // Inside the window: the last error, at once, without another connect cycle.
    await expect(bus.initialize()).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(COOLDOWN_MS - 1);
    await expect(bus.initialize()).rejects.toBe(error);
    expect(mocks.createClient).toHaveBeenCalledOnce();

    // After the window the next caller tries again, and succeeds now that Redis is back.
    await vi.advanceTimersByTimeAsync(2);
    await bus.initialize();
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
    expect(bus.isConnected()).toBe(true);
    await bus.close();
  });

  it('T316: a publish during the outage returns promptly, and its stream write is not lost twice', async () => {
    let connectAttempts = 0;
    const attempted: ReturnType<typeof fakeClient>[] = [];
    mocks.createClient.mockImplementation(() => {
      const failed = fakeClient();
      failed.connect.mockImplementation(async () => {
        connectAttempts += 1;
        throw new Error('ECONNREFUSED');
      });
      attempted.push(failed);
      return failed;
    });
    const { getEventBus } = await import('./eventBus');
    const bus = getEventBus();

    const event = {
      eventType: 'TICKET_CREATED' as const,
      payload: { tenantId: randomUUID(), ticketId: randomUUID(), userId: randomUUID() },
    };

    // The first publish pays for the one connect attempt of the window.
    await bus.publish(event);
    expect(connectAttempts).toBe(1);

    // Every publish inside the window is answered from the remembered failure: no second cycle,
    // and the caller is not left waiting on one.
    for (let i = 0; i < 5; i += 1) {
      await bus.publish(event);
    }
    expect(connectAttempts).toBe(1);
    for (const failed of attempted) expect(failed.xAdd).not.toHaveBeenCalled();

    // A strict publish still reports the failure to its caller.
    await expect(bus.publish(event, { strict: true })).rejects.toThrow('ECONNREFUSED');

    // And after the window one more attempt is made.
    await vi.advanceTimersByTimeAsync(COOLDOWN_MS + 1);
    await bus.publish(event);
    expect(connectAttempts).toBe(2);
    await bus.close();
  });

  it('T316: a subscriber registered while Redis is down is complete once Redis returns', async () => {
    const failed = fakeClient();
    failed.connect.mockRejectedValue(new Error('ECONNREFUSED'));
    // connect is disabled on the shared client, so keep the spy.
    const failedConnect = failed.connect;
    const recovered = fakeClient();
    const event = {
      id: randomUUID(),
      eventType: 'TICKET_CREATED',
      timestamp: new Date().toISOString(),
      payload: { tenantId: randomUUID(), ticketId: randomUUID(), userId: randomUUID() },
    };
    recovered.xReadGroup.mockImplementationOnce(async (_group: unknown, _consumer: unknown, streams: any) => [{
      name: streams[0].key,
      messages: [{ id: '1-0', message: { event: JSON.stringify(event) } }],
    }]);
    mocks.createClient.mockReturnValueOnce(failed).mockImplementation(connectionsTo(recovered));
    const { getEventBus } = await import('./eventBus');
    const bus = getEventBus();

    // A boot during the outage: every subscriber registers in turn, each one answered from the
    // remembered failure rather than its own connect cycle.
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);
    await bus.subscribe('TICKET_CREATED', first, { subscriberId: 'sla' });
    await bus.subscribe('TICKET_CREATED', second, { subscriberId: 'notifications' });
    expect(failed.xGroupCreate).not.toHaveBeenCalled();
    expect(failedConnect).toHaveBeenCalledOnce();

    // The consumer loop ensures the stream and group of every active subscription once Redis is
    // back, so both handlers registered during the outage receive the event.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recovered.xGroupCreate).toHaveBeenCalled();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    await bus.close();
  });
});
