import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entrypoint = resolve(__dirname, '../../../../entrypoint.sh');

// Stands in for `npm start`: records what happens to it, and on a signal takes a
// while to clean up, as the ordered shutdown does.
const npmStub = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const record = (line) => appendFileSync(process.env.EVENTS, line + '\\n');
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    record(signal);
    setTimeout(() => {
      record('cleanup done');
      process.exit(Number(process.env.STUB_STOP_STATUS || 0));
    }, 300);
  });
}
record('started');
if (process.env.STUB_EXIT_STATUS) process.exit(Number(process.env.STUB_EXIT_STATUS));
setInterval(() => {}, 1000);
`;

describe('server entrypoint in production mode', () => {
  let dir: string;
  let events: string;
  let child: ChildProcess | undefined;
  let output: string;

  const stub = (name: string, content: string) => {
    writeFileSync(join(dir, name), content);
    chmodSync(join(dir, name), 0o755);
  };

  const recorded = () => (existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : []);

  const until = async (condition: () => boolean, what: string) => {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}\n${output}`);
      await new Promise((done) => setTimeout(done, 20));
    }
  };

  const start = (env: Record<string, string> = {}) => {
    output = '';
    // Its own process group, so that nothing it leaves behind can outlive the test.
    child = spawn('bash', [entrypoint], {
      detached: true,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        BASH_ENV: join(dir, 'bash_env'),
        EVENTS: events,
        NODE_ENV: 'production',
        DB_TYPE: 'postgres',
        LOG_LEVEL: 'INFO',
        NEXTAUTH_URL: 'http://localhost:3000',
        NEXTAUTH_SESSION_EXPIRES: '3600',
        EMAIL_ENABLE: 'false',
        ...env,
      },
    });
    child.stdout!.on('data', (chunk) => { output += chunk; });
    child.stderr!.on('data', (chunk) => { output += chunk; });
    return child;
  };

  const exitStatus = async () => {
    await until(() => child!.exitCode !== null || child!.signalCode !== null, 'the script to exit');
    return child!.signalCode ?? child!.exitCode;
  };

  const groupIsEmpty = () => {
    try {
      process.kill(-child!.pid!, 0);
      return false;
    } catch {
      return true;
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'entrypoint-'));
    events = join(dir, 'events');
    stub('npm', npmStub);
    stub('redis-cli', '#!/bin/sh\necho PONG\n');
    // The script changes into the image's /app/server, which does not exist here.
    writeFileSync(join(dir, 'bash_env'), 'cd() { :; }\n');
  });

  afterEach(() => {
    if (child?.pid && !groupIsEmpty()) process.kill(-child.pid, 'SIGKILL');
    child = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'forwards %s to the server and waits for its cleanup',
    async (signal) => {
      start();
      await until(() => recorded().includes('started'), 'the server to start');

      // Only the script is signalled, as when it is PID 1 in a container.
      child!.kill(signal);

      expect(await exitStatus()).toBe(0);
      expect(recorded()).toEqual(['started', signal, 'cleanup done']);
      expect(groupIsEmpty()).toBe(true);
    },
  );

  it("reports the server's status when shutdown fails, without hanging for debugging", async () => {
    start({ STUB_STOP_STATUS: '1', DEBUG_HANG_ON_FAILURE: 'true' });
    await until(() => recorded().includes('started'), 'the server to start');

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(1);
    expect(recorded()).toContain('cleanup done');
    expect(groupIsEmpty()).toBe(true);
  });

  it.each([1, 7])('exits with status %i when the server does', async (status) => {
    start({ STUB_EXIT_STATUS: String(status) });

    expect(await exitStatus()).toBe(status);
    expect(groupIsEmpty()).toBe(true);
  });

  it('stays up after a failure only when asked to, and still stops on request', async () => {
    start({ STUB_EXIT_STATUS: '7', DEBUG_HANG_ON_FAILURE: 'true' });
    await until(() => output.includes('sleeping to keep the container running'), 'the debug hang');
    expect(child!.exitCode).toBeNull();

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(7);
  });

  it('still starts when a required Hocuspocus stays unreachable', async () => {
    stub('curl', '#!/bin/sh\nexit 1\n');
    stub('sleep', '#!/bin/sh\nexit 0\n');
    start({ REQUIRE_HOCUSPOCUS: 'true', STUB_EXIT_STATUS: '0' });

    expect(await exitStatus()).toBe(0);
    expect(recorded()).toEqual(['started']);
  });

  it('stops on request while still waiting for Redis', async () => {
    stub('redis-cli', '#!/bin/sh\nexit 1\n');
    start();
    await until(() => output.includes('Redis is unavailable'), 'the Redis wait');

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(143);
    expect(recorded()).toEqual([]);
  });
});
