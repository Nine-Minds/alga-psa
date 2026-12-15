import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import yaml from 'js-yaml';
import { buildPhase, verifyRecord } from '../wait-for-candidate-images.mjs';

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
