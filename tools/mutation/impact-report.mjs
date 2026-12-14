import assert from 'node:assert/strict';
import { evaluate } from '../../scripts/lib/impact-evidence.mjs';

// A clean run defines the universe. A shortened dry run, unknown killer or
// incomplete execution could turn a detection into an apparent selector miss.
export function referenceTests(report, clean) {
  const config = report.config;
  assert.ok(config.testRunner === 'impact-reference' && config.coverageAnalysis === 'off'
    && config.disableBail && config.vitest.related === false, 'Filtered reference run');
  const ids = new Map();
  assert.deepEqual(Object.keys(report.testFiles).sort(), Object.keys(clean).sort(), 'Wrong reference suites');
  for (const [file, { tests }] of Object.entries(report.testFiles)) {
    assert.ok(tests.length > 0, 'Empty suite ' + file);
    assert.deepEqual(tests.map(test => test.name).sort(), [...clean[file]].sort(), 'Changed tests in ' + file);
    for (const { id } of tests) {
      assert.ok(typeof id === 'string' && !ids.has(id), 'Invalid or duplicate test ID');
      ids.set(id, file);
    }
  }
  return ids;
}

export function scoreMutations(mutants, predictions, ids, durations) {
  const outcomes = {};
  const results = {};
  const details = [];
  const seen = new Set();
  for (const { file, id, status, mutatorName, location, testsCompleted, killedBy = [] } of mutants) {
    assert.ok(typeof id === 'string' && !seen.has(id), 'Duplicate or invalid mutant');
    seen.add(id);
    outcomes[status] = (outcomes[status] ?? 0) + 1;
    const detail = { file, id, status, mutatorName, location };
    details.push(detail);
    if (!['Killed', 'Survived'].includes(status)) {
      assert.ok(['Timeout', 'NoCoverage', 'CompileError', 'RuntimeError', 'Ignored'].includes(status), 'Unknown mutant status');
      continue;
    }
    assert.equal(testsCompleted, ids.size, 'Incomplete reference execution for mutant ' + id);
    assert.equal(killedBy.length > 0, status === 'Killed', 'Missing or contradictory test attribution');
    const failed = [...new Set(killedBy.map(test => {
      assert.ok(ids.has(test), 'Unknown killing test ' + test);
      return ids.get(test);
    }))].sort();
    const plans = predictions.get(id);
    const observation = evaluate(plans, { failed, retried: [], durations });
    Object.assign(detail, { failed, plans });
    for (const [strategy, row] of Object.entries(observation.results)) {
      const totals = results[strategy] ??= { caught: 0, misses: [], selectedMs: 0, totalMs: 0, files: 0 };
      totals.selectedMs += row.selectedMs;
      totals.totalMs += row.totalMs;
      totals.files += row.files;
      if (row.detected) totals.caught++;
      if (row.detected === false) totals.misses.push(id);
    }
  }
  assert.ok(outcomes.Killed || outcomes.Survived, 'No completed mutations');
  return { outcomes, results, details };
}

export function summarize({ revision, outcomes, results, details, suites, tests, fraction }) {
  const killed = outcomes.Killed ?? 0;
  const lines = ['## Test selection under mutation', '',
    'Revision `' + revision + '` ran ' + tests + ' tests in ' + suites.length + ' files with a '
      + (100 * fraction) + '% selection budget. Required CI checks are unchanged.', '',
    Object.entries(outcomes).map(([status, count]) => count + ' ' + status).join(' · '), '',
    'Only kills with a complete reference run count toward detection. Cost uses clean worker time across completed mutations.', '',
    '| Plan | Caught | Missed | Worker time retained |',
    '| --- | ---: | ---: | ---: |'];
  for (const [name, row] of Object.entries(results)) {
    lines.push('| ' + [name, killed ? row.caught + '/' + killed : 'n/a', row.misses.length,
      (100 * row.selectedMs / row.totalMs).toFixed(1) + '%'].join(' | ') + ' |');
  }
  const misses = new Set(results.combined.misses);
  lines.push('', '| Module | Killed | Survived | Other | Combined misses |', '| --- | ---: | ---: | ---: | ---: |');
  for (const [file, group] of Object.entries(Object.groupBy(details, row => row.file))) {
    const count = status => group.filter(row => row.status === status).length;
    lines.push('| ' + [file, count('Killed'), count('Survived'), group.length - count('Killed') - count('Survived'),
      group.filter(row => misses.has(row.id)).length].join(' | ') + ' |');
  }
  if (misses.size) {
    lines.push('', '### Combined misses (first 20)', '');
    for (const row of details.filter(row => misses.has(row.id)).slice(0, 20)) {
      lines.push('- #' + row.id + ' ' + row.mutatorName + ' at `' + row.file + ':' + row.location.start.line
        + '` caught by ' + row.failed.join(', '));
    }
  }
  return lines.join('\n') + '\n';
}
