import { readFileSync } from 'node:fs';
import { createServer, get, Agent } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrderedShutdown, type ShutdownStep } from '../../../lib/shutdown/orderedShutdown';
import { trackHttpServers } from '../../../lib/shutdown/httpServerDrain';

function setup(steps: ShutdownStep[], overrides: { deadlineMs?: number; stepTimeoutMs?: number } = {}) {
  const logger = { info: vi.fn(), error: vi.fn() };
  const exit = vi.fn();
  const shutdown = createOrderedShutdown({ steps, deadlineMs: 4000, stepTimeoutMs: 1000, logger, exit, ...overrides });
  return { shutdown, logger, exit };
}

const hang = () => new Promise<void>(() => {});

describe('ordered shutdown', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('runs the steps one at a time, in order, then exits', async () => {
    const order: string[] = [];
    const step = (name: string): ShutdownStep => ({
      name,
      stop: async () => {
        order.push(`start ${name}`);
        await new Promise((done) => setTimeout(done, 10));
        order.push(`end ${name}`);
      },
    });
    const { shutdown, logger, exit } = setup([step('queue'), step('redis')]);

    const done = shutdown();
    await vi.runAllTimersAsync();
    await done;

    expect(order).toEqual(['start queue', 'end queue', 'start redis', 'end redis']);
    expect(logger.info.mock.calls).toEqual([['Shutdown: stopped queue'], ['Shutdown: stopped redis']]);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it('continues past a failing step and logs it', async () => {
    const redis = vi.fn();
    const failure = new Error('boom');
    const { shutdown, logger, exit } = setup([
      { name: 'queue', stop: () => { throw failure; } },
      { name: 'redis', stop: redis },
    ]);

    await shutdown();

    expect(redis).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith('Failed to stop queue during shutdown:', failure);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it('moves past a step that outlasts its timeout', async () => {
    const redis = vi.fn();
    const { shutdown, logger, exit } = setup([{ name: 'queue', stop: hang }, { name: 'redis', stop: redis }]);

    const done = shutdown();
    await vi.advanceTimersByTimeAsync(1000);
    await done;

    expect(logger.error).toHaveBeenCalledWith('Shutdown: queue did not finish within 1000 ms');
    expect(redis).toHaveBeenCalledOnce();
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it('exits at the deadline, naming the unfinished step', async () => {
    const redis = vi.fn();
    const { shutdown, logger, exit } = setup(
      [{ name: 'queue', stop: hang }, { name: 'redis', stop: redis }],
      { stepTimeoutMs: 60_000 },
    );

    void shutdown();
    await vi.advanceTimersByTimeAsync(3999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(logger.error).toHaveBeenCalledWith(
      'Shutdown deadline of 4000 ms reached while stopping queue; not attempted: redis',
    );
    expect(exit.mock.calls).toEqual([[1]]);
    expect(redis).not.toHaveBeenCalled();
  });

  it('runs once however many signals arrive', async () => {
    const stop = vi.fn();
    const { shutdown, exit } = setup([{ name: 'queue', stop }]);

    await Promise.all([shutdown(), shutdown()]);
    await shutdown();

    expect(stop).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });
});

describe('HTTP server drain', () => {
  it('lets an in-flight request finish and refuses new connections', async () => {
    const drain = trackHttpServers();
    let finish!: () => void;
    let arrived!: () => void;
    const received = new Promise<void>((done) => { arrived = done; });
    const server = createServer((_request, response) => {
      finish = () => response.end('done');
      arrived();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const agent = new Agent({ keepAlive: true });
    const request = () => new Promise<string>((done, fail) => {
      get({ port, host: '127.0.0.1', agent }, (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => done(body));
      }).on('error', fail);
    });

    const inFlight = request();
    await received;
    let drained = false;
    const draining = drain().then(() => { drained = true; });
    await expect(request()).rejects.toThrow('ECONNREFUSED');
    expect(drained).toBe(false);

    finish();
    await expect(inFlight).resolves.toBe('done');
    await draining;
    agent.destroy();
  });
});

describe('launch configuration', () => {
  // Next.js reads this before loading instrumentation, so the launcher must set it.
  it.each(['start', 'start:next'])('npm run %s leaves signals to initializeApp', (script) => {
    const { scripts } = JSON.parse(readFileSync(resolve(__dirname, '../../../../package.json'), 'utf8'));
    expect(scripts[script]).toMatch(/^NEXT_MANUAL_SIG_HANDLE=true next start/);
  });
});
