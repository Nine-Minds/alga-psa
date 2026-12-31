import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';

// Exercise the real preparation script without invoking a package manager,
// touching system locks, launching a browser or waiting for any deadline.
function prepare(t, failures, launch = 0, policy = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-browser-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = (name, body) => writeFileSync(join(dir, name), '#!/bin/bash\n' + body, { mode: 0o755 });
  symlinkSync('/bin/bash', join(dir, 'bash'));
  fake('sudo', 'exit 0');
  fake('sleep', 'echo "pause $1" >> events');
  fake('timeout', `
    if [[ "$1" == --kill-after=* ]]; then shift; fi
    echo "$2 $1" >> events
    shift
    exec "$@"
  `);
  fake('npx', `
    [[ "$*" == "playwright install-deps chromium" ]] || exit 91
    read -r count < attempts
    echo "$((count+1))" > attempts
    if ((count < FAILURES)); then exit 124; fi
  `);
  fake('node', 'exit "$LAUNCH"');
  fake('xvfb-run', '[[ "$*" == "--auto-servernum npm run test:harness" ]] || exit 92; exit "$POLICY"');
  writeFileSync(join(dir, 'attempts'), '0\n');
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('/bin/bash', [resolve('scripts/prepare-ci-browser.sh')], {
    cwd: dir, encoding: 'utf8', timeout: 5000,
    env: { PATH: dir, FAILURES: String(failures), LAUNCH: String(launch), POLICY: String(policy), GITHUB_OUTPUT: output },
  });
  assert.ifError(result.error);
  const events = readFileSync(join(dir, 'events'), 'utf8').trim().split('\n');
  const times = name => events.filter(row => row.startsWith(name + ' ')).map(row => Number(row.split(' ')[1]));
  return { times, status: result.status, output: readFileSync(output, 'utf8') };
}

test('even a stalled mirror exhausts its retries before the hard ceiling', t => {
  const { times, status, output } = prepare(t, 100);
  assert.equal(status, 124);
  assert.equal(output, '');
  const [ceiling] = times('bash');
  assert.ok(times('npx').length > 1);
  assert.equal(times('pause').length, times('npx').length - 1);
  const budget = [...times('npx'), ...times('pause')].reduce((a, b) => a + b, 0);
  const workflow = yaml.load(readFileSync('.github/workflows/e2e-fresh-install-tests.yaml', 'utf8'));
  assert.ok(budget < ceiling);
  assert.ok(ceiling < workflow.jobs['production-browser']['timeout-minutes'] * 30);
  assert.deepEqual(times('node'), []);
  assert.deepEqual(times('xvfb-run'), []);
});

test('the last retry can recover and run both bounded browser checks', t => {
  const { times, status, output } = prepare(t, 3);
  assert.equal(status, 0);
  assert.equal(output, 'browser_ready=true\n');
  assert.deepEqual(times('node'), [120]);
  assert.deepEqual(times('xvfb-run'), [420]);
});

test('failed launch blocks journeys, failed diagnostics leave launch evidence intact', t => {
  const failed = prepare(t, 0, 8);
  assert.equal(failed.status, 8);
  assert.equal(failed.output, '');
  assert.deepEqual(failed.times('xvfb-run'), []);
  const diagnostics = prepare(t, 0, 0, 9);
  assert.equal(diagnostics.status, 9);
  assert.equal(diagnostics.output, 'browser_ready=true\n');
});
