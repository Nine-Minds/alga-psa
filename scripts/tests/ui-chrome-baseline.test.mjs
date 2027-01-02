import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkTree, disablingComments, nextBaseline } from '../ui-chrome-baseline.mjs';

function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'ui-chrome-baseline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) writeFileSync(join(root, file), source);
  return { root, inScopeFiles: Object.keys(files) };
}

test('check passes when every entry exists and no rule is switched off', (t) => {
  const baseline = { 'A.tsx': { 'ui-raw-button': 1 } };
  assert.deepEqual(checkTree({ ...tree(t, { 'A.tsx': '<button />;\n' }), baseline }), []);
});

test('check rejects a baseline entry whose file is gone', (t) => {
  const baseline = { 'Gone.tsx': { 'ui-raw-button': 1 } };
  const problems = checkTree({ ...tree(t, { 'A.tsx': '' }), baseline });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^Gone\.tsx: in the baseline but missing/);
});

test('check rejects a comment that switches a rule off', (t) => {
  const files = { 'A.tsx': 'x;\n// eslint-disable-next-line custom-rules/ui-raw-button\n<button />;\n' };
  const problems = checkTree({ ...tree(t, files), baseline: {} });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^A\.tsx:2: /);
});

test('finds every form of switching a page-chrome rule off', () => {
  for (const source of [
    '/* eslint-disable */',
    '/* eslint-disable -- legacy */',
    '// eslint-disable-next-line',
    '<button /> // eslint-disable-line',
    '{/* eslint-disable-next-line custom-rules/ui-page-heading */}',
    '/* eslint-disable no-console,\n   custom-rules/ui-back-nav */',
    '// eslint-disable-next-line custom-rules/ui-list-filter',
    '/* eslint custom-rules/ui-raw-button: "off" */',
    '// eslint-disable-next-line custom-rules/ui-raw-number-field',
    '{/* eslint-disable-next-line custom-rules/ui-error-text */}',
    '// eslint-disable-next-line custom-rules/ui-table-column-kind',
    'const accept = "image/*"; // eslint-disable-line custom-rules/ui-raw-button',
  ]) {
    assert.equal(disablingComments(source).length, 1, source);
  }
});

test('leaves unrelated directives alone', () => {
  for (const source of [
    '// eslint-disable-next-line react-hooks/exhaustive-deps',
    '/* eslint-disable no-console -- see custom-rules/ui-raw-button */',
    '/* eslint-enable */',
    '// eslint is strict here',
  ]) {
    assert.deepEqual(disablingComments(source), [], source);
  }
});

test('lowers counts and drops clean files without being asked', () => {
  const current = { 'A.tsx': { 'ui-raw-button': 3, 'ui-page-heading': 1 }, 'B.tsx': { 'ui-back-nav': 1 } };
  const next = nextBaseline(current, { 'A.tsx': { 'ui-raw-button': 2 } });
  assert.equal(next.blocked, false);
  assert.deepEqual(next.baseline, { 'A.tsx': { 'ui-raw-button': 2 } });
});

test('counts the table column rule beside the page-chrome rules', () => {
  const counts = { 'A.tsx': { 'ui-raw-button': 1, 'ui-table-column-fixed-width': 2 } };
  assert.deepEqual(nextBaseline({}, counts, { allowRaise: true }).baseline, counts);
});

test('a rule without a ceiling never gets an entry', () => {
  const next = nextBaseline({}, { 'A.tsx': { 'ui-raw-number-field': 1 } }, { allowRaise: true });
  assert.deepEqual(next, { baseline: {}, raises: [], closed: [], blocked: false });
});

test('refuses a raise unless it is allowed explicitly', () => {
  const current = { 'A.tsx': { 'ui-raw-button': 1 } };
  const counts = { 'A.tsx': { 'ui-raw-button': 2 }, 'New.tsx': { 'ui-back-nav': 1 } };
  const refused = nextBaseline(current, counts);
  assert.equal(refused.blocked, true);
  assert.deepEqual(refused.raises, ['A.tsx: ui-raw-button 1 -> 2', 'New.tsx: ui-back-nav 0 -> 1']);

  const allowed = nextBaseline(current, counts, { allowRaise: true });
  assert.equal(allowed.blocked, false);
  assert.deepEqual(allowed.baseline, counts);
});

test('a spacing ceiling falls and never rises, allowed or not', () => {
  const current = { 'Calendar.tsx': { 'ui-page-spacing': 5 } };
  assert.equal(nextBaseline(current, { 'Calendar.tsx': { 'ui-page-spacing': 4 } }).blocked, false);

  for (const counts of [
    { 'Calendar.tsx': { 'ui-page-spacing': 6 } },
    { 'New.tsx': { 'ui-overlay-spacing': 1 } },
  ]) {
    const next = nextBaseline(current, counts, { allowRaise: true });
    assert.equal(next.blocked, true);
    assert.equal(next.closed.length, 1);
    assert.deepEqual(next.raises, []);
  }
});

test('the spacing rules without a ceiling never get an entry', () => {
  const counts = { 'A.tsx': { 'ui-list-spacing': 1, 'ui-record-spacing': 1, 'ui-settings-spacing': 1 } };
  assert.deepEqual(nextBaseline({}, counts, { allowRaise: true }).baseline, {});
});
