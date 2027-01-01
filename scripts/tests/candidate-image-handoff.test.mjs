import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import yaml from 'js-yaml';
import { buildPhase, transfer, verifyRecord, waitForImages } from '../wait-for-candidate-images.mjs';

const matrix = yaml.load(readFileSync('.github/workflows/e2e-fresh-install-tests.yaml', 'utf8')).jobs['build-images'].strategy.matrix.include;
function jobs() {
  return matrix.map(({ service, prebuild }) => ({
    name: 'browser / Candidate image (' + service + ')',
    conclusion: prebuild ? null : 'success',
    steps: [{ name: 'Build and export ' + service, status: 'in_progress' }],
  }));
}

test('shards start while servers publish only when every other image is ready', () => {
  const state = jobs();
  assert.equal(buildPhase(state, 'registry'), 'packaging');
  assert.equal(buildPhase(state, 'artifact'), 'building');
  for (const job of state) {
    assert.equal(buildPhase(state.filter(x => x !== job), 'registry'), 'building');
    const pending = state.map(x => x === job ? { ...job, conclusion: null, steps: [] } : x);
    assert.equal(buildPhase(pending, 'registry'), 'building');
    const failed = state.map(x => x === job ? { ...job, conclusion: 'failure' } : x);
    assert.throws(() => buildPhase(failed, 'registry'), /build failure/);
  }
  assert.throws(() => buildPhase([...state, state[0]], 'registry'), /Duplicate/);
});

test('standalone workflows and uneven editions wait for complete archives', () => {
  const state = jobs().map(job => ({ ...job, name: job.name.split(' / ')[1] }));
  const [first, second] = state.filter(job => !job.conclusion);
  first.conclusion = 'success';
  second.steps[0] = { ...second.steps[0], status: 'completed', conclusion: 'success' };
  assert.equal(buildPhase(state, 'registry'), 'packaging');
  assert.equal(buildPhase(state, 'artifact'), 'building');
  second.conclusion = 'success';
  for (const transport of ['registry', 'artifact']) assert.equal(buildPhase(state, transport), 'complete');
});

test('one exporting edition can overlap the other compilation without releasing a partial matrix', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  for (const swap of [false, true]) {
    const state = jobs();
    const [first, second] = state.filter(job => !job.conclusion);
    const [fast, slow] = swap ? [first, second] : [second, first];
    const compile = { name: 'Build the production application on the runner', status: 'in_progress',
      started_at: new Date(now - 720_000).toISOString() };
    slow.steps = [compile];
    assert.equal(buildPhase(state, 'registry', now - 1), 'building');
    assert.equal(buildPhase(state, 'registry', now), 'packaging');
    assert.equal(buildPhase(state, 'artifact', now), 'building');
    fast.steps = [compile];
    assert.equal(buildPhase(state, 'registry', now), 'building');
    fast.conclusion = 'success';
    assert.equal(buildPhase(state, 'registry', now), 'packaging');
    compile.started_at = null;
    assert.equal(buildPhase(state, 'registry', now), 'building');
    slow.conclusion = 'failure';
    assert.throws(() => buildPhase(state, 'registry', now), /build failure/);
  }
});

test('late server records require the exact archive, edition, run, attempt and revision', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'image-handoff-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { RUNNER_TEMP: cwd, GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };
  const record = { kind: 'docker-registry-build', service: 'server-ee', revision: env.GITHUB_SHA, build: { runId: '123', attempt: 1 } };
  function archive(data) {
    writeFileSync(join(cwd, 'server-ee-build.json'), JSON.stringify(data));
    const bytes = execFileSync('zip', ['-q', '-', 'server-ee-build.json'], { cwd });
    return [bytes, 'sha256:' + createHash('sha256').update(bytes).digest('hex')];
  }
  const [bytes, digest] = archive(record);
  assert.deepEqual(verifyRecord(bytes, digest, 'server-ee', env), record);
  assert.throws(() => verifyRecord(Buffer.concat([bytes, Buffer.of(1)]), digest, 'server-ee', env), /digest mismatch/);
  for (const change of [{ service: 'server' }, { kind: 'docker-archive-build' }, { revision: 'b'.repeat(40) },
    { build: { runId: '456', attempt: 1 } }, { build: { runId: '123', attempt: 2 } }]) {
    assert.throws(() => verifyRecord(...archive({ ...record, ...change }), 'server-ee', env), /Wrong candidate/);
  }
});

test('transient metadata, archive and registry errors retry the same request', async () => {
  const image = 'ghcr.io/test/e2e-server@sha256:' + 'a'.repeat(64);
  for (const [command, args, message] of [
    ['gh', ['api', 'repos/test/app/actions/runs/123/artifacts?name=fresh-install-build-record-server-ee'], 'unexpected end of JSON input'],
    ['gh', ['api', '--paginate', '--slurp', 'repos/test/app/actions/runs/123/attempts/1/jobs?per_page=100'], 'unexpected end of JSON input'],
    ['gh', ['api', 'repos/test/app/actions/artifacts/123/zip'], 'gh: Not Found (HTTP 404)'],
    ['docker', ['pull', '--quiet', image], 'context deadline exceeded (Client.Timeout exceeded while awaiting headers)'],
  ]) {
    const calls = [], delays = [];
    const bytes = Buffer.from([0, 1, 255]);
    const result = await transfer(command, args, (program, argv, options) => {
      calls.push([program, ...argv]);
      if (calls.length === 1) {
        // Reproduce the real execFileSync error shape, including piped stderr.
        return execFileSync(process.execPath, ['-e', 'console.error(process.argv[1]); process.exit(1)', message], options);
      }
      return bytes;
    }, ms => delays.push(ms));
    assert.deepEqual(calls, [[command, ...args], [command, ...args]]);
    assert.deepEqual(delays, [2000]);
    assert.deepEqual(result, bytes);
  }
});

test('image transfers bound persistent outages and reject permanent errors immediately', async () => {
  for (const [command, path, stderr, attempts] of [
    ['gh', 'actions/artifacts/123/zip', 'gh: Not Found (HTTP 404)', 4],
    ['gh', 'actions/runs/123/jobs', 'gh: Not Found (HTTP 404)', 1],
    ['gh', 'actions/artifacts/123/zip', 'gh: Forbidden (HTTP 403)', 1],
    ['gh', 'actions/runs/123/artifacts?name=server', 'unexpected end of JSON input', 4],
    ['gh', 'actions/artifacts/123/zip', 'unexpected end of JSON input', 1],
    ['docker', 'image', 'unexpected end of JSON input', 1],
    ['docker', 'image', 'manifest unknown', 1],
    ['docker', 'image', 'payload digest mismatch', 1],
    ['docker', 'image', 'connection reset by peer', 4],
  ]) {
    const failure = Object.assign(new Error(stderr), { status: 1, stderr: Buffer.from(stderr) });
    let count = 0;
    await assert.rejects(transfer(command, [path], () => { count++; throw failure; }, () => {}), failure);
    assert.equal(count, attempts);
  }
});

// A fake clock: waiting only moves the time forward.
async function shardWait(t, { failedAt = Infinity, recordAt = Infinity, lookup } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'image-wait-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { RUNNER_TEMP: cwd, BUILD_RECORD_DIRECTORY: cwd, GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };
  writeFileSync(join(cwd, 'server-ee-build.json'), JSON.stringify({ kind: 'docker-registry-build', service: 'server-ee',
    revision: env.GITHUB_SHA, build: { runId: '123', attempt: 1 } }));
  const bytes = execFileSync('zip', ['-q', '-', 'server-ee-build.json'], { cwd });
  rmSync(join(cwd, 'server-ee-build.json'));
  let clock = 0, jobLookups = 0, error;
  const request = async path => {
    if (path.endsWith('/zip')) return bytes;
    if (path.includes('/artifacts?')) {
      return JSON.stringify({ artifacts: clock < recordAt ? [] : [{ id: 1, name: 'fresh-install-build-record-server-ee', expired: false,
        digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }] });
    }
    jobLookups++;
    if (lookup) return lookup();
    return JSON.stringify([{ jobs: jobs().map(job => clock >= failedAt && job.name.includes('(server-ee)') ? { ...job, conclusion: 'failure' } : job) }]);
  };
  await waitForImages('server-ee', { env, request, now: () => clock, wait: async ms => { clock += ms; } }).catch(e => { error = e; });
  return { minutes: clock / 60000, jobLookups, error };
}

test('a shard outwaits a slow server image and stops soon after its builder fails', async t => {
  const slow = await shardWait(t, { recordAt: 30 * 60000 });
  assert.equal(slow.error, undefined);
  assert.ok(slow.minutes >= 30 && slow.minutes < 32);

  const failed = await shardWait(t, { failedAt: 12 * 60000 });
  assert.match(failed.error.message, /server-ee build failure/);
  assert.ok(failed.minutes < 18, `stopped after ${failed.minutes} minutes`);

  for (const lookup of [undefined, () => { throw new Error('HTTP 502'); }]) {
    const stuck = await shardWait(t, { lookup });
    assert.match(stuck.error.message, /Timed out waiting for server-ee/);
    assert.ok(stuck.minutes >= 35 && stuck.minutes < 36);
    assert.ok(stuck.jobLookups <= 5);
  }
});
