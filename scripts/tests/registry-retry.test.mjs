import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { checkFailedPush, isRetryable, isRetryablePush, retryRegistry, RETRY_DELAYS_MS } from '../registry-retry.mjs';

const digest = 'sha256:' + '4'.repeat(64);
const failure = stderr => ({ status: 1, stdout: '', stderr });

test('only missing content and temporary registry or network errors are retried', () => {
  for (const message of [
    `ERROR: ghcr.io/example/worker@${digest}: not found`,
    `ERROR: httpReadSeeker: failed open: content at https://ghcr.io/v2/example/manifests/${digest} not found: not found`,
    'manifest unknown',
    'unexpected status from HEAD request to https://ghcr.io/v2/: 502 Bad Gateway',
    'toomanyrequests: retry later',
    'read tcp: connection reset by peer',
    'net/http: TLS handshake timeout',
  ]) assert.equal(isRetryable(failure(message)), true, message);
  for (const message of [
    'unexpected status: 401 Unauthorized',
    'denied: permission_denied: write_package',
    'failed to authorize: 403 Forbidden: not found',
    `digest mismatch: expected ${digest}, not found`,
    'invalid reference format',
    '',
  ]) assert.equal(isRetryable(failure(message)), false, message);
  assert.equal(isRetryable({ status: null, error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) }), false);
  assert.equal(isRetryable({ status: null, error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) }), true);
});

test('waits follow the schedule until the registry answers', async () => {
  const waits = [];
  let tries = 0;
  const output = await retryRegistry('tag', () => (++tries < 5 ? failure('not found') : { status: 0, stdout: 'done' }),
    { sleep: async ms => waits.push(ms) });
  assert.equal(output, 'done');
  assert.deepEqual(waits, RETRY_DELAYS_MS.slice(0, 4));
});

test('a permanent error ends the retries even after temporary ones', async () => {
  const answers = [failure('not found'), failure('denied: permission_denied'), { status: 0, stdout: '' }];
  let tries = 0;
  await assert.rejects(retryRegistry('tag', () => answers[tries++], { sleep: async () => {} }), /denied/);
  assert.equal(tries, 2);
});

test('a push is repeated only when the push itself failed temporarily', async () => {
  const pushed = 'failed to push ghcr.io/example/worker:run-1: ';
  assert.equal(isRetryablePush(`${pushed}errors:\nunknown: blob unknown to registry - ${digest}`), true);
  assert.equal(isRetryablePush(`${pushed}unexpected status: 503 Service Unavailable`), true);
  assert.equal(isRetryablePush(`${pushed}denied: permission_denied`), false);
  assert.equal(isRetryablePush('process "/bin/sh -c npm ci" did not complete successfully: exit code: 1'), false);
  assert.equal(isRetryablePush('failed to resolve source metadata: connection reset by peer'), false);

  const waits = [];
  const check = result => checkFailedPush(30, { inspect: () => result, sleep: async ms => waits.push(ms) });
  const record = Message => ({ status: 0, stdout: JSON.stringify({ Error: { Message } }) });
  await check(record(`${pushed}errors:\nunknown: blob unknown to registry - ${digest}`));
  assert.deepEqual(waits, [30_000]);
  await assert.rejects(check(record('exit code: 1')), /Not a temporary push failure/);
  await assert.rejects(check({ status: 0, stdout: '{}' }), /no error recorded/);
  await assert.rejects(check(failure('no records found')), /Cannot read the failed build/);
  assert.deepEqual(waits, [30_000]);
});

test('the image job repeats the identical build and records the push that succeeded', () => {
  const { steps } = yaml.load(readFileSync('.github/workflows/e2e-fresh-install-tests.yaml', 'utf8')).jobs['build-images'];
  const ids = ['export_image', 'failed_push', 'export_again', 'failed_again', 'export_last'];
  const chain = ids.map(id => steps.find(step => step.id === id));
  assert.deepEqual(chain.map(step => steps.indexOf(step) - steps.indexOf(chain[0])), [0, 1, 2, 3, 4]);
  const [first, , second, , last] = chain;
  assert.deepEqual(second.with, first.with);
  assert.deepEqual(last.with, first.with);
  // The checks and the last push must be able to fail the job.
  assert.deepEqual(chain.map(step => step['continue-on-error'] ?? false), [true, false, true, false, false]);
  assert.deepEqual(chain.slice(1).map(step => step.if), ids.slice(0, 4).map((id, i) =>
    `steps.${id}.outcome == '${i % 2 ? 'success' : 'failure'}'`));
  for (const step of steps) {
    for (const value of Object.values(step.env ?? {})) {
      const output = String(value).match(/steps\.export_image\.outputs\.(\w+)/)?.[1];
      if (output) {
        assert.equal(value, `\${{ steps.export_last.outputs.${output} || steps.export_again.outputs.${output} || steps.export_image.outputs.${output} }}`);
      }
    }
  }
});
