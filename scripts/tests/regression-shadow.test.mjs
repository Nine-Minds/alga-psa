import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fullReason, planLane, planRegression } from '../lib/regression-impact.mjs';
import { compareLane, observeLane, scoreRegression } from '../lib/regression-observation.mjs';
import { reconcileExecution } from '../lib/test-execution-evidence.mjs';
import { reconcilePlaywrightExecution } from '../lib/playwright-execution-evidence.mjs';

const candidate = { runId: '42', runAttempt: 1, revision: 'a'.repeat(40) };
const source = { before: { revision: candidate.revision, dirty: false }, after: { revision: candidate.revision, dirty: false } };

function temporary(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'regression-shadow-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, value) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return { root, write };
}

test('a real diff reaches DB consumers, Tier 1, browser product boundaries and edition-specific providers', t => {
  const { root, write } = temporary(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '.');
    git('-c', 'user.email=fixture@example.org', '-c', 'user.name=Fixture', 'commit', '-qm', 'Fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const service = 'packages/billing/src/tax.ts';
  const db = 'packages/other/tests/tax.db.test.ts';
  const integration = 'server/src/test/integration/';
  write(service, 'export const tax = 1');
  write(db, "import '../../billing/src/tax'");
  write(integration + 'tier1.manifest.json', { paths: ['src/test/integration/money'] });
  write(integration + 'money/floor.test.ts', '');
  for (let i = 0; i < 8; i++) write(integration + 'other' + i + '.test.ts', '');
  write('scripts/integration-durations.json', { schemaVersion: 1, durationsMs: {} });
  const weights = {};
  const journey = name => 'e2e-tests/tests/' + name + '.spec.ts';
  for (const name of ['login', 'tenant-identity', 'portal-identity', 'msp-access-redirects', 'invoice-generation',
    'invoice-designer-persistence', 'invoice-ticket-ownership', 'time-approval-invoice', 'usage-invoice-preview',
    'stripe-payment', 'qbo-export', 'xero-export', 'mail', 'other']) {
    weights[journey(name)] = 10;
    write(journey(name), '');
  }
  write('scripts/browser-provider-requirements.json', { editions: {
    community: { requirements: [] }, enterprise: { requirements: [{ identity: [journey('mail')] }] },
  } });
  write('e2e-tests/journey-weights.json', { editions: { community: weights, enterprise: weights } });
  const base = commit();
  write(service, 'export const tax = 2');
  const { lanes } = planRegression({ root, base, revision: commit() });
  assert.equal(lanes['workspace-db'].rows.find(row => row.test === db).distance, 1);
  assert.ok(lanes.integration.plans.budget5.includes(integration + 'money/floor.test.ts'));
  assert.ok(lanes.community.plans.budget5.includes(journey('invoice-generation')));
  assert.ok(!lanes.community.plans.budget5.includes(journey('mail')));
  assert.ok(lanes.enterprise.plans.budget5.includes(journey('mail')));
  assert.ok(!lanes.enterprise.plans.dependency.includes(journey('other')));
  write('server/migrations/new.cjs', '');
  const broad = planRegression({ root, base, revision: commit() });
  for (const lane of Object.values(broad.lanes)) assert.equal(lane.plans.budget5.length, lane.rows.length);
  assert.ok(fullReason('e2e-tests/harness/setup.mjs', true));
  assert.equal(fullReason('e2e-tests/harness/setup.mjs', false), undefined);
});

test('nested budgets keep mandatory tests and report misses separately from retry-only passes', () => {
  const tests = Array.from({ length: 100 }, (_, i) => 'test' + i);
  const plan = planLane({ tests, distances: new Map(tests.map(test => [test, 3])), changed: ['test99'],
    required: new Map([['test98', 'floor']]), durations: {}, fallback: null, minimum: 1 });
  let parent = tests;
  for (const files of Object.values(plan.plans)) {
    assert.ok(files.includes('test99') && files.includes('test98'));
    assert.ok(files.every(file => parent.includes(file)));
    parent = files;
  }
  const durations = Object.fromEntries(tests.map(test => [test, 5]));
  const observed = { failed: ['test80'], retried: ['test90'], durations };
  const { results } = compareLane(plan, observed);
  assert.equal(results.dependency.detected, true);
  assert.equal(results.budget20.selectedMs, 100);
  assert.deepEqual(results.budget5.missed, ['test80']);
  assert.deepEqual(results.budget5.missedRetries, ['test90']);
  delete durations.test90;
  assert.throws(() => compareLane(plan, observed), /Incomplete reference/);
});

function journal(root, file, revision = candidate.revision) {
  const relative = path.relative('server', file);
  return [
    { event: 'initialized', revision, root: path.join(root, 'server') },
    { event: 'module-queued', file: relative, timestamp: new Date(1) },
    { event: 'module-started', file: relative, timestamp: new Date(10) },
    { event: 'module-finished', file: relative, timestamp: new Date(62) },
  ].map(event => JSON.stringify({ ...event, runId: 'vitest' })).join('\n');
}

test('score only complete current references and isolate missing lanes', t => {
  const { root, write } = temporary(t);
  const file = 'packages/test/db.db.test.ts';
  const name = path.join(root, file);
  const collected = [{ file: name }], collectedTests = [{ file: name, name: 'assertion' }];
  const report = { success: false, numTotalTests: 1, testResults: [{ name, status: 'failed',
    startTime: 10, endTime: 50, assertionResults: [{ title: 'assertion', status: 'failed' }] }] };
  const evidence = reconcileExecution({ root, suite: 'workspace-db', revision: candidate.revision,
    collected, collectedTests, report, exitCode: 1 });
  const dir = 'workspace-db-evidence/';
  write(dir + 'evidence.json', { ...evidence, source, selection: { mode: 'full', filters: [] } });
  write(dir + 'results.json', report);
  write(dir + 'collected.json', collected);
  write(dir + 'collected-tests.json', collectedTests);
  write(dir + 'progress.jsonl', journal(root, file));
  const plan = { schemaVersion: 1, ...candidate, lanes: { 'workspace-db': { rows: [{ test: file }], plans: { dependency: [file] } } } };
  const score = () => scoreRegression({ plan, input: root, root, candidate });
  const { lanes } = score();
  assert.equal(lanes.integration.status, 'unmeasured');
  assert.deepEqual(lanes['workspace-db'].failed, [file]);
  assert.equal(lanes['workspace-db'].timing, 'vitest-worker');
  assert.equal(lanes['workspace-db'].results.dependency.selectedMs, 61);
  write(dir + 'progress.jsonl', journal(root, file, 'stale'));
  assert.match(score().lanes['workspace-db'].reason, /another candidate/);
  write(dir + 'progress.jsonl', journal(root, file).split('\n').slice(0, -1).join('\n'));
  assert.match(score().lanes['workspace-db'].reason, /Incomplete worker timings/);
  write(dir + 'progress.jsonl', journal(root, file));
  write(dir + 'collected-tests.json', []);
  assert.equal(score().lanes['workspace-db'].status, 'unmeasured');
  plan.runId = 'old';
  assert.throws(score, /Stale/);
});

test('Playwright aggregates nested attempts by file and rejects stale retry evidence', t => {
  const { root, write } = temporary(t);
  const edition = 'enterprise', suite = 'production-browser';
  const file = 'e2e-tests/tests/login.spec.ts';
  const result = { projectName: 'enterprise-chromium', projectId: 'enterprise-chromium', expectedStatus: 'passed',
    status: 'flaky', results: [{ status: 'failed', duration: 30, retry: 0 }, { status: 'passed', duration: 10, retry: 1 }] };
  const report = { config: { rootDir: path.join(root, 'e2e-tests/tests') }, errors: [],
    suites: [{ suites: [{ title: 'identity', specs: [{ file: 'login.spec.ts', title: 'login', tests: [result] }] }] }],
    stats: { expected: 0, flaky: 1, unexpected: 0, skipped: 0 } };
  const evidence = reconcilePlaywrightExecution({ collected: report, report, root, revision: candidate.revision, exitCode: 1 });
  const dir = 'fresh-install-playwright-enterprise/e2e-tests/execution-evidence/';
  write(dir + 'evidence.json', { ...evidence, edition, source, selection: { mode: 'full', filters: [] } });
  write(dir + 'results.json', report);
  write(dir + 'collected.json', report);
  write(dir + 'flaky-tests.json', { ...candidate, suite, edition, tests: [{ file }] });
  const observe = () => observeLane({ root, input: root, candidate, lane: edition });
  assert.deepEqual(observe(), { failed: [], retried: [file], durations: { [file]: 40 } });
  write(dir + 'flaky-tests.json', { ...candidate, runAttempt: 2, suite, edition, tests: [] });
  assert.throws(observe, /different run/);
});

test('integration keeps a push retry distinct from an assertion failure and detects a missing shard', t => {
  const { root, write } = temporary(t);
  const file = 'server/src/test/integration/billing/example.test.ts';
  const name = path.join(root, file);
  const collected = [{ file: name }], collectedTests = [{ file: name, name: 'billing' }];
  const report = { success: true, numTotalTests: 1, testResults: [{ name, status: 'passed',
    startTime: 10, endTime: 50, assertionResults: [{ title: 'billing', status: 'passed' }] }] };
  const evidence = reconcileExecution({ root, suite: 'integration', revision: candidate.revision,
    collected, collectedTests, report, exitCode: 0 });
  const dir = 'server-integration-shard-1/';
  const shard = { index: 1, total: 1 };
  write(dir + 'evidence.json', { ...evidence, status: 'failed', source, selection: { shard } });
  write(dir + 'results.json', report);
  write(dir + 'collected.json', collected);
  write(dir + 'collected-tests.json', collectedTests);
  write(dir + 'progress.jsonl', journal(root, file));
  write(dir + 'flaky-tests.json', { ...candidate, suite: 'integration', shard, tests: [{ file: file.slice(7) }] });
  const observe = () => observeLane({ root, input: root, candidate, lane: 'integration' });
  assert.deepEqual(observe(), { failed: [], retried: [file], durations: { [file]: 61 } });
  shard.total = 2;
  write(dir + 'evidence.json', { ...evidence, source, selection: { shard } });
  assert.throws(observe, /shard/);
});
