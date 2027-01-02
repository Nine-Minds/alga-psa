import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const services = resolve(__dirname, '../../../../../services');
const emailEntrypoint = join(services, 'email-service/entrypoint.sh');
const workflowEntrypoint = join(services, 'workflow-worker/entrypoint.sh');

// Stands in for the worker's node process: records what happens to it, and on a
// signal takes a while to clean up, as closing the Redis clients does. The
// shebang names the real binary, because the stub is itself called `node`.
const nodeStub = `#!${process.execPath}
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

const run = (command: string, args: string[], env: Record<string, string>) => {
  output = '';
  // Its own process group, so that nothing it leaves behind can outlive the test.
  child = spawn(command, args, {
    detached: true,
    env: { PATH: `${dir}:${process.env.PATH}`, EVENTS: events, ...env },
  });
  child.stdout!.on('data', (chunk) => { output += chunk; });
  child.stderr!.on('data', (chunk) => { output += chunk; });
};

// The scripts change into directories under /app, which do not exist here. The
// email image is Alpine, so its script runs under sh, which has no BASH_ENV.
const startEmail = (env: Record<string, string> = {}) =>
  run('sh', ['-c', 'cd() { :; }; . "$0"', emailEntrypoint], env);

const startWorkflow = (env: Record<string, string> = {}) =>
  run('bash', [workflowEntrypoint], {
    BASH_ENV: join(dir, 'bash_env'),
    WAIT_FOR_TEMPORAL: 'false',
    ...env,
  });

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
  stub('node', nodeStub);
  // `npm run start` is `node .`, run as a child of npm.
  stub('npm', '#!/bin/sh\nnode .\n');
  stub('pg_isready', '#!/bin/sh\nexit 0\n');
  stub('redis-cli', '#!/bin/sh\necho PONG\n');
  writeFileSync(join(dir, 'bash_env'), 'cd() { :; }\n');
});

afterEach(() => {
  if (child?.pid && !groupIsEmpty()) process.kill(-child.pid, 'SIGKILL');
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe.each([
  ['email service', startEmail],
  ['workflow worker', startWorkflow],
])('%s entrypoint', (_name, start) => {
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'passes %s to the worker and waits for its cleanup',
    async (signal) => {
      start();
      await until(() => recorded().includes('started'), 'the worker to start');

      // Only the script's own process is signalled, as when it is PID 1.
      child!.kill(signal);

      expect(await exitStatus()).toBe(0);
      expect(recorded()).toEqual(['started', signal, 'cleanup done']);
      expect(groupIsEmpty()).toBe(true);
    },
  );

  it("reports the worker's status when shutdown fails", async () => {
    start({ STUB_STOP_STATUS: '3' });
    await until(() => recorded().includes('started'), 'the worker to start');

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(3);
    expect(recorded()).toContain('cleanup done');
    expect(groupIsEmpty()).toBe(true);
  });

  it.each([1, 7])('exits with status %i when the worker does', async (status) => {
    start({ STUB_EXIT_STATUS: String(status) });

    expect(await exitStatus()).toBe(status);
    expect(groupIsEmpty()).toBe(true);
  });
});

describe('workflow worker entrypoint', () => {
  it('stays up after a failure only when asked to, and still stops on request', async () => {
    startWorkflow({ STUB_EXIT_STATUS: '7', DEBUG_HANG_ON_FAILURE: 'true' });
    await until(() => output.includes('sleeping to keep the container running'), 'the debug hang');
    expect(child!.exitCode).toBeNull();

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(7);
  });

  it('does not enter the debug hang when a requested stop fails', async () => {
    startWorkflow({ STUB_STOP_STATUS: '1', DEBUG_HANG_ON_FAILURE: 'true' });
    await until(() => recorded().includes('started'), 'the worker to start');

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(1);
    expect(output).not.toContain('sleeping to keep the container running');
    expect(groupIsEmpty()).toBe(true);
  });

  it.each([
    ['PostgreSQL', 'pg_isready', {}],
    ['Redis', 'redis-cli', {}],
    // Nothing listens on port 1, so the connection is refused.
    ['Temporal', undefined, { WAIT_FOR_TEMPORAL: 'true', TEMPORAL_ADDRESS: '127.0.0.1:1' }],
  ])('stops on request while still waiting for %s', async (dependency, probe, env) => {
    if (probe) stub(probe, '#!/bin/sh\nexit 1\n');
    startWorkflow(env);
    await until(() => output.includes(`${dependency} is unavailable`), `the ${dependency} wait`);

    child!.kill('SIGTERM');

    expect(await exitStatus()).toBe(143);
    expect(recorded()).toEqual([]);
  });

  it('stops on request while a readiness probe hangs', async () => {
    stub('redis-cli', '#!/bin/sh\necho probing\nexec sleep 30\n');
    startWorkflow();
    await until(() => output.includes('probing'), 'the Redis probe');

    child!.kill('SIGINT');

    expect(await exitStatus()).toBe(130);
    expect(recorded()).toEqual([]);
  });

  it('still exits with status 1 when the development server fails', async () => {
    startWorkflow({ DEV_MODE: 'true', STUB_EXIT_STATUS: '7' });

    expect(await exitStatus()).toBe(1);
  });
});
