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

function fakeClient() {
  const client = Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => {
      client.emit('connect');
      client.emit('ready');
    }),
    disconnect: vi.fn(() => { client.emit('end'); }),
    quit: vi.fn(async () => { client.emit('end'); }),
    xGroupCreate: vi.fn(async () => undefined),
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

describe('EventBus connection attempt recovery', () => {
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

  it('shares a failed connection attempt, then lets concurrent callers share a fresh one', async () => {
    const failed = fakeClient();
    const recovered = fakeClient();
    const error = new Error('Max reconnection attempts reached');
    failed.connect.mockRejectedValue(error);
    const failedConnect = failed.connect;
    const recoveredConnect = recovered.connect;
    mocks.createClient.mockReturnValueOnce(failed).mockReturnValue(recovered);
    const { getEventBus } = await import('./eventBus');
    const bus = getEventBus();

    expect(await Promise.allSettled([bus.initialize(), bus.initialize()])).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    expect(failedConnect).toHaveBeenCalledOnce();
    expect(mocks.createClient).toHaveBeenCalledOnce();
    expect(bus.isConnected()).toBe(false);

    // Past the connect cool-down, which holds callers to one attempt per window (F154).
    await vi.advanceTimersByTimeAsync(2_001);
    await Promise.all([bus.initialize(), bus.initialize()]);
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
    expect(recoveredConnect).toHaveBeenCalledOnce();
    expect(bus.isConnected()).toBe(true);
    await bus.close();
  });

  it('can retry when connection setup fails before a Redis client exists', async () => {
    mocks.getSecret.mockRejectedValueOnce(new Error('Secret temporarily unavailable'));
    const recovered = fakeClient();
    const recoveredConnect = recovered.connect;
    mocks.createClient.mockReturnValue(recovered);
    const { getEventBus } = await import('./eventBus');
    const bus = getEventBus();

    await expect(bus.initialize()).rejects.toThrow('Secret temporarily unavailable');
    expect(mocks.createClient).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_001);
    await bus.initialize();
    expect(recoveredConnect).toHaveBeenCalledOnce();
    expect(bus.isConnected()).toBe(true);
    await bus.close();
  });

  it('does not let a closed bus disturb the shared connection when its attempt rejects late', async () => {
    const failed = fakeClient();
    let rejectConnection!: (error: Error) => void;
    failed.connect.mockImplementation(() => new Promise<void>((_resolve, reject) => {
      rejectConnection = reject;
    }));
    const failedConnect = failed.connect;
    const recovered = fakeClient();
    const recoveredQuit = recovered.quit;
    const recoveredDisconnect = recovered.disconnect;
    mocks.createClient.mockReturnValueOnce(failed).mockReturnValue(recovered);
    const { getEventBus } = await import('./eventBus');
    const oldBus = getEventBus();
    const rejectedAttempt = expect(oldBus.initialize()).rejects.toThrow('Connection failed after close');
    // Let secret lookup and client construction reach the pending connect.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(failedConnect).toHaveBeenCalledOnce();
    await oldBus.close();
    rejectConnection(new Error('Connection failed after close'));
    await rejectedAttempt;

    await vi.advanceTimersByTimeAsync(2_001);
    const replacement = getEventBus();
    await replacement.initialize();
    expect(replacement.isConnected()).toBe(true);
    await replacement.close();
    // Closing a bus never closes the process's shared connection.
    expect(recoveredQuit).not.toHaveBeenCalled();
    expect(recoveredDisconnect).not.toHaveBeenCalled();
  });

  it('delivers a ticket-created event after a lost connection and a failed replacement attempt', async () => {
    const original = fakeClient();
    const failed = fakeClient();
    failed.connect.mockImplementation(async () => {
      failed.emit('reconnecting');
      throw new Error('Max reconnection attempts reached');
    });
    const recovered = fakeClient();
    const event = {
      id: randomUUID(),
      eventType: 'TICKET_CREATED',
      timestamp: new Date().toISOString(),
      payload: { tenantId: randomUUID(), ticketId: randomUUID(), userId: randomUUID() },
    };
    // The consumer's own connection: the first read finds Redis gone, taking the
    // shared connection with it, and a later read returns the event.
    const read = vi.fn<(...args: any[]) => Promise<any>>(() => new Promise(() => {}))
      .mockImplementationOnce(async () => {
        original.emit('end');
        throw new Error('Socket closed unexpectedly');
      })
      .mockImplementationOnce(async (_group, _consumer, streams) => [{
        name: streams[0].key,
        messages: [{ id: '1-0', message: { event: JSON.stringify(event) } }],
      }]);
    const reader = fakeClient();
    reader.xReadGroup = read;
    mocks.createClient
      .mockReturnValueOnce(original)
      .mockReturnValueOnce(reader)
      .mockReturnValueOnce(failed)
      .mockReturnValue(recovered);
    const { getEventBus } = await import('./eventBus');
    const bus = getEventBus();
    const handler = vi.fn(async () => undefined);
    await bus.subscribe('TICKET_CREATED', handler, { subscriberId: 'sla' });

    // First read at 1s, replacement at 3s, and another attempt at 5s. The
    // consumer's own backoff drives this; no caller reinitializes the bus.
    await vi.advanceTimersByTimeAsync(5_100);
    expect(mocks.createClient).toHaveBeenCalledTimes(4);
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      ...event,
      payload: expect.objectContaining(event.payload),
    });
    expect(recovered.xAck).toHaveBeenCalledOnce();
    expect(original.xAck).not.toHaveBeenCalled();
    expect(failed.xAck).not.toHaveBeenCalled();
    await bus.close();
  });
});
