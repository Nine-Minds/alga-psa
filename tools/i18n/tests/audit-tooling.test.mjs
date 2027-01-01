import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { pseudoString } from '../lib/pseudo-locale.mjs';

const require = createRequire(import.meta.url);
const {
  allowlistMatchers,
  collectLeaves,
  findForbiddenTerms,
  forbiddenMatchers,
  isReviewed,
  loadReviewState,
} = require('../lib/translation-utils.cjs');
const { compareBaseline, runAudit } = require('../audit.cjs');

test('Swedish default time-entry service settings have localized copy at both scopes', () => {
  for (const [namespace, path] of [
    ['billing-settings', ['general', 'timeEntryService']],
    ['clients', ['clientDefaultTimeEntryServiceSettings']],
  ]) {
    const readGroup = (locale) => {
      const pack = JSON.parse(readFileSync(new URL(
        `../../../server/public/locales/${locale}/msp/${namespace}.json`, import.meta.url,
      ), 'utf8'));
      return path.reduce((value, segment) => value?.[segment], pack);
    };
    const english = collectLeaves(readGroup('en'));
    const swedish = collectLeaves(readGroup('sv') ?? {});

    assert.ok(english.size > 0, `${namespace}: expected English settings copy`);
    assert.deepEqual([...swedish.keys()], [...english.keys()], `${namespace}: Swedish settings keys`);
    assert.match(swedish.get('title'), /tidposter/, `${namespace}: use the time-entry term`);
    for (const [key, source] of english) {
      const translated = swedish.get(key);
      assert.equal(typeof translated, 'string', `${namespace}.${key}: expected text`);
      assert.ok(translated.trim(), `${namespace}.${key}: empty translation`);
      assert.notEqual(translated, source, `${namespace}.${key}: English fallback copy`);
    }
  }
});

test('pseudo-localized co-managed ticket copy resolves with the same keys as English', () => {
  const readTicketCopy = (locale) => {
    const pack = JSON.parse(readFileSync(new URL(
      `../../../server/public/locales/${locale}/msp/licensing.json`, import.meta.url,
    ), 'utf8'));
    return collectLeaves(pack.coManaged?.ticket ?? {});
  };
  const english = readTicketCopy('en');
  assert.ok(english.size > 0, 'expected English co-managed ticket copy');

  for (const locale of ['xx', 'yy']) {
    assert.deepEqual(
      [...readTicketCopy(locale).keys()].sort(),
      [...english.keys()].sort(),
      `${locale}: every co-managed ticket label must resolve in pseudo-localized UI`,
    );
  }
});

test('expanded pseudo-locale keeps co-managed pricing errors readable and padded for layout QA', () => {
  const readMessages = (locale) => JSON.parse(readFileSync(new URL(
    `../../../server/public/locales/${locale}/msp/licensing.json`, import.meta.url,
  ), 'utf8')).coManaged;
  const english = readMessages('en');
  const accented = readMessages('xx');
  const expanded = readMessages('yy');

  for (const key of ['offerMisconfigured', 'offerPaused', 'offerTemporarilyUnavailable']) {
    assert.match(accented[key], /^⟦.+⟧$/u, `${key}: expected readable accented text`);
    const message = /^〖(.+) (·+)〗$/u.exec(expanded[key]);
    assert.ok(message, `${key}: expected accented text with layout padding`);
    assert.equal(message[1], accented[key].slice(1, -1), `${key}: expansion preserves the wording`);
    assert.equal(message[2].length, Math.ceil(english[key].length * 0.4), `${key}: expected 40% padding`);
  }
});

test('Dutch co-managed purchase messages follow the formal register', () => {
  const { report } = runAudit({
    locale: 'nl',
    namespaceFilter: new Set(['msp/licensing']),
    writeReport: false,
  });
  const [licensing] = report.namespaces;
  assert.deepEqual(licensing.structuralErrors, []);
  assert.deepEqual(licensing.forbiddenViolations.filter(({ key }) => key.startsWith('coManaged.')), []);
});

test('pseudo-localized service principal messages preserve current copy and layout expansion', () => {
  const readMessages = (locale) => {
    const settings = JSON.parse(readFileSync(new URL(
      `../../../server/public/locales/${locale}/msp/settings.json`, import.meta.url,
    ), 'utf8'));
    return collectLeaves(settings.servicePrincipals ?? {});
  };
  const english = readMessages('en');
  assert.ok(english.size > 0, 'expected English service principal messages');

  for (const locale of ['xx', 'yy']) {
    const messages = readMessages(locale);
    assert.deepEqual([...messages.keys()].sort(), [...english.keys()].sort());
    for (const [key, source] of english) {
      assert.equal(messages.get(key), pseudoString(source, locale),
        `${locale}.${key}: preserve current wording, interpolation tokens and locale expansion`);
    }
  }
});

test('French audit accepts the cognate Question but rejects English question prose', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'question-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const language of ['en', 'fr']) {
    mkdirSync(join(root, language), { recursive: true });
    writeFileSync(join(root, language, 'questions.json'), JSON.stringify({
      label: 'Question',
      placeholder: 'Select a question',
      missing: 'Missing question ({{key}})',
    }));
  }
  const { report } = runAudit({ locale: 'fr', localesDir: root, writeReport: false });
  assert.equal(report.namespaces.length, 1);
  assert.deepEqual(report.namespaces[0].untranslated.map(({ key }) => key), [
    'placeholder', 'missing',
  ]);
});

test('French audit accepts the feminine status Inactive but rejects English status prose', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'inactive-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const language of ['en', 'fr']) {
    mkdirSync(join(root, language), { recursive: true });
    writeFileSync(join(root, language, 'keys.json'), JSON.stringify({
      status: 'Inactive',
      description: 'Inactive API key',
      message: 'This key is inactive',
    }));
  }
  const { report } = runAudit({ locale: 'fr', localesDir: root, writeReport: false });
  assert.equal(report.namespaces.length, 1);
  assert.deepEqual(report.namespaces[0].untranslated.map(({ key }) => key), [
    'description', 'message',
  ]);
});

for (const locale of ['pt', 'fr']) {
  test(`${locale} service principal settings pass the locale quality audit`, () => {
    const { report } = runAudit({
      locale,
      namespaceFilter: new Set(['msp/settings']),
      writeReport: false,
    });
    assert.equal(report.namespaces.length, 1);
    const result = report.namespaces[0];
    assert.ok(result.keyCount > 0);
    assert.deepEqual(result.structuralErrors, []);
    assert.deepEqual(result.untranslated, []);
    assert.deepEqual(result.forbiddenViolations, []);
  });
}

for (const locale of ['fr', 'nl']) {
  test(`${locale} service request mapping copy passes the locale quality audit`, () => {
    const { report } = runAudit({
      locale,
      namespaceFilter: new Set(['msp/service-requests']),
      writeReport: false,
    });
    assert.equal(report.namespaces.length, 1);
    const result = report.namespaces[0];
    assert.ok(result.keyCount > 0);
    assert.deepEqual(result.structuralErrors, []);
    assert.deepEqual(result.untranslated, []);
    assert.deepEqual(result.forbiddenViolations, []);
  });
}

for (const locale of ['es', 'nl']) {
  test(`${locale} shared-project unavailable copy follows the formal register`, () => {
    const { report } = runAudit({
      locale,
      namespaceFilter: new Set(['msp/licensing']),
      writeReport: false,
    });
    const namespace = report.namespaces[0];
    assert.equal(namespace.keyCount > 0, true);
    assert.deepEqual(namespace.structuralErrors, []);
    assert.deepEqual(namespace.untranslated, []);
    assert.deepEqual(namespace.forbiddenViolations, []);
  });
}

for (const locale of ['pt', 'it']) {
  test(`${locale} time entry copy passes the locale quality audit`, () => {
    const { report } = runAudit({
      locale,
      namespaceFilter: new Set(['msp/time-entry']),
      writeReport: false,
    });
    assert.equal(report.namespaces.length, 1);
    const result = report.namespaces[0];
    assert.ok(result.keyCount > 0);
    assert.deepEqual(result.structuralErrors, []);
    assert.deepEqual(result.untranslated, []);
    assert.deepEqual(result.forbiddenViolations, []);
  });
}

for (const locale of ['pt', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'sv', 'af']) {
  test(`${locale} RMM alert predicate editor copy passes the locale quality audit`, () => {
    const { report } = runAudit({
      locale,
      namespaceFilter: new Set(['msp/integrations']),
      writeReport: false,
    });
    const result = report.namespaces[0];
    assert.ok(result.keyCount > 0);
    assert.deepEqual(result.structuralErrors, []);
    assert.deepEqual(result.untranslated, []);
    assert.deepEqual(result.forbiddenViolations, []);
  });
}

for (const [locale, action] of [
  ['es', /diagnóstico/],
  ['nl', /Voer een diagnose uit/],
  ['af', /Voer diagnostiek uit/],
]) {
  test(`${locale} Entra preview failure offers diagnostics in the product register`, () => {
    const pack = JSON.parse(readFileSync(new URL(
      `../../../server/public/locales/${locale}/msp/integrations.json`, import.meta.url,
    ), 'utf8'));
    assert.match(pack.integrations.entra.pilot.errors.preflightFailed, action);

    const { report } = runAudit({
      locale,
      namespaceFilter: new Set(['msp/integrations']),
      writeReport: false,
    });
    const key = 'integrations.entra.pilot.errors.preflightFailed';
    assert.deepEqual(report.namespaces[0].forbiddenViolations.filter((finding) => finding.key === key), []);
  });
}

for (const locale of ['pt', 'es', 'fr', 'it']) {
  test(`${locale} duration audit accepts unit symbols but rejects English duration prose`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'schedule-duration-audit-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const language of ['en', locale]) {
      const schedule = JSON.parse(readFileSync(new URL(
        `../../../server/public/locales/${language}/msp/schedule.json`, import.meta.url,
      ), 'utf8'));
      mkdirSync(join(root, language, 'msp'), { recursive: true });
      writeFileSync(join(root, language, 'msp/schedule.json'), JSON.stringify({
        duration: schedule.entryPopup.duration,
        englishHours: '{{count}} hours',
        englishHoursMinutes: '{{hours}} hours {{minutes}} minutes',
        englishSuffix: '{{count}} h remaining',
        englishPrefix: 'Duration: {{hours}} h {{minutes}} min',
      }));
    }

    const { report } = runAudit({ locale, localesDir: root, writeReport: false });
    assert.deepEqual(report.namespaces[0].untranslated.map(({ key }) => key), [
      'englishHours', 'englishHoursMinutes', 'englishSuffix', 'englishPrefix',
    ]);
    assert.equal(report.summary.forbiddenViolationCount, 0);
  });
}

for (const namespace of ['client-portal', 'msp/contacts', 'msp/licensing']) {
  test(`Brazilian Portuguese ${namespace} copy passes the locale quality audit`, () => {
    const { report } = runAudit({
      locale: 'pt',
      namespaceFilter: new Set([namespace]),
      writeReport: false,
    });
    assert.equal(report.namespaces.length, 1);
    const result = report.namespaces[0];
    assert.ok(result.keyCount > 0);
    assert.deepEqual(result.structuralErrors, []);
    assert.deepEqual(result.untranslated, []);
    assert.deepEqual(result.forbiddenViolations, []);
  });
}

test('Polish tax settings pass the locale quality audit', () => {
  const { report } = runAudit({
    locale: 'pl',
    namespaceFilter: new Set(['msp/billing-settings']),
    writeReport: false,
  });
  assert.equal(report.namespaces.length, 1);
  const namespace = report.namespaces[0];
  assert.ok(namespace.keyCount > 0);
  assert.deepEqual(namespace.structuralErrors, []);
  assert.deepEqual(namespace.untranslated.filter(({ key }) => key.startsWith('tax.')), []);
  assert.deepEqual(namespace.forbiddenViolations.filter(({ key }) => key.startsWith('tax.')), []);
});

test('Brazilian Portuguese rejects the European contacto spelling in singular and plural', () => {
  const glossary = JSON.parse(readFileSync(new URL('../pt/glossary.json', import.meta.url), 'utf8'));
  const matchers = forbiddenMatchers(glossary);

  assert.deepEqual(findForbiddenTerms('Criar um contacto de confiança', matchers).map((item) => item.preferred), ['contato']);
  assert.deepEqual(findForbiddenTerms('Criar contactos para novos remetentes', matchers).map((item) => item.preferred), ['contatos']);
  assert.deepEqual(findForbiddenTerms('Criar contatos para novos remetentes', matchers), []);

  const { report } = runAudit({
    locale: 'pt',
    namespaceFilter: new Set(['msp/clients']),
    writeReport: false,
  });
  assert.equal(report.namespaces.length, 1);
  assert.deepEqual(report.namespaces[0].forbiddenViolations, []);
});

test('identical allowlist matches exact, locale-folded, and pattern values', () => {
  const allowlist = allowlistMatchers({
    dialect: 'de-DE',
    identicalAllowlist: {
      exact: ['Status'],
      caseInsensitive: ['Webhook'],
      patterns: ['^API v\\d+$'],
    },
  });

  assert.equal(allowlist.isAllowed('Status'), true);
  assert.equal(allowlist.isAllowed('WEBHOOK'), true);
  assert.equal(allowlist.isAllowed('API v2'), true);
  assert.equal(allowlist.isAllowed('Save'), false);
});

test('forbidden matching respects Unicode word boundaries and case folding', () => {
  const matchers = forbiddenMatchers({
    dialect: 'de-DE',
    forbiddenTerms: [{ term: 'job', preferred: 'Auftrag', reason: 'fixture' }],
  });

  assert.deepEqual(findForbiddenTerms('Ein JOB ist bereit.', matchers), [
    { term: 'job', preferred: 'Auftrag', reason: 'fixture' },
  ]);
  assert.deepEqual(findForbiddenTerms('Job-Verlauf', matchers).map((item) => item.term), ['job']);
  assert.deepEqual(findForbiddenTerms('Jobcenter', matchers), []);
});

test('placeholder contents never trip forbidden terms', () => {
  const matchers = forbiddenMatchers({
    dialect: 'nl-NL',
    forbiddenTerms: [{ term: 'email', preferred: 'e-mail', reason: 'fixture' }],
  });

  assert.deepEqual(findForbiddenTerms('Stuur naar {{email}}', matchers), []);
  assert.deepEqual(findForbiddenTerms('Stuur een email naar {{email}}', matchers).map((item) => item.term), ['email']);
});

test('enWhen scopes a ban to keys whose English source matches', () => {
  const matchers = forbiddenMatchers({
    dialect: 'nl-NL',
    forbiddenTerms: [
      { term: 'cliënt', preferred: 'klant', reason: 'fixture', enWhen: '\\bclients?\\b' },
    ],
  });

  assert.deepEqual(
    findForbiddenTerms('Selecteer een cliënt', matchers, 'nl-NL', 'Select a client').map((item) => item.term),
    ['cliënt'],
  );
  assert.deepEqual(findForbiddenTerms('De cliënt van de advocaat', matchers, 'nl-NL', 'The lawyer’s customer'), []);
  assert.deepEqual(findForbiddenTerms('De cliënt', matchers, 'nl-NL', undefined), []);
});

test('unless masks legitimate value-side spans like branded compounds', () => {
  const matchers = forbiddenMatchers({
    dialect: 'fr-FR',
    forbiddenTerms: [
      { term: 'dashboard', preferred: 'tableau de bord', reason: 'fixture', unless: '\\b(?:stripe|ninjaone) dashboard\\b' },
    ],
  });

  assert.deepEqual(findForbiddenTerms('Ouvrez le Stripe Dashboard', matchers), []);
  assert.deepEqual(findForbiddenTerms('Ouvrez le dashboard', matchers).map((item) => item.term), ['dashboard']);
  assert.deepEqual(findForbiddenTerms('Voir https://dashboard.stripe.com maintenant', matchers), []);
});

test('leaf collection preserves arrays and scalar values at dotted keys', () => {
  const leaves = collectLeaves({
    actions: { save: 'Save', retry: true },
    choices: ['one', 'two'],
    count: 3,
  });

  assert.deepEqual([...leaves], [
    ['actions.save', 'Save'],
    ['actions.retry', true],
    ['choices', ['one', 'two']],
    ['count', 3],
  ]);
});

test('review lookup accepts boolean and object ledger entries', () => {
  const state = {
    reviewed: {
      common: {
        direct: true,
        detailed: { reviewed: true },
        pending: { reviewed: false },
      },
    },
  };

  assert.equal(isReviewed(state, 'common', 'direct'), true);
  assert.equal(isReviewed(state, 'common', 'detailed'), true);
  assert.equal(isReviewed(state, 'common', 'pending'), false);
  assert.equal(isReviewed(state, 'common', 'missing'), false);
});

test('missing review state defaults to the requested locale', () => {
  const state = loadReviewState(join(tmpdir(), `missing-review-state-${process.pid}.json`), 'nl');
  assert.deepEqual(state, { version: 1, locale: 'nl', reviewed: {} });
});

test('baseline comparison fails only counts that regress', () => {
  const report = {
    summary: {
      untranslatedCount: 3,
      forbiddenViolationCount: 1,
      unreviewedCount: 8,
    },
    namespaces: [{ structuralErrors: [{ type: 'missing-file' }] }],
  };
  const comparison = compareBaseline(report, {
    counts: { untranslated: 2, forbidden: 1, unreviewed: 10, structural: 1 },
  });

  assert.equal(comparison.regressed, true);
  assert.deepEqual(comparison.deltas.untranslated, { baseline: 2, current: 3, delta: 1 });
  assert.deepEqual(comparison.deltas.forbidden, { baseline: 1, current: 1, delta: 0 });
  assert.deepEqual(comparison.deltas.unreviewed, { baseline: 10, current: 8, delta: -2 });
  assert.deepEqual(comparison.deltas.structural, { baseline: 1, current: 1, delta: 0 });
});

test('untranslated UI JSON output drains before exit', () => {
  const script = fileURLToPath(new URL('../find-untranslated-ui.cjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--json'], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(Array.isArray(report.high), true);
  assert.equal(Array.isArray(report.partial), true);
});

test('inventory pack passes the audit in every locale, with the RMA {{id}} title kept verbatim', () => {
  const registry = JSON.parse(readFileSync(new URL('../locales.registry.json', import.meta.url), 'utf8'));
  for (const locale of Object.keys(registry)) {
    const pack = JSON.parse(readFileSync(new URL(
      `../../../server/public/locales/${locale}/features/inventory.json`, import.meta.url,
    ), 'utf8'));
    assert.equal(pack.rma.detail.title, 'RMA {{id}}', `${locale}: RMA acronym title stays identical`);

    const { report } = runAudit({ locale, namespaceFilter: new Set(['features/inventory']), writeReport: false });
    assert.equal(report.namespaces.length, 1, `${locale}: expected the inventory namespace`);
    const [inventory] = report.namespaces;
    assert.deepEqual(inventory.untranslated, [], `${locale}: English left in inventory`);
    assert.deepEqual(inventory.forbiddenViolations, [], `${locale}: glossary violations in inventory`);
  }
});

test('migration settings copy passes glossary and untranslated audit in every locale', () => {
  const registry = JSON.parse(readFileSync(new URL('../locales.registry.json', import.meta.url), 'utf8'));
  for (const locale of Object.keys(registry)) {
    const { report } = runAudit({ locale, namespaceFilter: new Set(['msp/settings']), writeReport: false });
    assert.equal(report.namespaces.length, 1, `${locale}: expected the msp/settings namespace`);
    const [settings] = report.namespaces;
    assert.deepEqual(
      settings.untranslated.filter(({ key }) => key.startsWith('importExport.migration.')),
      [],
      `${locale}: English left in importExport.migration`,
    );
    assert.deepEqual(
      settings.forbiddenViolations.filter(({ key }) => key.startsWith('importExport.migration.')),
      [],
      `${locale}: glossary violations in importExport.migration`,
    );
  }
});

test('client portal checkout ledger strings carry no English in any audited locale', () => {
  const registry = JSON.parse(readFileSync(new URL('../locales.registry.json', import.meta.url), 'utf8'));
  for (const locale of Object.keys(registry)) {
    const { report, skipped } = runAudit({ locale, namespaceFilter: new Set(['client-portal']), writeReport: false });
    assert.ok(!skipped, `${locale}: audit skipped`);
    const leftovers = report.namespaces
      .flatMap((ns) => ns.untranslated ?? [])
      .filter((entry) => entry.key === 'nav.checkouts' || entry.key.startsWith('checkouts.'))
      .map((entry) => entry.key);
    assert.deepEqual(leftovers, [], `${locale}: checkout ledger strings still English`);
  }
});

const SCANNER = fileURLToPath(new URL('../find-untranslated-ui.cjs', import.meta.url));

// The literals the sweep reports for one component, as `kind [detail] text`.
function sweep(t, source) {
  const root = mkdtempSync(join(tmpdir(), 'hardcoded-sweep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'Screen.tsx');
  writeFileSync(file, source);
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCANNER, `--file=${file}`], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  return [...stdout.matchAll(/^ {2}L\d+ {2}\[(.*?)\] {2}(.*)$/gm)].map((m) => m[2]).sort();
}

// Whether CI accepts the component.
function gate(t, source) {
  const root = mkdtempSync(join(tmpdir(), 'hardcoded-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'Screen.tsx');
  writeFileSync(file, source);
  return spawnSync(process.execPath, [SCANNER, `--file=${file}`, '--fail-on-high'], { encoding: 'utf8' }).status;
}

const wired = (jsx) => `const { t } = useTranslation('common');\nexport const Screen = () => (\n${jsx}\n);`;

for (const [shape, jsx] of [
  ['page text', '<div>\n  Printer offline\n</div>'],
  ['a label', '<Input\n  placeholder="Printer name"\n/>'],
  ['a label with a value in it', '<Input\n  title={`Printer ${name}`}\n/>'],
  ['page text with a value in it', '<b>\n  {`Printer ${name} is offline`}\n</b>'],
  ['text after a bullet', '<li>• Printer offline</li>'],
  ['a label inside rows.push()', '<>{rows.push(<Row title="Printer offline" />)}</>'],
]) {
  test(`the gate rejects ${shape} in a component that already translates`, (t) => {
    assert.equal(gate(t, wired(jsx)), 1);
  });
}

test('the gate accepts a component whose text goes through t()', (t) => {
  assert.equal(gate(t, wired("<Input placeholder={t('printer.name', 'Printer name')} />")), 0);
});

test('the gate leaves option tables and stored values to the report', (t) => {
  const source = `const LABELS = { open: 'Printer online' };\n${wired('<b>{LABELS[state]}</b>')}`;
  assert.deepEqual(sweep(t, source), ['Printer online']);
  assert.equal(gate(t, source), 0);
});

for (const [shape, jsx] of [
  ['on the line above page text', '<div>\n  {/* i18n-literal: product name */}\n  Printer Hub\n</div>'],
  ['on the line above a label', '<Input\n  // i18n-literal: product name\n  title="Printer Hub"\n/>'],
  ['on the same line', '<Input\n  title="Printer Hub" // i18n-literal: product name\n/>'],
]) {
  test(`an i18n-literal comment ${shape} exempts it`, (t) => {
    assert.equal(gate(t, wired(jsx)), 0);
  });
}

for (const [shape, jsx] of [
  ['without a reason', '<div>\n  {/* i18n-literal: */}\n  Printer Hub\n</div>'],
  ['two lines away', '<div>\n  {/* i18n-literal: product name */}\n  <hr />\n  <b>Printer Hub</b>\n</div>'],
  ['already used by another literal', '<div>\n  {/* i18n-literal: product name */}\n  <Row title="Printer Hub" label="Printer offline" />\n</div>'],
]) {
  test(`an i18n-literal comment ${shape} exempts nothing`, (t) => {
    assert.equal(gate(t, wired(jsx)), 1);
  });
}

for (const [shape, source] of [
  ['a product name on the shared list', wired('<Card title="Datto RMM">Microsoft Entra</Card>')],
  ['the type of a contract line or a service', wired('<Picker lineType="Fixed" serviceType="Usage" />')],
  ['the automation label of a ReflectionContainer', wired('<ReflectionContainer id="tickets" label="Ticketing dashboard" />')],
  ['an intersection type after a generic', `type Props = Array<Pick<Row, 'id'> & Partial<Pick<Row, 'tags'>>>;\n${wired('<b>{x}</b>')}`],
  ['a generic type alias after a component', `${wired('<b>{x}</b>')}\nfunction f() { return 1; }\ntype RowProps<T> = { row: T };`],
]) {
  test(`the sweep ignores ${shape}`, (t) => {
    assert.deepEqual(sweep(t, source), []);
  });
}

test('the sweep still reports copy next to a list name', (t) => {
  assert.deepEqual(sweep(t, wired('<Card title="Datto RMM is offline" />')), ['Datto RMM is offline']);
});

for (const [shape, source] of [
  ['an alias from useTranslation', `
    const { t: tCommon, i18n } = useTranslation('common');
    toast(tCommon('actions.done', 'Saved your changes'));`],
  ['an alias from an awaited server translation', `
    const { t: tServer } = await getServerTranslation(undefined, 'common');
    toast(tServer('actions.done', 'Saved your changes'));`],
  ['a function from getFixedT', `
    const browserT = i18n.getFixedT(language, 'common');
    toast(browserT('actions.done', 'Saved your changes'));`],
  ['a parameter typed TFunction', `
    function status(translate2: TFunction) { return translate2('actions.done', 'Saved your changes'); }`],
  ['an arrow helper with a key prefix', `
    const { t } = useTranslation('features/projects');
    const linkT = (key: string, fallback: string, options?: Options) => t(\`links.\${key}\`, { defaultValue: fallback, ...options });
    toast(linkT('done', 'Saved your changes'));`],
  ['a useCallback helper', `
    const { t } = useTranslation('features/projects');
    const linkT = useCallback((key: string, fallback: string): string => {
      return t(key, { defaultValue: fallback });
    }, [t]);
    toast(linkT('done', 'Saved your changes'));`],
  ['a function helper', `
    const { t } = useTranslation('features/projects');
    function linkT(key: string, fallback: string) { return t(\`links.\${key}\`, fallback); }
    toast(linkT('done', 'Saved your changes'));`],
  ['a helper that calls another helper', `
    const { t: tReports } = useTranslation('msp/reports');
    const add = (key: string, fallback: string) => rows.push(label(key, fallback));
    const label = (key: string, fallback: string) => tReports(\`rows.\${key}\`, fallback);
    add('done', 'Saved your changes');`],
]) {
  test(`hardcoded-English sweep follows ${shape}`, (t) => {
    assert.deepEqual(sweep(t, source), []);
  });
}

test('hardcoded-English sweep still reports copy next to renamed translate functions', (t) => {
  assert.deepEqual(sweep(t, `
    const { t: tCommon } = useTranslation('common');
    const { t: fromElsewhere } = somethingElse();
    const linkT = (key: string, fallback: string) => tCommon(\`links.\${key}\`, fallback);
    const label = (value: string) => value.trim();
    const lookup = (name: string, fallback: string) => fallback || tCommon('actions.done');
    label('Hello world');
    lookup('done', 'Nobody translated this');
    fromElsewhere('done', 'Not from a translation hook');
    setError('Failed to load the list');
    handleError(err, 'Failed to save the list');
    const columns = [{ label: 'Column heading' }];
    return <div title="Panel title">Visible text<b>{linkT('ok', 'Translated')}</b></div>;
  `), [
    'Column heading',
    'Failed to load the list',
    'Failed to save the list',
    'Hello world',
    'Nobody translated this',
    'Not from a translation hook',
    'Panel title',
    'Visible text',
  ]);
});

test('hardcoded-English sweep does not read program code as a text node', (t) => {
  assert.deepEqual(sweep(t, `
    class RequestError {}
    class LoadingQueue { run() {} }
    const wrap = <T,>(value: T): Partial<Row> => { return value as Omit<Row, 'id'>; };
    const columns = { a: 1 } as Partial<Row>;
    type Local = { a: 1 } & Pick<Row, 'id'>;
    if (result.error) { fail(); } else if (result.success) { done(); }
    if (ready) { start(); } if (seen.has(result.name)) { stop(); }
    const next = ready ? ({ a: 1 } as OpenWorkState) : ({ a: 2 } as OpenWorkState);
    const nodes = [{ data: { a: 1 } as Office365NodeData, position: { x: 0 } }];
    return <p>{columns}</p>;
  `), []);
});

test('hardcoded-English sweep still reports text that resembles program code', (t) => {
  assert.deepEqual(sweep(t, `
    const { t } = useTranslation('common');
    return (
      <section>
        <p>If you save as draft, nothing is sent</p>
        <p>{count} if (and only if) the client agrees to {name}</p>
        <p><b>{name}</b> as Draft<br /></p>
        <p>Assigned to <Name>{name}</Name></p>
        <p>Open <Icon /></p>
        <p>{count} class Members {name}</p>
        <p>{name} as Reviewer, {role}</p>
        <p>{count} as LoadingQueue {name}</p>
      </section>
    );
  `), [
    'Assigned to',
    'If you save as draft, nothing is sent',
    'Open',
    'as Draft',
    'as LoadingQueue',
    'as Reviewer,',
    'class Members',
    'if (and only if) the client agrees to',
  ].sort());
});
