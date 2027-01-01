import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mergeDatabaseShards } from '../merge-database-shards.mjs';
import { planTestPartition } from '../lib/test-sharding.mjs';
import { reconcileExecution } from '../lib/test-execution-evidence.mjs';
import { observeLane } from '../lib/regression-observation.mjs';
import { verifyWorkspaceDatabase } from '../verify-workspace-db-execution.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'db-partition-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const revision = 'a'.repeat(40), suite = 'workspace-db';
  const candidates = ['server/src/app/a.db.test.ts', 'server/src/app/b.db.test.ts'];
  const input = path.join(root, 'shards'), output = path.join(root, 'workspace-db-evidence');
  function seed(index, failed = false) {
    const { files: [file], selection } = planTestPartition(candidates, index + '/2');
    const collected = [file], collectedTests = [{ file, name: 'round trip' }];
    const status = failed ? 'failed' : 'passed';
    const report = { success: !failed, numTotalTests: 1,
      testResults: [{ name: file, status, assertionResults: [{ title: 'round trip', status }] }] };
    const evidence = reconcileExecution({ root, suite, revision, collected, collectedTests, report, exitCode: failed ? 1 : 0 });
    const source = { revision, dirty: false, changes: [] };
    Object.assign(evidence, { source: { before: source, after: source }, workingTreeDirty: false, selection });
    const dir = path.join(input, suite + '-shard-' + index);
    mkdirSync(dir, { recursive: true });
    const write = (name, value) => writeFileSync(path.join(dir, name + '.json'), JSON.stringify(value));
    write('evidence', evidence);
    write('collected', collected);
    write('collected-tests', collectedTests);
    write('results', report);
    const journal = [
      { event: 'initialized', revision, root: path.join(root, 'server') },
      { event: 'module-queued', timestamp: '2026-01-01T00:00:00Z' },
      { event: 'module-finished', timestamp: '2026-01-01T00:00:02Z' },
    ];
    writeFileSync(path.join(dir, 'progress.jsonl'), journal.map(event =>
      JSON.stringify({ ...event, runId: String(index), file: file.slice('server/'.length) })).join('\n'));
    return { write, evidence, report };
  }
  const merge = (jobResult = 'success') =>
    mergeDatabaseShards({ root, revision, candidates, suite, input, output, total: 2, jobResult });
  const verify = () => verifyWorkspaceDatabase({ root, revision, directory: output, candidates,
    changed: ['server/index.ts'], event: 'push', selectorResult: 'success', jobResult: 'success' });
  const observe = () => observeLane({ root, input: root, candidate: { revision }, lane: suite });
  return { seed, merge, verify, observe, candidates, output };
}

test('the independent database gate and shadow scorer see one complete run, including genuine failures', t => {
  const { seed, merge, verify, observe, candidates, output } = fixture(t);
  seed(1);
  assert.throws(() => merge(), /Missing/);
  seed(2);
  assert.equal(merge().status, 'passed');
  assert.equal(verify().status, 'passed');
  assert.deepEqual(observe().durations, Object.fromEntries(candidates.map(file => [file, 2000])));
  assert.equal(merge('failure').status, 'failed');
  assert.equal(verify().status, 'failed');
  seed(2, true);
  assert.equal(merge('failure').counts.failed, 1);
  assert.equal(verify().status, 'failed');
  assert.deepEqual([...observe().failed], [candidates[1]]);
  assert.equal(JSON.parse(readFileSync(path.join(output, 'results.json'))).success, false);
});

test('the merge rejects stale, filtered, dirty, duplicate or forged partition evidence', t => {
  const { seed, merge } = fixture(t);
  const first = seed(1);
  for (const change of [
    e => { e.revision = 'b'.repeat(40); },
    e => { e.source.after.dirty = true; },
    e => { e.selection.filters = ['focus']; },
    e => { e.selection.allFiles.pop(); },
    e => { e.selection.shard.index = 1; },
    e => { e.counts.passed++; },
  ]) {
    const { write, evidence } = seed(2);
    change(evidence);
    write('evidence', evidence);
    assert.throws(() => merge());
  }
  seed(2).write('results', first.report);
  assert.throws(() => merge(), /disagrees/);
  for (const invalid of ['0/2', '3/2', '', '2/2/3']) {
    assert.throws(() => planTestPartition(['a', 'b'], invalid));
  }
});
