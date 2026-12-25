import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { browserArtifact } from './browser-artifact-files.mjs';
import { compareExecutionEvidence, normalizeTestFile, reconcileExecution } from './test-execution-evidence.mjs';
import { playwrightTests, reconcilePlaywrightExecution } from './playwright-execution-evidence.mjs';
import { durationsFromProgressJournal } from './server-unit-durations.mjs';
import { evaluate } from './impact-evidence.mjs';

function requireEvidence(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function observeLane({ input, root, candidate, lane }) {
  const { revision, runId, runAttempt } = candidate;
  const integration = lane === 'integration';
  const browser = lane === 'community' || lane === 'enterprise';
  const suite = browser ? 'production-browser' : lane;
  const dirs = integration ? readdirSync(input).filter(name => /^server-integration-shard-\d+$/.test(name))
    : [browser ? 'fresh-install-playwright-' + lane : 'workspace-db-evidence'];
  requireEvidence(dirs.length, 'Missing integration shards');
  const durations = {}, failed = new Set(), retried = new Set();
  for (const dir of dirs) {
    const location = path.join(input, dir);
    const read = name => JSON.parse(readFileSync(browser ? browserArtifact(location, name) : path.join(location, name), 'utf8'));
    const evidence = read('evidence.json');
    requireEvidence(evidence.schemaVersion === 1 && evidence.revision === revision && evidence.suite === suite
      && (!browser || evidence.edition === lane)
      && ['before', 'after'].every(key => evidence.source?.[key]?.revision === revision && evidence.source[key].dirty === false),
    'Wrong candidate, suite or source in ' + dir);
    const { selection } = evidence;
    if (integration) {
      const { index, total } = selection.shard;
      requireEvidence(total === dirs.length && index >= 1 && index <= total && dir === 'server-integration-shard-' + index,
        'Missing or mismatched integration shard');
    } else requireEvidence(selection.mode === 'full' && !selection.filters.length, 'Filtered reference run');

    const report = read('results.json');
    const args = { root, revision, suite, report, collected: read('collected.json'), exitCode: 0 };
    const verified = browser ? reconcilePlaywrightExecution(args)
      : reconcileExecution({ ...args, collectedTests: read('collected-tests.json') });
    const errors = compareExecutionEvidence(evidence, verified);
    requireEvidence(!errors.length, errors[0]);
    const { counts } = verified;
    requireEvidence(!counts.missing && !counts.skipped && !counts.pending && !counts.todo && !counts.interrupted
      && isDeepStrictEqual(verified.expectedTests.map(JSON.stringify).sort(), verified.executedTests.map(JSON.stringify).sort()),
    'Incomplete assertion inventory');

    const files = new Set();
    if (browser) {
      for (const entry of playwrightTests(report, root)) {
        const { file, results } = entry;
        requireEvidence(entry.projectName === lane + '-chromium' && results?.length && entry.expectedStatus === 'passed',
          'Wrong project or missing browser result');
        files.add(file);
        durations[file] = (durations[file] ?? 0) + results.reduce((sum, attempt) => sum + attempt.duration, 0);
        if (entry.status === 'unexpected') failed.add(file);
        else if (entry.status === 'flaky') retried.add(file);
        else requireEvidence(entry.status === 'expected' && results.length === 1 && results[0].status === 'passed',
          'Unclassified browser outcome');
      }
    } else {
      // Vitest file spans can omit import, setup and teardown. Charge the
      // interval for which the file occupied its worker, as unit sharding does.
      const journal = readFileSync(path.join(location, 'progress.jsonl'), 'utf8');
      const start = JSON.parse(journal.split('\n', 1)[0]);
      requireEvidence(start?.event === 'initialized' && start.revision === revision
        && start.root === path.join(root, 'server'), 'Progress journal from another candidate');
      const occupancy = durationsFromProgressJournal(journal);
      requireEvidence(isDeepStrictEqual(Object.keys(occupancy).sort(), [...verified.executedFiles].sort()),
        'Incomplete worker timings');
      for (const result of report.testResults) {
        const file = normalizeTestFile(result.name, root);
        requireEvidence(!Object.hasOwn(durations, file) && result.assertionResults.length, 'Duplicate or empty test file');
        files.add(file);
        durations[file] = occupancy[file];
        if (result.assertionResults.some(test => test.status === 'failed')) failed.add(file);
        else requireEvidence(result.status === 'passed' && !result.message, 'Non-assertion failure in ' + file);
      }
      requireEvidence(!report.numRuntimeErrorTestSuites && (report.success || counts.failed), 'Runner error');
    }
    if (integration || browser) {
      const flakes = read('flaky-tests.json');
      requireEvidence(flakes.revision === revision && flakes.runId === runId && flakes.runAttempt === runAttempt
        && flakes.suite === suite && (browser ? flakes.edition === lane : flakes.shard.index === selection.shard.index),
      'Retry evidence from a different run');
      for (const test of flakes.tests) {
        const file = normalizeTestFile(path.resolve(root, browser ? '.' : 'server', test.file), root);
        requireEvidence(files.has(file), 'Retry outside reference');
        retried.add(file);
      }
    }
    requireEvidence(evidence.status === 'passed' || (evidence.status === 'failed'
      && [...files].some(file => failed.has(file) || retried.has(file))), 'Unattributed runner failure');
  }
  return { durations, failed: [...failed].sort(), retried: [...retried].sort() };
}

export function compareLane({ rows, plans, fallback }, observed) {
  const inventory = rows.map(row => row.test).sort();
  const executed = Object.keys(observed.durations).sort();
  requireEvidence(inventory.length && isDeepStrictEqual(inventory, executed), 'Incomplete reference (' + executed.length + '/' + inventory.length + ' files)');
  requireEvidence(Object.values(observed.durations).every(ms => Number.isFinite(ms) && ms >= 0)
    && Object.values(observed.durations).some(ms => ms > 0), 'Invalid durations');
  const known = new Set(inventory);
  for (const files of Object.values(plans)) {
    const selected = new Set(files);
    requireEvidence(files.length && files.length === selected.size && files.every(file => known.has(file))
      && rows.every(row => !(fallback || row.changed || row.required) || selected.has(row.test)), 'Invalid prediction');
  }
  const comparison = evaluate(plans, observed);
  for (const [name, result] of Object.entries(comparison.results)) {
    const selected = new Set(plans[name]);
    result.missedRetries = observed.retried.filter(file => !selected.has(file));
  }
  return { status: 'measured', fallback, files: inventory.length, ...comparison };
}

export function scoreRegression({ plan, input, root, candidate }) {
  requireEvidence(plan.schemaVersion === 1 && candidate.runAttempt === 1 && candidate.runId && candidate.revision
    && Object.keys(candidate).every(key => plan[key] === candidate[key]), 'Stale or invalid prediction');
  const lanes = {};
  for (const lane of ['integration', 'workspace-db', 'community', 'enterprise']) {
    try {
      lanes[lane] = compareLane(plan.lanes[lane], observeLane({ input, root, candidate, lane }));
      lanes[lane].timing = ['community', 'enterprise'].includes(lane) ? 'playwright-attempts' : 'vitest-worker';
    } catch (error) {
      lanes[lane] = { status: 'unmeasured', reason: error.message };
    }
  }
  return { schemaVersion: 1, ...candidate, base: plan.base, lanes };
}

export function summary({ lanes }) {
  const lines = ['### Integration and browser shadow selection', '',
    'Existing gates remain authoritative. Times sum Vitest worker occupancy or Playwright attempts. They exclude job setup and do not predict wall time.',
    'A dash means no failing files or retries were observed. Budgets include protected files.', '',
    '| Lane | Plan | Files | Test seconds selected / total | Missed failures | Missed retries |',
    '| --- | --- | ---: | ---: | ---: | ---: |'];
  for (const [name, lane] of Object.entries(lanes)) {
    if (lane.status !== 'measured') {
      lines.push('| ' + name + ' | Unmeasured | | | | |');
      continue;
    }
    for (const [plan, result] of Object.entries(lane.results)) {
      lines.push('| ' + [name, lane.fallback || plan, result.files + '/' + lane.files,
        Math.round(result.selectedMs / 1000) + ' / ' + Math.round(result.totalMs / 1000),
        lane.failed.length ? result.missed.length + '/' + lane.failed.length : '—',
        lane.retried.length ? result.missedRetries.length + '/' + lane.retried.length : '—'].join(' | ') + ' |');
      if (lane.fallback) break;
    }
  }
  return lines.join('\n') + '\n';
}
