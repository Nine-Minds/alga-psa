import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { playwrightTests } from '../../scripts/lib/playwright-execution-evidence.mjs';
import { normalizeTestFile } from '../../scripts/lib/test-execution-evidence.mjs';

export async function withMutation(target, { before, after }, run) {
  const original = readFileSync(target, 'utf8');
  assert.ok(before && before !== after && original.split(before).length === 2, 'Stale or ambiguous mutation');
  const mutated = original.replace(before, () => after);
  try {
    writeFileSync(target, mutated);
    const result = await run();
    assert.equal(readFileSync(target, 'utf8'), mutated, 'Mutation changed during execution');
    return result;
  } finally {
    writeFileSync(target, original);
  }
}

// Retain the complete assertion inventory of the fixed reference. A missing
// suite, setup error, skip, retry or signal is never a detection.
export function readRun({ root, reference, report, code, browser }) {
  const rows = [];
  if (browser) {
    for (const test of playwrightTests(report, root)) {
      assert.equal(test.expectedStatus, 'passed');
      assert.equal(test.results.length, 1);
      const result = test.results[0];
      assert.equal(result.retry, 0);
      if (result.status === 'failed') {
        assert.match(stripVTControlCharacters(result.error?.message ?? ''), /expect\(/, 'Browser failure outside assertion');
      }
      rows.push({ file: test.file, title: test.titles.join(' > '), status: result.status });
    }
  } else {
    for (const suite of report.testResults) {
      const file = normalizeTestFile(suite.name, root);
      assert.ok(suite.assertionResults.length, 'Empty reference suite');
      for (const test of suite.assertionResults) {
        assert.ok(!test.retryCount && !test.retryReasons?.length, 'Unexpected retry');
        if (test.status === 'passed') assert.ok(!test.failureMessages?.length, 'Retry pass');
        if (test.status === 'failed') {
          assert.ok(test.failureMessages?.length && test.failureMessages.every(message =>
            /^AssertionError:|^Error: expected [^\n]+\n\s+at _Assertion\.__VITEST_(?:RESOLVES|REJECTS)__/.test(
              stripVTControlCharacters(message))), 'Non-assertion failure');
        }
        rows.push({ file, title: test.fullName, status: test.status });
      }
    }
    assert.equal(report.numTotalTests, rows.length);
    assert.equal(report.numFailedTests, rows.filter(r => r.status === 'failed').length);
    assert.equal(report.success, code === 0);
  }
  assert.deepEqual([...new Set(rows.map(r => r.file))].sort(), [...reference].sort(), 'Wrong reference suites');
  assert.ok(rows.length && rows.every(r => r.title && ['passed', 'failed'].includes(r.status)), 'Incomplete execution');
  const keys = entries => entries.map(({ file, title }) => JSON.stringify([file, title])).sort();
  const failures = rows.filter(r => r.status === 'failed');
  assert.equal(code, failures.length ? 1 : 0, 'Unattributed runner failure');
  assert.equal(new Set(keys(rows)).size, rows.length, 'Duplicate assertion identity');
  return { assertions: keys(rows), failures: keys(failures) };
}

export function scoreProbe({ clean, mutant, repeat, restored }, prediction) {
  assert.ok(clean.assertions.length && !clean.failures.length, 'Red baseline');
  assert.deepEqual(restored, clean, 'Unstable baseline');
  assert.deepEqual(mutant.assertions, clean.assertions, 'Changed assertion inventory');
  assert.deepEqual(repeat, mutant, 'Non-reproducible mutation');
  const failed = [...new Set(mutant.failures.map(key => JSON.parse(key)[0]))];
  const results = {};
  for (const [lane, { plans, fallback, inventory }] of Object.entries(prediction)) {
    results[lane] = {};
    for (const [strategy, files] of Object.entries(plans)) {
      const omitted = failed.filter(file => !files.includes(file));
      const status = fallback || files.length === inventory ? 'full'
        : !failed.length ? 'survived' : omitted.length === failed.length ? 'missed' : 'caught';
      results[lane][strategy] = { status, selected: files.length, omitted };
    }
  }
  return { assertions: clean.assertions.length, failures: mutant.failures, failed, results };
}
