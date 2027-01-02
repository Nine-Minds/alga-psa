import { test } from 'node:test';
import { testCounts } from '../record-test-metrics.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../', import.meta.url));
test('actual integration runner partitions, executes and rejects missing or stale shard evidence', { timeout: 120_000 }, t => {
  const root = mkdtempSync(path.join(tmpdir(), 'alga-integration-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  for (const file of ['scripts/run-tier1-integration.mjs', 'scripts/verify-integration-shards.mjs',
    'scripts/lib/integration-selection.mjs', 'scripts/lib/test-discovery.mjs', 'scripts/lib/test-execution-evidence.mjs',
    'scripts/lib/test-revision.mjs', 'scripts/lib/test-sharding.mjs',
    'scripts/lib/flaky-policy.mjs', 'scripts/lib/vitest-flaky-reporter.mjs', 'scripts/lib/flaky-error.mjs',
    'scripts/lib/vitest-progress-reporter.mjs', 'scripts/lib/server-unit-durations.mjs', 'scripts/lib/jev-enforcement.mjs']) {
    write(file, readFileSync(path.join(source, file), 'utf8'));
  }
  write('.gitignore', 'node_modules\ntest-results/\nserver/test-results-integration.json\n');
  write('server/vitest.config.mjs', `export default ${JSON.stringify({ test: { globals: true, include: ['src/test/integration/**/*.test.ts'], exclude: ['**/*.citus.integration.test.ts'], fileParallelism: false, maxWorkers: 1 } })};`);
  const files = ['billing/invoices/invoiceDueDate.test.ts', 'billing/invoices/manualInvoice.test.ts',
    'billing/tax/taxRoundingBehavior.test.ts', 'billing/credits/creditApplication.test.ts', 'extra.test.ts'];
  for (const file of files) write(`server/src/test/integration/${file}`, "test('observes the result', () => expect(2 + 3).toBe(5));\n");
  write('server/src/test/integration/emailOAuthGrants.citus.integration.test.ts', "test('belongs to the Citus runtime lane', () => expect(1).toBe(1));\n");
  write('server/src/amount.ts', 'export const amount = () => 5;\n');
  write('server/src/test/integration/extra.test.ts', "import { amount } from '../../amount'; test('observes affected behavior', () => expect(amount()).toBeGreaterThan(0));\n");
  // This is collected by the same directory and affected-import filters, but
  // needs the workspace DB runner's environment and schema bootstrap.
  write('server/src/test/integration/authorization/fixture.db.test.ts', `
    import { amount } from '../../../amount';
    beforeAll(() => { throw new Error('Workspace DB setup must not run in an integration shard'); });
    test('uses the workspace database', () => expect(amount()).toBeGreaterThan(0));
  `);
  write('server/src/test/integration/tier1.manifest.json', JSON.stringify({ paths: ['src/test/integration/billing/invoices/invoiceDueDate.test.ts'] }));
  symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'CI fixture');
  git('add', '.'); git('commit', '-qm', 'fixture');
  const run = (script, index = 1, mode = 'full', total = 3, base = '', overrides = {}) => spawnSync(process.execPath, [path.join(root, 'scripts', script)], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
    // GITHUB_EVENT_NAME drives the retry-only-pass policy, so it is pinned here
    // rather than inherited from whatever run executes this test.
    env: { ...process.env, CI: '1', TIER1_BASE_SHA: base, GITHUB_SHA: git('rev-parse', 'HEAD').trim(), GITHUB_EVENT_NAME: 'pull_request', GITHUB_HEAD_REF: 'feature/flakes', GITHUB_REF_NAME: '', INTEGRATION_FULL: String(mode === 'full'), INTEGRATION_JOB_RESULT: 'success', INTEGRATION_SELECTION_RESULT: 'success', INTEGRATION_EVENT: 'pull_request', INTEGRATION_SHARD_INDEX: String(index), INTEGRATION_SHARD_TOTAL: String(total), ...overrides },
  });
  const read = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  for (const index of [1, 2, 3]) {
    const result = run('run-tier1-integration.mjs', index);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const evidence = read('test-results/integration/evidence.json');
    assert.equal(evidence.status, 'passed');
    assert.equal(evidence.workingTreeDirty, false);
    assert.ok(!evidence.expectedFiles.includes('server/src/test/integration/emailOAuthGrants.citus.integration.test.ts'));
    assert.equal(evidence.expectedFiles.length, index === 3 ? 1 : 2);
    cpSync(path.join(root, 'test-results/integration'), path.join(root, `test-results/integration-shards/server-integration-shard-${index}`), { recursive: true });
  }
  let combined = run('verify-integration-shards.mjs');
  assert.equal(combined.status, 0, combined.stdout + combined.stderr);
  assert.equal(read('test-results/integration-aggregate/aggregate.json').counts.passed, 5);
  assert.equal(run('verify-integration-shards.mjs', 1, 'full', 3, '', { INTEGRATION_EVENT: 'schedule', INTEGRATION_SELECTION_RESULT: 'skipped' }).status, 0);

  const metrics = () => testCounts(read('test-results/integration-aggregate/results.json'), read('test-results/integration-aggregate/aggregate.json'), git('rev-parse', 'HEAD').trim());
  assert.equal(metrics().runStatus, 'complete');
  assert.equal(metrics().passed, 5);
  assert.equal(metrics().passPct, 100);
  const duplicateDirectory = path.join(root, 'test-results/integration-shards/unexpected-shard');
  mkdirSync(duplicateDirectory);
  assert.equal(run('verify-integration-shards.mjs').status, 1);
  assert.equal(metrics().runStatus, 'partial');
  assert.equal(metrics().passPct, '');
  rmSync(duplicateDirectory, { recursive: true });
  const reportFile = 'test-results/integration-shards/server-integration-shard-1/results.json';
  const originalReport = read(reportFile);
  write(reportFile, JSON.stringify({ ...originalReport, testResults: [] }));
  assert.equal(run('verify-integration-shards.mjs').status, 1);
  write(reportFile, JSON.stringify(originalReport));
  const last = 'test-results/integration-shards/server-integration-shard-3/evidence.json';
  const original = read(last);
  write(last, JSON.stringify({ ...original, revision: 'stale' }));
  assert.equal(run('verify-integration-shards.mjs').status, 1);
  write(last, JSON.stringify({ ...original, source: { ...original.source, after: { ...original.source.after, changes: [{ file: 'changed.ts' }] } } }));
  assert.equal(run('verify-integration-shards.mjs').status, 1);
  write(last, JSON.stringify(original));
  assert.equal(run('verify-integration-shards.mjs').status, 0);
  rmSync(path.join(root, 'test-results/integration-shards/server-integration-shard-3'), { recursive: true });
  assert.equal(run('verify-integration-shards.mjs').status, 1);
  // A valid, passing floor-only report cannot conceal an affected suite.
  const base = git('rev-parse', 'HEAD').trim();
  write('server/src/amount.ts', 'export const amount = () => 6;\n');
  git('add', '.'); git('commit', '-qm', 'change runtime dependency');
  const head = git('rev-parse', 'HEAD').trim();
  rmSync(path.join(root, 'test-results/integration-shards'), { recursive: true });
  const archive = () => {
    rmSync(path.join(root, 'test-results/integration-shards'), { recursive: true, force: true });
    cpSync(path.join(root, 'test-results/integration'), path.join(root, 'test-results/integration-shards/server-integration-shard-1'), { recursive: true });
  };
  const floorOnly = run('run-tier1-integration.mjs', 1, 'selected', 1, head);
  assert.equal(floorOnly.status, 0, floorOnly.stdout + floorOnly.stderr);
  archive();
  assert.equal(run('verify-integration-shards.mjs', 1, 'selected', 1, head).status, 0);
  const omitted = run('verify-integration-shards.mjs', 1, 'selected', 1, base);
  assert.equal(omitted.status, 1);
  assert.match(omitted.stderr, /Missing mandatory integration file: server\/src\/test\/integration\/extra.test.ts/);
  assert.equal(run('verify-integration-shards.mjs', 1, 'selected', 1, 'missing-base').status, 1);
  const affected = run('run-tier1-integration.mjs', 1, 'selected', 1, base);
  assert.equal(affected.status, 0, affected.stdout + affected.stderr);
  archive();
  const verifiedAffected = run('verify-integration-shards.mjs', 1, 'selected', 1, base);
  assert.equal(verifiedAffected.status, 0, verifiedAffected.stdout + verifiedAffected.stderr);
  assert.equal(read('test-results/integration-aggregate/aggregate.json').counts.passed, 2);
  const unsharded = read('test-results/integration-aggregate/aggregate.json');
  const saved = path.join(root, 'test-results/one-worker');
  cpSync(path.join(root, 'test-results/integration'), saved, { recursive: true });
  rmSync(path.join(root, 'test-results/integration-shards'), { recursive: true });
  for (const index of [1, 2]) {
    const split = run('run-tier1-integration.mjs', index, 'selected', 2, base);
    assert.equal(split.status, 0, split.stdout + split.stderr);
    cpSync(path.join(root, 'test-results/integration'), path.join(root, `test-results/integration-shards/server-integration-shard-${index}`), { recursive: true });
    if (index === 1) assert.equal(run('verify-integration-shards.mjs', 1, 'selected', 2, base).status, 1);
  }
  const joined = run('verify-integration-shards.mjs', 1, 'selected', 2, base);
  assert.equal(joined.status, 0, joined.stdout + joined.stderr);
  const rejoined = read('test-results/integration-aggregate/aggregate.json');
  for (const key of ['expectedFiles', 'executedFiles', 'expectedTests', 'executedTests', 'counts']) {
    const canonical = value => Array.isArray(value) ? value.map(item => JSON.stringify(item)).sort() : value;
    assert.deepEqual(canonical(rejoined[key]), canonical(unsharded[key]), key);
  }
  assert.equal(run('verify-integration-shards.mjs', 1, 'selected', 1, base).status, 1);
  // Restore the independently verified one-worker evidence for the graph failure below.
  rmSync(path.join(root, 'test-results/integration-shards'), { recursive: true });
  cpSync(saved, path.join(root, 'test-results/integration-shards/server-integration-shard-1'), { recursive: true });
  unlinkSync(path.join(root, 'node_modules'));
  const unavailableGraph = run('verify-integration-shards.mjs', 1, 'selected', 1, base);
  assert.equal(unavailableGraph.status, 1);
  assert.match(unavailableGraph.stderr, /Independent affected collection unavailable/);
  assert.match(unavailableGraph.stderr, /Missing mandatory integration file/);
  rmSync(path.join(root, 'test-results/integration-shards'), { recursive: true });
  write('docs/testing.md', 'Documentation-only change.\n');
  git('add', '.'); git('commit', '-qm', 'document testing');
  const skipped = { INTEGRATION_JOB_RESULT: 'skipped' };
  const unnecessary = run('verify-integration-shards.mjs', 1, 'selected', 1, head, skipped);
  assert.equal(unnecessary.status, 0, unnecessary.stderr);
  assert.equal(read('test-results/integration-aggregate/aggregate.json').status, 'not-applicable');
  assert.equal(read('test-results/integration-aggregate/results.json').executionCompleteness, 'not-applicable');
  for (const selection of ['failure', 'cancelled', 'skipped', '']) {
    const rejected = run('verify-integration-shards.mjs', 1, 'selected', 1, head,
      { ...skipped, INTEGRATION_SELECTION_RESULT: selection });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /Integration change selection did not succeed/);
  }
  assert.equal(run('verify-integration-shards.mjs', 1, 'selected', 1, base, skipped).status, 1);
  assert.equal(run('verify-integration-shards.mjs', 1, 'selected', 1, 'missing-base', skipped).status, 1);

  // The runner owns --retry=1 and the flaky reporter, so a fail-then-pass is
  // recorded instead of vanishing into a rerun. The affected-collection check
  // above removed the runner's node_modules; restore it to execute again.
  symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  const marker = JSON.stringify(path.join(root, 'test-results/integration-marker'));
  write('server/src/test/integration/recovers.test.ts', [
    "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "test('recovers on retry', () => {",
    `  if (!existsSync(${marker})) {`,
    `    mkdirSync(path.dirname(${marker}), { recursive: true });`,
    `    writeFileSync(${marker}, 'attempted');`,
    "    throw new Error('deliberate first-attempt failure');",
    '  }',
    '  expect(2 + 3).toBe(5);',
    '});',
  ].join('\n') + '\n');
  git('add', '.'); git('commit', '-qm', 'add a deliberately flaky integration suite');
  const flakyId = 'src/test/integration/recovers.test.ts > recovers on retry';
  const onPullRequest = run('run-tier1-integration.mjs', 1, 'full', 1);
  assert.equal(onPullRequest.status, 0, onPullRequest.stdout + onPullRequest.stderr);
  assert.match(onPullRequest.stderr, new RegExp(`::warning::Flaky test passed only on retry: ${flakyId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const document = read('test-results/integration/flaky-tests.json');
  assert.deepEqual([document.suite, document.job, document.eventName, document.branch],
    ['integration', 'integration shard 1/1', 'pull_request', 'feature/flakes']);
  assert.deepEqual(document.tests.map(entry => entry.testId), [flakyId]);
  // Only a shard that retried fills the upload directory the weekly report reads.
  assert.deepEqual(read('test-results/integration-flaky/flaky-tests.json'), document);

  // The same flake on a push to main fails the lane's execution verification.
  rmSync(path.join(root, 'test-results/integration-marker'));
  const onPush = run('run-tier1-integration.mjs', 1, 'full', 1, '',
    { GITHUB_EVENT_NAME: 'push', GITHUB_HEAD_REF: '', GITHUB_REF_NAME: 'main' });
  assert.equal(onPush.status, 1, onPush.stdout);
  const pushEvidence = read('test-results/integration/evidence.json');
  assert.equal(pushEvidence.status, 'failed');
  // The policy line carries the first attempt's error after the test id.
  assert.ok(pushEvidence.failures.some(failure => failure.startsWith(`retry-only pass on push run: ${flakyId}`)), pushEvidence.failures.join('\n'));
  assert.equal(read('test-results/integration/flaky-tests.json').eventName, 'push');

  // Nothing retried: the journal stays beside the evidence and nothing publishes.
  const stable = run('run-tier1-integration.mjs', 1, 'full', 1);
  assert.equal(stable.status, 0, stable.stdout + stable.stderr);
  assert.deepEqual(read('test-results/integration/flaky-tests.json').tests, []);
  assert.equal(existsSync(path.join(root, 'test-results/integration-flaky')), false);
});
