import assert from 'node:assert/strict';
import test from 'node:test';
import { compareZones, referenceTests, scoreMutations, summarize } from './impact-report.mjs';

const config = { testRunner: 'impact-reference', coverageAnalysis: 'off', disableBail: true, vitest: { related: false } };
const clean = { a: ['one', 'two'], b: ['three'] };
const testFiles = { a: { tests: [{ id: '0', name: 'one' }, { id: '1', name: 'two' }] },
  b: { tests: [{ id: '2', name: 'three' }] } };
const ids = referenceTests({ config, testFiles }, clean);
const first = { id: '1', file: 'example.ts', location: { start: { line: 7 } },
  mutatorName: 'BooleanLiteral', status: 'Killed', testsCompleted: 3, killedBy: ['0', '1', '2'] };
const plans = new Map(['1', '2', '3'].map(id => [id, { combined: ['b'], runtime: ['a', 'b'] }]));
const score = mutants => scoreMutations(mutants, plans, ids, { a: 30, b: 10 });

test('credits a kill once per mutation, separates survivors and excludes timeouts from observed cost', () => {
  const result = score([first, { ...first, id: '2', killedBy: ['0'] },
    { ...first, id: '3', status: 'Survived', killedBy: [] },
    { id: '4', file: first.file, status: 'Timeout' }]);
  assert.deepEqual(result.outcomes, { Killed: 2, Survived: 1, Timeout: 1 });
  assert.deepEqual(result.results.combined, { caught: 1, misses: ['2'], files: 3, selectedMs: 30, totalMs: 120 });
  assert.equal(result.results.runtime.caught, 2);
  assert.deepEqual(result.details[0].failed, ['a', 'b']);
  const report = summarize({ ...result, revision: 'abc', fraction: 0.2, suites: ['a', 'b'], tests: 3 });
  assert.match(report, /1\/2 .*25\.0%/);
  assert.match(report, /#2 .*example.ts:7.*caught by a/);
});

test('rejects filtered reference runs and inconsistent attribution', () => {
  assert.throws(() => referenceTests({ config: { ...config, disableBail: false }, testFiles }, clean), /Filtered/);
  assert.throws(() => referenceTests({ config, testFiles }, { ...clean, a: ['one'] }), /Changed tests/);
  assert.throws(() => score([{ ...first, testsCompleted: 2 }]), /Incomplete/);
  assert.throws(() => score([{ ...first, killedBy: ['unknown'] }]), /Unknown killing/);
  assert.throws(() => score([{ ...first, killedBy: [] }]), /attribution/);
  assert.throws(() => score([first, first]), /Duplicate/);
  assert.throws(() => score([{ ...first, status: 'Timeout' }]), /No completed/);
});

test('cross-zone comparison matches edits despite renumbering and credits only same-zone detection', () => {
  const result = (zone, details) => ({ revision: 'fixture', zone, modules: [first.file], details });
  const edit = (id, replacement, status, combined) => ({
    file: first.file, id, status, replacement, mutatorName: 'ConditionalExpression',
    location: { start: { line: 3, column: 4 }, end: { line: 3, column: 8 } },
    failed: status === 'Killed' ? ['a'] : [], plans: { combined },
  });
  const utc = result('UTC', [edit('1', 'true', 'Survived', ['a']), edit('2', 'false', 'Killed', ['a'])]);
  const east = result('Asia/Tokyo', [edit('1', 'false', 'Killed', ['a']), edit('2', 'true', 'Killed', ['b'])]);
  assert.deepEqual(compareZones([utc, east]), [{ file: first.file, mutations: 2, killed: 2, caught: 1,
    perZone: { UTC: 1, 'Asia/Tokyo': 2 } }]);
  assert.throws(() => compareZones([utc, result('Asia/Tokyo', [east.details[0]])]), /Different mutations/);
  assert.throws(() => compareZones([utc, { ...east, revision: 'stale' }]), /Revision changed/);
  assert.throws(() => compareZones([utc, utc]), /Duplicate mutation zone/);
});
