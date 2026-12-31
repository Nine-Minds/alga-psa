import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const { classify, collectLabels, compareLabels, toBaseline } = require('../check-chrome-labels.cjs');

function labelsFor(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'chrome-labels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(content));
  }
  return collectLabels(dir);
}

test('classifies each label class, ignoring case and surrounding space', () => {
  for (const [value, expected] of [
    ['Save', ['save']],
    ['Save changes', ['saveChanges']],
    ['Save Changes', ['saveChanges']],
    ['Saving...', ['saving']],
    ['Saving…', ['saving']],
    [' cancel ', ['cancel']],
    ['Back', ['back']],
    ['Back to Tickets', ['back']],
    ['← Back to Tickets', ['arrow']],
    ['Back ←', ['back', 'arrow']],
    ['+ Add location', ['typedPlus']],
    ['Add new contact', ['addNew']],
    ['Create New Layout', ['createNew']],
    ['Create a ticket', ['createA']],
    ['Create an app', ['createA']],
    ['Client name *', ['requiredStar']],
    ['Email*', ['requiredStar']],
  ]) {
    assert.deepEqual(classify(value), expected, value);
  }
});

test('leaves longer labels and words that merely start with "back" alone', () => {
  for (const value of ['Save quote', 'Cancel invoice', 'Background color', 'Backups', 'Go back']) {
    assert.deepEqual(classify(value), [], value);
  }
});

test('leaves the wording of create buttons and confirm buttons alone', () => {
  for (const value of ['New ticket', 'Add line', 'Add newsletter', 'Create ticket', 'Create another', 'Create + View ticket', '+1 more']) {
    assert.deepEqual(classify(value), [], value);
  }
});

test('leaves a star that is not a required mark alone', () => {
  for (const value of ['* Required fields', 'Files such as *.pdf', '5 * 3']) {
    assert.deepEqual(classify(value), [], value);
  }
});

test('counts nested keys per namespace and exempts common.json', (t) => {
  const labels = labelsFor(t, {
    'common.json': { actions: { save: 'Save', back: 'Back' } },
    'msp/assets.json': { form: { save: 'Save', nested: { save: 'Save' } }, title: 'Assets' },
  });
  assert.deepEqual(toBaseline(labels), { 'msp/assets': { save: 2 } });
});

test('counts create wording in common.json too', (t) => {
  const labels = labelsFor(t, {
    'common.json': { actions: { save: 'Save' }, pickers: { client: 'Add new client' } },
    'features/billing.json': { location: '+ Add location' },
  });
  assert.deepEqual(toBaseline(labels), { common: { addNew: 1 }, 'features/billing': { typedPlus: 1 } });
});

test('counts typed required marks in common.json too', (t) => {
  const labels = labelsFor(t, {
    'common.json': { pickers: { board: 'Board *' } },
    'msp/clients.json': { name: 'Client name *', hint: '* Required' },
  });
  assert.deepEqual(toBaseline(labels), { common: { requiredStar: 1 }, 'msp/clients': { requiredStar: 1 } });
});

test('accepts counts equal to the baseline', (t) => {
  const labels = labelsFor(t, { 'msp/assets.json': { save: 'Save' } });
  assert.deepEqual(compareLabels(labels, { 'msp/assets': { save: 1 } }), []);
});

test('rejects a new label and names the key and the shared replacement', (t) => {
  const labels = labelsFor(t, { 'msp/assets.json': { a: 'Cancel', form: { b: 'Cancel' } } });
  const [problem, ...rest] = compareLabels(labels, { 'msp/assets': { cancel: 1 } });
  assert.equal(rest.length, 0);
  assert.match(problem, /2 "cancel" labels, baseline allows 1/);
  assert.match(problem, /form\.b = "Cancel"/);
  assert.match(problem, /common:actions\.cancel/);
});

test('gives a namespace missing from the baseline a ceiling of zero', (t) => {
  const labels = labelsFor(t, { 'msp/brand-new.json': { back: 'Back to Tickets' } });
  assert.match(compareLabels(labels, {})[0], /msp\/brand-new: 1 "back" labels, baseline allows 0/);
});

test('rejects a stale ceiling, also when the whole namespace is gone', (t) => {
  const labels = labelsFor(t, { 'msp/assets.json': { title: 'Assets' } });
  const problems = compareLabels(labels, { 'msp/assets': { save: 1 }, 'msp/gone': { back: 2 } });
  assert.equal(problems.length, 2);
  for (const problem of problems) assert.match(problem, /Lower the baseline/);
});
