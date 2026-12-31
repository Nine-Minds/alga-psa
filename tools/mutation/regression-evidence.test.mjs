import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readRun, scoreProbe, withMutation } from './regression-evidence.mjs';

const reference = ['tests/one.ts', 'tests/two.ts'];
function execute(failures = [], change = () => {}) {
  const report = { success: !failures.length, numTotalTests: 2, numFailedTests: failures.length,
    testResults: reference.map((name, i) => ({ name, assertionResults: [{ fullName: 'example ' + i,
      status: failures.includes(i) ? 'failed' : 'passed',
      failureMessages: failures.includes(i) ? ['AssertionError: expected 8 to be 10'] : [] }] })) };
  change(report);
  return readRun({ root: process.cwd(), reference, report, code: failures.length ? 1 : 0 });
}

const plan = { integration: { inventory: 3, plans: { dependency: [reference[0]], budget20: [reference[1]] } } };
const clean = execute();
const runs = { clean, mutant: execute([0]), repeat: execute([0]), restored: clean };

test('records which selective plans retained a reproducible killing assertion, once per fault', () => {
  const { results } = scoreProbe(runs, plan);
  assert.equal(results.integration.dependency.status, 'caught');
  assert.equal(results.integration.budget20.status, 'missed');
  assert.deepEqual(results.integration.budget20.omitted, [reference[0]]);
  const both = scoreProbe({ ...runs, mutant: execute([0, 1]), repeat: execute([0, 1]) }, plan);
  assert.equal(both.results.integration.dependency.status, 'caught');
  assert.deepEqual(both.results.integration.dependency.omitted, [reference[1]]);
});

test('no credit for full selections or surviving mutations', () => {
  const full = { integration: { ...plan.integration, inventory: 1 } };
  assert.equal(scoreProbe(runs, full).results.integration.dependency.status, 'full');
  const survivor = scoreProbe({ ...runs, mutant: clean, repeat: clean }, plan);
  assert.equal(survivor.results.integration.dependency.status, 'survived');
});

test('requires matching assertions, reproducible failures, green controls and no retries', () => {
  for (const invalid of [{ clean: runs.mutant }, { restored: runs.mutant }, { repeat: clean },
    { repeat: execute([1]) }, { mutant: { ...runs.mutant, assertions: [] } }]) {
    assert.throws(() => scoreProbe({ ...runs, ...invalid }, plan));
  }
  assert.throws(() => execute([0], r => {
    r.testResults[0].assertionResults[0].failureMessages = ['Error: failed to connect to Postgres'];
  }), /Non-assertion failure/);
  for (const change of [
    r => r.testResults.pop(),
    r => { r.testResults[0].assertionResults[0].status = 'pending'; },
    r => { r.testResults[0].assertionResults[0].failureMessages.push('flaky'); },
    r => { r.success = false; },
  ]) assert.throws(() => execute([], change));
});

test('a runner crash restores the original module and an ambiguous edit never runs', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mutation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'price.js');
  const original = 'export const price = q => q * 2;';
  writeFileSync(file, original);
  await assert.rejects(withMutation(file, { before: '*', after: '+' }, async () => {
    const { price } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(file, 'utf8')));
    assert.equal(price(3), 5);
    throw new Error('runner stopped');
  }), /runner stopped/);
  assert.equal(readFileSync(file, 'utf8'), original);
  await assert.rejects(withMutation(file, { before: 'q', after: 'x' }, assert.fail), /ambiguous/);
});
