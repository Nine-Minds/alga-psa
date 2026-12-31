import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { regressionPlanner } from '../../scripts/lib/regression-impact.mjs';
import { withMutation, readRun, scoreProbe } from './regression-evidence.mjs';
import { browserCases, runBrowser } from './regression-browser.mjs';
import { regressionCases } from './regression-cases.mjs';
import { runVitest } from './regression-vitest.mjs';

// The DB suites recreate test_database. Require an explicit local test target.
assert.ok(process.env.CI === 'true' && process.env.TEST_DB_NAME === 'test_database'
  && process.env.DB_NAME_SERVER === 'test_database'
  && (['localhost', '127.0.0.1', '::1'].includes(process.env.DB_HOST) || path.isAbsolute(process.env.DB_HOST ?? ''))
  && (!process.env.DB_HOST_ADMIN || process.env.DB_HOST_ADMIN === process.env.DB_HOST),
'Run in a disposable CI checkout with isolated local test_database');
const root = process.cwd();
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Use a clean disposable checkout');
const base = path.join(root, 'reports/mutation/regression');
mkdirSync(base, { recursive: true });
const directory = mkdtempSync(path.join(base, 'run-'));
const predict = regressionPlanner(root);
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const cases = [...regressionCases, ...browserCases];
const records = [];
const seen = new Set();
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const strategies = ['dependency', 'budget20', 'budget15', 'budget10', 'budget5'];

// Commit every prediction to disk before observing even the clean controls.
// No test or expected failure from the case definition goes into the planner.
for (const probe of cases) {
  const { id, file, lane, before, after, reference } = probe;
  assert.match(id, /^[a-z0-9-]+$/);
  assert.ok(!seen.has(id) && !seen.has(JSON.stringify([file, before, after])), 'Duplicate mutation');
  seen.add(id);
  seen.add(JSON.stringify([file, before, after]));
  git('ls-files', '--error-unmatch', '--', file);
  const lanes = predict([file]);
  const prediction = {};
  for (const name of lane === 'browser-component' ? ['community', 'enterprise'] : [lane]) {
    const { plans, fallback, rows } = lanes[name];
    assert.ok(reference.length && reference.every(test => rows.some(row => row.test === test)), 'Unknown reference');
    prediction[name] = { plans, fallback, inventory: rows.length };
  }
  records.push({ ...probe, source: digest(file), prediction });
}
save(path.join(directory, 'predictions.json'), { revision, records });
const lines = ['### Synthetic regression probes', '',
  'Fixed reference tests only. Browser probes exercise components. Full selections and survivors provide no detection evidence.',
  '', '| Mutation | Lane | Assertions | Dependency | 20% | 15% | 10% | 5% |', '| --- | --- | ---: | --- | --- | --- | --- | --- |'];
for (const probe of records) {
  const { id, file, reference, lane, prediction } = probe;
  const browser = lane === 'browser-component';
  const execute = async phase => {
    const output = path.join(directory, id, phase);
    mkdirSync(output, { recursive: true });
    const code = await (browser ? runBrowser : runVitest)({ root, lane, reference, output });
    const report = JSON.parse(readFileSync(path.join(output, 'results.json'), 'utf8'));
    return readRun({ root, reference, report, code, browser });
  };
  try {
    const clean = await execute('clean');
    assert.equal(clean.failures.length, 0, 'Red control');
    assert.equal(digest(file), probe.source, 'Source changed since prediction');
    const runs = await withMutation(file, probe, async () => ({
      mutant: await execute('mutant'), repeat: await execute('repeat'),
    }));
    const restored = await execute('restored');
    assert.equal(digest(file), probe.source, 'Source changed during restoration');
    probe.result = scoreProbe({ clean, ...runs, restored }, prediction);
    for (const [name, results] of Object.entries(probe.result.results)) {
      lines.push('| ' + [id, name, probe.result.assertions, ...strategies.map(strategy => results[strategy].status)].join(' | ') + ' |');
    }
  } catch (error) {
    process.exitCode = 1;
    probe.error = error.message;
    console.error(id, error);
    lines.push('| ' + id + ' | ' + lane + ' | — | inconclusive | — | — | — | — |');
  }
  save(path.join(directory, 'report.json'), { revision, records });
}
const summary = lines.join('\n') + '\n';
console.log(directory, summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
