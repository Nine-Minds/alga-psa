import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const {
  applyEdits, compareFindings, compileNames, countTitleCaseCopies, findDefaults, findTitleCase, findTitleCaseValues,
  groupFindings, planDefaultEdits, readLocale, recaseLiteral, rewriteLocaleFile, staleKeeps, toBaseline, toSentenceCase,
} = require('../sentence-case.cjs');

const RULES = compileNames({ names: ['Microsoft', 'Microsoft Teams', 'QuickBooks Online', 'press Enter', 'Pro'] });
const sentence = (value, keep) => toSentenceCase(value, RULES.matcher, keep);

function tempFiles(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'sentence-case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  return dir;
}

function defaultsIn(t, locale, code) {
  const dir = tempFiles(t, { 'code.tsx': code, ...Object.fromEntries(Object.entries(locale).map(([ns, content]) => [`en/${ns}.json`, content])) });
  const values = readLocale(join(dir, 'en'));
  const file = join(dir, 'code.tsx');
  return { file, locale: values, ...findDefaults([file], values) };
}

test('lower-cases every word but the first', () => {
  for (const [value, expected] of [
    ['Create Ticket', 'Create ticket'],
    ['Back to Quote Templates', 'Back to quote templates'],
    ['What\'s Next?', 'What\'s next?'],
    ['Where It’s Set', 'Where it’s set'],
    ['Medium-High', 'Medium-high'],
    ['State/Province', 'State/province'],
    ['Description (Optional)', 'Description (optional)'],
    ['Actual vs. Budgeted Hours', 'Actual vs. budgeted hours'],
    ['30 Days', '30 days'],
  ]) {
    assert.equal(sentence(value), expected);
    assert.deepEqual(findTitleCase(expected, RULES.matcher).flagged, [], expected);
  }
});

test('starts again after a sentence end, a separator and an opening quote', () => {
  for (const value of [
    'Ticket saved. Close it now?',
    'Warning: This cannot be undone',
    'Loading… Please wait',
    'First line\nSecond line',
    'Settings → Time entry',
    'Settings > Ticketing',
    'Create + View ticket',
    'Client · Contact',
    'Edit contact - Details',
    'Click "Add status" to start',
    'Selecting \'All categories\' applies it everywhere',
  ]) {
    assert.deepEqual(findTitleCase(value, RULES.matcher).flagged, [], value);
  }
  assert.equal(sentence('Click "Add Status" To Start'), 'Click "Add status" to start');
});

test('keeps names, acronyms, mixed-case words, placeholders and tags', () => {
  for (const value of [
    'Connect Microsoft Teams',
    'Sync with QuickBooks Online',
    'Open the SLA, RMM and CSV list for AlgaPSA on iOS',
    'Type a tag and press Enter',
    'Save {{Name}} for {{clientName}}',
    'Go to <Link>settings</Link>',
    'Upgrade to Pro',
  ]) {
    assert.equal(sentence(value), value);
  }
  assert.equal(sentence('Microsoft Email Setup'), 'Microsoft email setup');
  assert.equal(sentence('Project Prospects'), 'Project prospects', 'a name matches whole words only');
});

test('treats a leading placeholder as the first word, and a leading tag as nothing', () => {
  assert.equal(sentence('{{count}} Tickets'), '{{count}} tickets');
  assert.equal(sentence('<b>Save</b> Changes'), '<b>Save</b> changes');
});

test('keeps the phrases listed for one key', () => {
  assert.equal(sentence('Create Periods under Settings → Time entry', ['Settings']), 'Create periods under Settings → Time entry');
  assert.equal(sentence('Create Teams Meeting', ['Teams']), 'Create Teams meeting');
});

test('leaves a standalone "A" for a person', () => {
  const { flagged, standaloneA } = findTitleCase('Send A Ticket', null);
  assert.deepEqual([flagged, standaloneA], [[7], [5]]);
  assert.equal(sentence('Send A Ticket'), 'Send A ticket');
});

test('applies "keep" by key, by prefix, to plural forms and to whole values', (t) => {
  const rules = compileNames({
    keep: { 'msp/x': { 'hint': ['Settings'], 'teams.*': ['Teams'], 'moved': ['On'], 'csv.*': '*' } },
  });
  const dir = tempFiles(t, {
    'msp/x.json': {
      hint: 'Open Settings Now', teams: { a: 'Create Teams Meeting' }, moved_one: 'Moved to On Hold', moved_other: 'All moved to On Hold',
      csv: { role: 'Chief Explorer' }, other: 'Open Settings',
    },
  });
  const locale = readLocale(dir);
  assert.deepEqual(findTitleCaseValues(locale, rules).map(({ rewrite }) => rewrite), [
    'Open Settings now', 'Create Teams meeting', 'Moved to On hold', 'All moved to On hold', 'Open settings',
  ]);
  assert.deepEqual(staleKeeps(locale, rules), []);
});

test('reports a "keep" entry whose key or phrase is gone', (t) => {
  const locale = readLocale(tempFiles(t, { 'msp/x.json': { hint: 'Open preferences' } }));
  const problems = staleKeeps(locale, compileNames({ keep: { 'msp/x': { hint: ['Settings'], gone: ['Teams'] }, 'msp/gone': { a: '*' } } }));
  assert.equal(problems.length, 3);
  assert.match(problems[0], /"Settings" for hint, but the text no longer has it/);
  assert.match(problems[1], /lists gone, which has no value/);
  assert.match(problems[2], /^msp\/gone:/);
});

test('rewrites a locale file and keeps its key order, layout and escapes', (t) => {
  const source = '{\n  "b": "Save \\u2014 All Changes",\n  "a": { "one": "New\\nTicket Title", "two": "Done" }\n}';
  const dir = tempFiles(t, { 'common.json': source });
  rewriteLocaleFile(join(dir, 'common.json'), findTitleCaseValues(readLocale(dir), RULES));
  assert.equal(readFileSync(join(dir, 'common.json'), 'utf8'), source.replace('All Changes', 'All changes').replace('Ticket Title', 'Ticket title'));
});

test('changes only letters in a string literal', () => {
  assert.equal(recaseLiteral('\'What\\\'s Next\'', 'What\'s next'), '\'What\\\'s next\'');
  assert.equal(recaseLiteral('"\\u{1F600} Add Tag"', '\u{1F600} Add tag'), '"\\u{1F600} Add tag"');
});

const LOCALE = {
  common: { save: 'Save all', greeting: 'Hello there' },
  'msp/x': { title: 'All tickets', count_one: '{{count}} ticket', count_other: '{{count}} tickets', other: 'Assigned to', shared: 'No client' },
  'msp/y': { shared: 'No client' },
};

test('finds defaults that no longer read like the value, in every way a default is written', (t) => {
  const { drift, checked } = defaultsIn(t, LOCALE, `
    const NAMESPACE = 'msp/x';
    function A() {
      const { t } = useTranslation('msp/x');
      const { t: tCommon } = useTranslation();
      return [t('title', 'All Tickets'), t('title', { defaultValue: 'All Tickets' }), t('title') || 'All Tickets',
        tCommon('save', 'Save All'), t('common:save', 'Save All'), t('title', 'All tickets')];
    }
    async function B() {
      const { t } = await getServerTranslation(undefined, NAMESPACE);
      return t('count', { count: 2, defaultValue_one: '{{count}} Ticket', defaultValue_other: '{{count}} Tickets' });
    }
    function C() {
      const { t } = useTranslation(['msp/x', 'common']);
      return t(open ? 'title' : 'other', open ? 'All Tickets' : 'Assigned To');
    }
  `);
  assert.equal(checked, 10);
  assert.equal(drift.length, 9);
  assert.ok(drift.every(({ caseOnly }) => caseOnly));
  assert.deepEqual(new Set(drift.map(({ namespace }) => namespace)), new Set(['msp/x', 'common']));
});

test('follows a wrapper that adds a key prefix, and a default chosen by count', (t) => {
  const { drift } = defaultsIn(t, { 'msp/x': { form: { title: 'Edit task', fields: { due: 'Due date' } }, move_one: 'Move {{count}} task', move_other: 'Move {{count}} tasks' } }, `
    function A() {
      const { t } = useTranslation('msp/x');
      const formT = useCallback((key, text) => t(\`form.\${key}\`, { defaultValue: text }), [t]);
      const fieldT = (key, text) => formT(\`fields.\${key}\`, text);
      return [formT('title', 'Edit Task'), fieldT('due', 'Due Date'), t('move', { count, defaultValue: count === 1 ? 'Move {{count}} Task' : 'Move {{count}} Tasks' })];
    }
  `);
  assert.deepEqual(drift.map(({ key, value }) => [key, value]), [
    ['form.title', 'Edit task'], ['form.fields.due', 'Due date'], ['move', 'Move {{count}} task'], ['move', 'Move {{count}} tasks'],
  ]);
});

test('matches a default without a known namespace only when a value has the same words', (t) => {
  const { drift, unresolved } = defaultsIn(t, LOCALE, `
    const MENU = [{ name: 'All Tickets', translationKey: 'title' }, { name: 'Tickets', translationKey: 'title' }];
    const COLUMNS = [{ label: 'Assigned to', type: 'assigned to', dataIndex: 'Assigned To', labelKey: 'other' }];
    function label(t) { return [t('other', 'Assigned To'), t('other', 'assigned to'), t('other', 'Assignee'), fail('other', 'CODE')]; }
  `);
  assert.deepEqual(drift.map(({ key, text }) => [key, text]), [['title', 'All Tickets'], ['other', 'Assigned To']]);
  assert.deepEqual(unresolved.map(({ text }) => text), ['assigned to', 'Assignee']);
});

test('accepts a default that matches any namespace the key could belong to', (t) => {
  const locale = { ...LOCALE, 'msp/y': { shared: 'No Client' } };
  assert.equal(defaultsIn(t, locale, 'function f(t) { return t(\'shared\', \'No Client\'); }').drift.length, 0);
});

test('copies the label even when the words differ, only in the requested namespace', (t) => {
  const { drift, file } = defaultsIn(t, LOCALE, `
    const { t } = useTranslation('msp/x');
    const { t: tCommon } = useTranslation('common');
    export const labels = [t('title', "All Tickets"), t('title', 'Every Ticket'), t('title', 'Tickets'), tCommon('save', 'Save All')];
  `);
  for (const [path, edits] of planDefaultEdits(drift, ['msp/x']).edits) applyEdits(path, edits);
  assert.match(readFileSync(file, 'utf8'), /\[t\('title', "All tickets"\), t\('title', 'All tickets'\), t\('title', 'All tickets'\), tCommon\('save', 'Save All'\)\]/);
});

test('copies variables and explicit plurals but leaves mismatched variables and bare plurals for review', (t) => {
  const { drift, file, locale } = defaultsIn(t, LOCALE, `
    const { t } = useTranslation('msp/x');
    t('count', { count, defaultValue_one: 'One: {{count}}', defaultValue_other: 'Many: {{count}}' });
    t('count', { count, defaultValue: '{{count}} things' });
    t('title', 'Every {{name}}');
  `);
  const { edits, manual } = planDefaultEdits(drift, ['msp/x']);
  assert.deepEqual(manual.map(({ text }) => text), ['{{count}} things', 'Every {{name}}']);
  applyEdits(file, edits.get(file));
  assert.match(readFileSync(file, 'utf8'), /defaultValue_one: '{{count}} ticket', defaultValue_other: '{{count}} tickets'/);
  assert.deepEqual(findDefaults([file], locale).drift.map(({ text }) => text), manual.map(({ text }) => text));
  const [message] = compareFindings(groupFindings([], drift), {});
  assert.match(message, /--write-defaults msp\/x/);
  assert.match(message, /server\/public\/locales\/en\/msp\/x.json/);
  assert.match(message, /code.tsx:5 title: code "Every {{name}}", label "All tickets".*by hand/);
});

test('keeps each quote style and round-trips escapes, line breaks and literal interpolation', (t) => {
  const value = "Élodie's \"file\" \\path\r\n`name` ${name} {{count}}";
  const { drift, file, locale } = defaultsIn(t, { common: { example: value } }, `
    const { t } = useTranslation('common');
    t('example', 'Old {{count}}');
    t('example', "Old {{count}}");
    t('example', \`Old {{count}}\`);
  `);
  applyEdits(file, planDefaultEdits(drift, ['common']).edits.get(file));
  const result = findDefaults([file], locale);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.drift, []);
  for (const quote of ['"', "'", '`']) assert.ok(readFileSync(file, 'utf8').includes("t('example', " + quote + 'Élodie'));
});

const finding = (namespace, value) => ({ namespace, key: 'a', value, rewrite: sentence(value) });

test('compares counts with the baseline in both directions', () => {
  const findings = groupFindings([finding('msp/x', 'All Tickets'), finding('msp/x', 'My Tickets')], []);
  assert.deepEqual(toBaseline(findings), { 'msp/x': { titleCase: 2, defaults: 0 } });
  assert.deepEqual(compareFindings(findings, toBaseline(findings)), []);

  const [over] = compareFindings(findings, { 'msp/x': { titleCase: 1, defaults: 0 } });
  assert.match(over, /msp\/x: 2 title-case values, baseline allows 1/);
  assert.match(over, /a = "All Tickets" -> "All tickets"/);

  const under = compareFindings(findings, { 'msp/x': { titleCase: 2, defaults: 1 }, 'msp/gone': { titleCase: 3, defaults: 0 } });
  assert.equal(under.length, 2);
  for (const problem of under) assert.match(problem, /Lower the baseline/);
});

test('gives a namespace missing from the baseline a ceiling of zero', () => {
  assert.match(compareFindings(groupFindings([finding('msp/new', 'All Tickets')], []), {})[0], /msp\/new: 1 title-case values, baseline allows 0/);
});

test('counts translations that copy English title case', (t) => {
  const dir = tempFiles(t, {
    'en/common.json': { a: 'All Tickets', b: 'My Tickets', c: 'Saved' },
    'es/common.json': { a: 'Todos los Tickets', b: 'Mis tickets', c: 'Guardado Ya' },
  });
  assert.equal(countTitleCaseCopies(readLocale(join(dir, 'en')), readLocale(join(dir, 'es')), RULES), 1);
});

test('uses the spelling rules and the names of the selected language', () => {
  const names = require('../sentence-case-names.json');
  for (const [language, value, expected] of [
    ['af', '’n Nuwe Taak op Maandag in April', '’n Nuwe taak op Maandag in April'],
    ['af', "'n Nuwe Taak", "'n Nuwe taak"],
    ['es', 'Guardar Cambios en Microsoft Teams', 'Guardar cambios en Microsoft Teams'],
    ['fr', 'Choisir « Créer Un Ticket » aux États-Unis', 'Choisir « Créer un ticket » aux États-Unis'],
    ['it', 'Lingua Italiano', 'Lingua italiano'],
    ['nl', 'Kies Taal (Nederlands)', 'Kies taal (Nederlands)'],
    ['pl', 'Wybierz Język', 'Wybierz język'],
    ['pt', 'Gerenciar Usuários no Brasil', 'Gerenciar usuários no Brasil'],
    ['sv', 'Välj ”Skapa Ärende” i April', 'Välj ”Skapa ärende” i april'],
  ]) {
    const locale = { common: new Map([['example', value]]) };
    assert.equal(findTitleCaseValues(locale, compileNames(names, language))[0]?.rewrite, expected, language);
  }
  assert.throws(() => compileNames(names, 'de'), /Unsupported/);
});

test('preserves Dutch language names and Polish references to named options', () => {
  const names = require('../sentence-case-names.json');
  const nl = { common: new Map([['source', 'Systeemstandaard (Engels)']]) };
  assert.deepEqual(findTitleCaseValues(nl, compileNames(names, 'nl')), []);
  const pl = { 'msp/clients': new Map([
    ['clientTaxRates.selectChange', 'Wybierz opcję Nowa stawka domyślna'],
    ['clientTaxRates.selectNewDefaultRate', 'Wybierz opcję Nowa stawka domyślna'],
    ['clientsList.selectClient', 'Wybierz opcję Klient'],
    ['description', 'Poza Twoim obszarem roboczym'],
    ['error', 'Nie udało się załadować Twoich subskrypcji zdarzeń.'],
    ['other', 'Wybierz Klient'],
  ]) };
  assert.deepEqual(findTitleCaseValues(pl, compileNames(names, 'pl')).map(({ rewrite }) => rewrite), ['Wybierz klient']);
});

test('keeps separate ceilings, limits writes to one language and never scans German', (t) => {
  const tool = 'tools/i18n/sentence-case.cjs';
  const dir = tempFiles(t, {
    [tool]: readFileSync(require.resolve('../sentence-case.cjs'), 'utf8'),
    'tools/i18n/locales.registry.json': { es: {}, de: {} },
    'tools/i18n/sentence-case-names.json': {
      translationKeep: { common: { 'sample.*': '*' } },
      localizedKeep: { es: { common: { button: ['Guardar'] } } },
    },
    'server/public/locales/en/common.json': { save: 'Save changes' },
    'server/public/locales/es/common.json': {
      save: 'Guardar Cambios', button: 'Pulse Guardar', sample: { name: 'Casa Blanca' },
    },
    'server/public/locales/es/projects.json': { field: 'Fecha Final' },
    'server/public/locales/de/common.json': { save: 'Neues Ticket' },
    'server/src/app.ts': "t('common:save', 'Save Changes')",
    'ee/server/src/empty.ts': '',
    'packages/empty.ts': '',
  });
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: dirname(dirname(require.resolve('typescript/package.json'))) },
  });
  const read = (file) => readFileSync(join(dir, file), 'utf8');
  assert.match(run('--report', 'es', 'common').stdout, /Guardar Cambios.*Guardar cambios/);
  assert.equal(run('--write-baseline').status, 0);
  const baseline = JSON.parse(read('tools/i18n/sentence-case-baseline.json'));
  assert.deepEqual(Object.keys(baseline), ['en', 'es']);
  assert.equal(baseline.en.common.defaults, 1);
  assert.equal(baseline.es.common.titleCase, 1);
  assert.equal(run('--check').status, 0);
  assert.equal(run('--write', 'de', 'common').status, 2);
  assert.equal(run('--write', 'es').status, 2);
  assert.equal(run('--write', 'es', 'common').status, 0);
  assert.deepEqual(JSON.parse(read('server/public/locales/es/common.json')), {
    save: 'Guardar cambios', button: 'Pulse Guardar', sample: { name: 'Casa Blanca' },
  });
  assert.match(read('server/public/locales/es/projects.json'), /Fecha Final/);
  assert.match(read('server/public/locales/de/common.json'), /Neues Ticket/);
  assert.match(read('server/src/app.ts'), /Save Changes/);
  assert.match(run('--check').stderr, /es\/common: .*Lower the baseline/);
  writeFileSync(join(dir, 'server/public/locales/es/common.json'), '{"button":"Pulse Crear","sample":{"name":"Casa Blanca"}}');
  assert.match(run('--check').stderr, /es\/common: .*Guardar.*no longer/);

  // A default matching the original English will need an edit when the label changes.
  const english = 'server/public/locales/en/common.json';
  writeFileSync(join(dir, english), '{"save":"Save Changes"}');
  writeFileSync(join(dir, 'server/src/app.ts'), "t('common:save', 'Old wording')");
  assert.match(run('--write-defaults').stdout, /Rewrote 0 values and 1 defaults/);
  assert.equal(read(english), '{"save":"Save Changes"}');
  assert.equal(read('server/src/app.ts'), "t('common:save', 'Save Changes')");
  const preview = run('--report', 'common');
  assert.match(preview.stdout, /Would rewrite 1 values and 1 defaults in 1 code files/);
  assert.match(preview.stdout, /app.ts:1 save: code "Save Changes", label "Save changes"/);
  assert.equal(read(english), '{"save":"Save Changes"}');
  assert.equal(read('server/src/app.ts'), "t('common:save', 'Save Changes')");
  assert.match(run('--write', 'common').stdout, /Rewrote 1 values and 1 defaults in 1 code files/);
  assert.equal(read(english), '{"save":"Save changes"}');
  assert.equal(read('server/src/app.ts'), "t('common:save', 'Save changes')");
});
