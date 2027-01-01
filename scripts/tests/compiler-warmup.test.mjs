import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { releaseCheck } from '../wait-for-candidate-images.mjs';

const serviceNames = ['server', 'server-ee', 'algasim', 'setup', 'email-service', 'email-service-ee', 'workflow-worker',
  'temporal-worker', 'hocuspocus', 'redis', 'pgbouncer'];
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const start = Date.parse('2026-12-16T10:00:00Z');
const at = offset => new Date(start + offset).toISOString();
const env = { IMAGE_TRANSPORT: 'registry', GITHUB_SHA: 'a'.repeat(40), CANDIDATE_HEAD: 'b'.repeat(40),
  GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };

function setup(t, change = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'warm-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const responses = new Map();
  const jobs = serviceNames.map((service, i) => {
    const job = { name: 'Candidate image (' + service + ')', run_id: 123, run_attempt: 1,
      head_sha: env.CANDIDATE_HEAD, conclusion: 'success' };
    if (i > 1) return job;
    job.conclusion = null;
    job.steps = [
      { name: 'Build the production application on the runner', started_at: at(0), conclusion: 'success' },
      { name: 'Record local runtime dependency export', started_at: at(150000), completed_at: at(151000), conclusion: 'success' },
      { name: 'Await production compiler exit', status: 'in_progress' },
    ];
    const name = 'runtime-dependencies-' + service + '-1';
    const receipt = { kind: 'local-runtime-dependencies', start, finished: start + 150000,
      id: { run: '123', revision: env.GITHUB_SHA, attempt: '1', service, edition: i ? 'enterprise' : 'community' },
      manifest: digest('manifest'), config: digest('config') };
    if (i === 1) change(receipt);
    writeFileSync(join(dir, 'warm.json'), JSON.stringify(receipt));
    const bytes = execFileSync('zip', ['-q', '-', 'warm.json'], { cwd: dir });
    const artifact = { name, id: i + 1, size_in_bytes: bytes.length, digest: digest(bytes), expired: false,
      workflow_run: { id: 123, head_sha: env.CANDIDATE_HEAD }, created_at: at(150000) };
    responses.set('runs/123/artifacts?name=' + name, { total_count: 1, artifacts: [artifact] });
    responses.set('artifacts/' + artifact.id + '/zip', bytes);
    return job;
  });
  const options = { ...env, RUNNER_TEMP: dir };
  const check = releaseCheck(options, key => {
    requests.push(key);
    const item = responses.get(key);
    if (!item) throw new Error('Unavailable');
    return Buffer.isBuffer(item) ? item : JSON.stringify(item);
  });
  return { check, jobs, options, requests, responses };
}

test('two matching receipts permit preparation only for a complete registry matrix on attempt one', async t => {
  const { check, jobs, options, requests } = setup(t);
  const now = start + 540000;
  assert.equal(await check(jobs, now - 1), 'building');
  for (const job of jobs) assert.equal(await check(jobs.filter(other => other !== job), now), 'building');
  for (const [field, value] of [['IMAGE_TRANSPORT', 'artifact'], ['GITHUB_RUN_ATTEMPT', '2'], ['CANDIDATE_HEAD', env.GITHUB_SHA]]) {
    options[field] = value;
    assert.equal(await check(jobs, now), 'building');
    options[field] = env[field];
  }
  const upload = jobs[0].steps[1];
  upload.conclusion = 'failure';
  assert.equal(await check(jobs, now), 'building');
  upload.conclusion = 'success';
  jobs[3].conclusion = null;
  assert.equal(await check(jobs, now), 'building');
  jobs[3].conclusion = 'success';
  assert.equal(requests.length, 0);
  assert.equal(await check(jobs, now), 'warming');
  assert.equal(requests.length, 4);
  jobs[0].conclusion = 'failure';
  await assert.rejects(check(jobs, now), /build failure/);
});

test('inconclusive receipts defer to packaging, without polling the hint again', async t => {
  for (const change of [
    r => { r.id.revision = env.CANDIDATE_HEAD; }, r => { r.id.service = 'server'; },
    r => { r.id.run = '999'; }, r => { r.id.attempt = '2'; }, r => { r.id.edition = 'community'; },
    r => { r.start += 1000; }, r => { r.finished = start; }, r => { r.config = null; },
    r => { r.manifest = 'broken'; }, r => { r.kind = 'docker-registry-build'; },
  ]) {
    const { check, jobs, requests } = setup(t, change);
    assert.equal(await check(jobs, start + 540000), 'building');
    assert.equal(requests.length, 4);
    assert.equal(await check(jobs, start + 700000), 'building');
    jobs[0].conclusion = 'success';
    assert.equal(await check(jobs, start + 720000), 'packaging');
    assert.equal(requests.length, 4);
  }
  for (const change of [
    (a, list) => { list.total_count = 2; list.artifacts.push(a); },
    a => { a.digest = digest('wrong'); }, a => { a.expired = true; },
    a => { a.workflow_run.head_sha = env.GITHUB_SHA; }, a => { a.workflow_run.id++; },
    a => { a.created_at = at(0); }, a => { a.size_in_bytes = 99999; }, a => { a.id = 99; },
  ]) {
    const { check, jobs, responses } = setup(t);
    const list = responses.get('runs/123/artifacts?name=runtime-dependencies-server-1');
    change(list.artifacts[0], list);
    assert.equal(await check(jobs, start + 540000), 'building');
  }
});

test('the compiler must exit successfully even when an earlier export finished', async t => {
  const script = resolve('.github/ci/server-compiler.mjs');
  for (const [command, success] of [['exit 0', true], ['exit 4', false], ['kill -TERM $$', false], ['lost', false]]) {
    const cwd = mkdtempSync(join(tmpdir(), 'compiler-test-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, 'scripts'));
    const dir = join(cwd, 'server-compiler');
    writeFileSync(join(cwd, 'scripts/build-production-server.sh'), '#!/bin/bash\nwhile [[ ! -e go ]]; do sleep .05; done\n' + command + '\n', { mode: 0o755 });
    const run = (op, extra) => {
      const result = spawnSync(process.execPath, [script, op], { cwd, timeout: 8000,
        env: { ...process.env, ...env, RUNNER_TEMP: cwd, EDITION_NAME: 'enterprise', ...extra } });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result.status;
    };
    assert.equal(run('start'), 0);
    try {
      const file = join(dir, 'metadata.json');
      writeFileSync(file, '{}');
      assert.notEqual(run('receipt'), 0);
      writeFileSync(file, JSON.stringify({ 'containerimage.digest': digest('image'), 'containerimage.config.digest': digest('config') }));
      assert.equal(run('receipt'), 0);
      assert.equal(JSON.parse(readFileSync(join(dir, 'warm.json'))).id.service, 'server-ee');
      assert.notEqual(run('join', { GITHUB_RUN_ID: '124' }), 0);
      if (command === 'lost') process.kill(JSON.parse(readFileSync(join(dir, 'started'))).pid, 'SIGKILL');
    } finally {
      writeFileSync(join(cwd, 'go'), '');
    }
    assert.equal(run('join') === 0, success);
  }
});
