import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { verifyRepositoryInventory, vitestInventoryArtifacts } from '../lib/repository-inventory-artifacts.mjs';
import { hasCurrentManualRunnerReview } from '../lib/vitest-inventory-collection.mjs';

test('same-revision artifact inventory covers every lane and rejects stale, missing, empty and orphaned inputs', t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'repository-inventory-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'artifacts'), revision = 'a'.repeat(40);
  const source = { before: { revision, dirty: false, changes: [] }, after: { revision, dirty: false, changes: [] } };
  const candidates = [];
  const write = (file, value) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
  const add = file => { candidates.push(file); write(path.join(root, file), {}); return file; };
  for (const descriptor of vitestInventoryArtifacts(revision)) {
    const directory = path.join(input, descriptor.directory), file = add(`${descriptor.runner}.test.js`);
    write(path.join(directory, 'collected.json'), [{ file: path.join(root, file) }]);
    write(path.join(directory, 'collected-tests.json'), [{ file: path.join(root, file), name: 'registered case' }]);
    write(path.join(directory, 'evidence.json'), { source });
    if (descriptor.runner === 'mobile') for (const phase of ['before', 'after']) write(path.join(directory, `source-${phase}.json`), source[phase]);
  }
  const nodeFile = add('node.test.mjs');
  writeFileSync(path.join(root, nodeFile), 'import test from "node:test"; test("actual registration", () => {});');
  const reporter = fileURLToPath(new URL('../lib/node-test-reporter.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, nodeFile], {
    cwd: root, encoding: 'utf8', timeout: 10000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.equal(run.status, 0, run.stderr);
  for (const artifact of ['node-tooling', 'appliance-node']) {
    const directory = path.join(input, `${artifact}-${revision}`);
    write(path.join(directory, 'evidence.json'), { source, sourceRoot: root, revision, suite: artifact, status: 'passed', expectedFiles: [nodeFile] });
    writeFileSync(path.join(directory, 'events.jsonl'), run.stdout);
  }
  const browserDir = path.join(input, `browser-discovery-${revision}`);
  write(path.join(browserDir, 'evidence.json'), { sourceBefore: source.before, sourceAfter: source.after,
    sourceRoot: root, status: 'passed', executionVerified: false });
  for (const runner of ['teams-development', 'supported-upgrade', 'server-legacy', 'enterprise-legacy', 'enterprise-deploy', 'production-community', 'production-enterprise']) {
    const file = add(`${runner}.spec.js`);
    write(path.join(browserDir, `${runner}.json`), { config: { rootDir: root }, errors: [], suites: [{ file, specs: [{ file,
      title: 'collected browser case', tests: [{ projectId: 'fixture', projectName: 'fixture', expectedStatus: 'passed', results: [] }] }] }] });
  }
  const manualDir = path.join(input, 'manual-test-inventory'), manualFile = add('manual.test.js');
  write(path.join(manualDir, 'evidence.json'), { source, sourceRoot: root, status: 'passed', executionVerified: false });
  write(path.join(manualDir, 'manual', 'collected.json'), [manualFile]);
  write(path.join(manualDir, 'manual', 'collected-tests.json'), [{ file: manualFile, name: 'manual case' }]);
  const manualRunners = [{ runner: 'manual', mandatory: false, owner: 'Fixture owner', runtime: 'Manual',
    reason: 'Reviewed fixture', issue: 'fixture-1', expires: '2999-01-01' }];
  const args = { root, revision, input, candidates, manualRunners, exclusions: [] };
  const check = () => verifyRepositoryInventory(args);
  const valid = check();
  assert.equal(valid.status, 'passed', valid.failures.join('\n'));
  assert.equal(valid.executionVerified, false);
  assert.equal(valid.tests.length, candidates.length);
  assert.equal(valid.runners.find(r => r.runner === 'manual').mandatory, false);
  assert.equal(valid.runners.find(r => r.runner === 'citus-runtime').mandatory, true);
  add('worker.test.ts');
  args.delegations = [{ file: 'worker.test.ts', parent: 'integration-1.test.js', reason: 'The parent runs this worker in fresh processes.' }];
  const delegated = check();
  assert.equal(delegated.status, 'passed', delegated.failures.join('\n'));
  assert.deepEqual(delegated.tests.find(row => row.file === 'worker.test.ts'), {
    file: 'worker.test.ts', runners: ['integration-1'], exclusion: null, delegatedBy: 'integration-1.test.js',
  });
  assert.equal(verifyRepositoryInventory({ ...args, candidates: [...candidates, 'new.test.js'] }).status, 'failed');
  const unitDir = path.join(input, vitestInventoryArtifacts(revision)[0].directory);
  const extra = add('discovered-only.test.ts');
  write(path.join(unitDir, 'evidence.json'), { source, selection: { mode: 'impact', inventorySize: 2 } });
  write(path.join(unitDir, 'collected-all.json'), ['server-unit.test.js', extra]);
  assert.equal(check().status, 'passed', JSON.stringify(check().failures));
  write(path.join(unitDir, 'collected-all.json'), [extra]);
  assert.equal(check().status, 'failed');
  candidates.pop();
  write(path.join(unitDir, 'evidence.json'), { source: { ...source, before: { ...source.before, revision: 'b'.repeat(40) } } });
  assert.ok(check().failures.some(f => f.includes('stale or dirty')));
  write(path.join(unitDir, 'evidence.json'), { source });
  write(path.join(unitDir, 'collected-tests.json'), []);
  assert.ok(check().failures.some(f => f.includes('Empty Vitest collection')));
  rmSync(path.join(unitDir, 'collected.json'));
  assert.ok(check().failures.some(f => f.includes('ENOENT')));
  manualRunners[0].expires = '2000-01-01';
  assert.ok(check().failures.some(f => f.includes('unexpired review')));
});

test('inventory verification accepts a manual review on its expiry day, matching collection', t => {
  // Manual collection accepted reviews expiring 2026-11-27 on that day, then
  // the inventory verifier rejected the same reviews with a stricter copy of the check.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'repository-inventory-expiry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'artifacts'), revision = 'c'.repeat(40);
  const source = { before: { revision, dirty: false, changes: [] }, after: { revision, dirty: false, changes: [] } };
  const write = (file, value) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
  const manualFile = 'manual.test.js';
  write(path.join(root, manualFile), {});
  const manualDir = path.join(input, 'manual-test-inventory');
  write(path.join(manualDir, 'evidence.json'), { source, sourceRoot: root, status: 'passed', executionVerified: false });
  write(path.join(manualDir, 'manual', 'collected.json'), [manualFile]);
  write(path.join(manualDir, 'manual', 'collected-tests.json'), [{ file: manualFile, name: 'manual case' }]);
  const runner = { runner: 'manual', mandatory: false, owner: 'Fixture owner', runtime: 'Manual',
    reason: 'Reviewed fixture', issue: 'fixture-1', expires: '2026-11-27' };
  const manualFailures = (now, expires = runner.expires) => verifyRepositoryInventory({ root, revision, input,
    candidates: [manualFile], manualRunners: [{ ...runner, expires }], exclusions: [], now })
    .failures.filter(f => f.startsWith('manual:'));
  const expiryDay = new Date('2026-11-27T20:35:48Z');

  assert.equal(hasCurrentManualRunnerReview(runner, expiryDay), true);
  assert.deepEqual(manualFailures(expiryDay), []);
  assert.deepEqual(manualFailures(new Date('2026-11-28T00:00:00Z')),
    ['manual: Manual suite requires an owned, unexpired review: manual']);
  assert.deepEqual(manualFailures(expiryDay, '2026-11-26'),
    ['manual: Manual suite requires an owned, unexpired review: manual']);
});
