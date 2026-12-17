import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { replay, summarize } from '../ci-benchmark.mjs';
import { boundedBuild, measureCapacity } from '../lib/compiler-capacity.mjs';
import { compareBuilds, inspectBuild } from '../lib/compiler-benchmark.mjs';

const stamp = seconds => new Date(seconds * 1000).toISOString();
const run = { id: 123, created_at: stamp(0), run_attempt: 1, head_sha: 'a'.repeat(40),
  event: 'push', conclusion: 'success', path: '.github/workflows/production-regression.yml' };
function job(name, start, end, steps = []) {
  return { name, run_id: run.id, run_attempt: 1, head_sha: run.head_sha, conclusion: 'success',
    started_at: stamp(start), completed_at: stamp(end), steps };
}
function timeline() {
  return [
    job('Production regression readiness', 1960, 2000),
    job('Repository test inventory', 1900, 1950),
    job('integration / Integration shard 1', 10, 1500, [job('Run Tier-1 integration subset', 200, 1490)]),
    job('integration / Integration execution complete', 1500, 1900, [
      job('Run actions/checkout@v4', 1500, 1560),
      job('Install tooling for independent affected collection', 1570, 1750),
    ]),
    job('unit / Server unit execution complete', 200, 1720),
    ...Array.from({ length: 11 }, (_, i) => job('browser / Production lane ' + i, 800, 1700 + i * 10,
      [job('Acquire and verify candidate images', 850, 1100)])),
    job('browser / Production browser (community)', 1800, 1840),
    job('browser / Production browser (enterprise)', 1800, 1850),
    job('browser / fresh-install-e2e', 1800, 1830),
    job('Compare integration and browser predictions', 1900, 2050),
  ];
}
const both = { browserSeconds: 240, overlapDiscovery: true };

test('overlap keeps the verification tail and cannot outrun another required gate', () => {
  const jobs = timeline();
  const result = options => replay(run, jobs, options).modeled;
  assert.equal(result({ ...both, overlapDiscovery: false }).savedSeconds, 0);
  assert.equal(result({ ...both, browserSeconds: 0 }).savedSeconds, 50);
  assert.deepEqual(result(both), { readinessSeconds: 1820, savedSeconds: 180, percent: 9 });
  const summary = summarize([{ run, jobs }], both);
  assert.equal(summary.medianReadinessSeconds, 2000);
  assert.equal(summary.modeledOverTenPercent, 0);
  assert.equal(summary.medianRunnerMinutes, jobs.reduce((sum, j) =>
    sum + (Date.parse(j.completed_at) - Date.parse(j.started_at)), 0) / 60000);
});

test('full matrix retains its verifier and ignores Tier-1 scheduling changes', () => {
  const jobs = timeline();
  jobs.splice(2, 1, ...[1, 2, 3, 4].map(index => job('integration / Integration shard ' + index, 10, 1500,
    [job('Run full integration suite', 200, 1450)])));
  const row = replay(run, jobs, both);
  assert.equal(row.suite, 'full');
  assert.equal(row.measured.verifierPreparationSeconds, 0);
  assert.equal(row.modeled.savedSeconds, 0);
});

test('reruns, duplicates, missing lanes and stale jobs cannot improve the sample', () => {
  const jobs = timeline();
  assert.throws(() => summarize([{ run, jobs }, { run, jobs }], both), /Duplicate/);
  assert.throws(() => replay({ ...run, run_attempt: 2 }, jobs, both), /first-attempt/);
  assert.throws(() => replay(run, jobs.filter(j => !j.name.endsWith('lane 5')), both), /11 production/);
  jobs[0].head_sha = 'b'.repeat(40);
  assert.throws(() => replay(run, jobs, both), /Mixed/);
});

test('compiler evidence requires a complete build and a fresh edit with matching logical routes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'compiler-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'server'));
  const save = (path, value) => writeFileSync(join(dir, path), JSON.stringify(value));
  save('BUILD_ID', 'build');
  save('server/pages-manifest.json', {});
  save('server/app-paths-manifest.json', { '/api/health/route': 'health.js' });
  save('next-server.js.nft.json', { files: ['server/health.js'] });
  save('next-minimal-server.js.nft.json', { files: ['server/health.js'] });
  assert.throws(() => inspectBuild(dir, 'new-version'), /Missing emitted route/);
  save('server/health.js', 'old-version');
  const observation = inspectBuild(dir, 'new-version');
  const trials = ['webpack', 'turbopack-cold', 'turbopack-warm', 'turbopack-edit'].map((name, i) => ({
    name, seconds: 10 - i, revision: run.head_sha, edition: 'enterprise', ...observation,
  }));
  assert.throws(() => compareBuilds(trials), /Unmatched/);
  save('server/health.js', 'new-version');
  Object.assign(trials[3], inspectBuild(dir, 'new-version'));
  assert.deepEqual(compareBuilds(trials), { coldDeltaSeconds: 1, warmDeltaSeconds: 1, editSeconds: 7 });
  save('server/app-paths-manifest.json', { '/api/health/route': 'health.js', '/extra/route': 'health.js' });
  Object.assign(trials[3], inspectBuild(dir, 'new-version'));
  assert.throws(() => compareBuilds(trials), /Unmatched/);
  save('next-server.js.nft.json', { files: [] });
  assert.throws(() => inspectBuild(dir, 'new-version'), /dependencies/);
});

test('Linux headroom accounts for available memory, swap and independent disk pressure', () => {
  const disk = { bsize: 4096, bavail: 2 ** 20 };
  const mem = 'MemAvailable:    1048576 kB\nSwapFree:   2097152 kB\n';
  assert.deepEqual(measureCapacity(mem, disk), { memoryMiB: 1024, swapMiB: 2048, diskMiB: 4096, low: false });
  assert.equal(measureCapacity(mem.replace('2097152', '0'), disk).low, true);
  assert.equal(measureCapacity(mem, { ...disk, bavail: 12 }).low, true);
  assert.throws(() => measureCapacity('', disk), /Missing MemAvailable/);
});

test('the experiment stops its candidate on pressure and propagates compiler failures', { timeout: 10000 }, async () => {
  const healthy = { low: false };
  const exhausted = { low: true };
  const run = (code, read) => boundedBuild(process.execPath, ['-e', code], {}, read);
  await assert.rejects(run('process.exit(0)', () => exhausted), /Insufficient capacity/);
  await assert.rejects(run('process.exit(7)', () => healthy), /failed: 7/);
  let samples = 0;
  await assert.rejects(run('setTimeout(() => {}, 5000)', () => ++samples === 1 ? healthy : exhausted),
    /preserve runner capacity/);
  assert.equal(samples, 2);
  assert.deepEqual(await run('process.exit(0)', () => healthy), [healthy]);
});
