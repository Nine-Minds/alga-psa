import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const translationsRoot = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const { allowlistMatchers, findForbiddenTerms, forbiddenMatchers } = require('../lib/translation-utils.cjs');
const registry = JSON.parse(readFileSync(join(translationsRoot, 'locales.registry.json'), 'utf8'));
const schema = JSON.parse(readFileSync(join(translationsRoot, 'lib/glossary.schema.json'), 'utf8'));

function nonEmptyString(value, message) {
  assert.equal(typeof value, 'string', message);
  assert.notEqual(value.trim(), '', message);
}

function localizedTerm(entry, locale) {
  if (typeof entry.term === 'string') return entry.term;
  if (locale === 'pt' && typeof entry['pt-br-term'] === 'string') return entry['pt-br-term'];
  if (typeof entry[`${locale}-term`] === 'string') return entry[`${locale}-term`];
  const key = Object.keys(entry).find((name) => name !== 'en-term' && /^[a-z]{2}(?:-[a-z]{2})?-term$/.test(name));
  return key ? entry[key] : undefined;
}

function assertConformsToGlossaryShape(glossary, locale) {
  for (const field of ['locale', 'dialect', 'displayName', 'description']) {
    nonEmptyString(glossary[field], `${locale}: ${field} must be a non-empty string`);
  }
  for (const field of ['domainTerms', 'forbiddenTerms', 'dialectRules']) {
    assert.ok(Array.isArray(glossary[field]), `${locale}: ${field} must be an array`);
  }

  for (const entry of glossary.domainTerms) {
    nonEmptyString(entry.id, `${locale}: domain term id is required`);
    nonEmptyString(entry['en-term'], `${locale}:${entry.id} en-term is required`);
    nonEmptyString(localizedTerm(entry, locale), `${locale}:${entry.id} localized term is required`);
    nonEmptyString(entry.notes, `${locale}:${entry.id} notes are required`);
  }
  for (const entry of glossary.forbiddenTerms) {
    nonEmptyString(entry.term, `${locale}: forbidden term is required`);
    nonEmptyString(entry.preferred, `${locale}:${entry.term} preferred is required`);
    nonEmptyString(entry.reason, `${locale}:${entry.term} reason is required`);
  }
  for (const entry of glossary.dialectRules) {
    nonEmptyString(entry.id, `${locale}: dialect rule id is required`);
    nonEmptyString(entry.rule, `${locale}:${entry.id} rule is required`);
    nonEmptyString(entry.notes, `${locale}:${entry.id} notes are required`);
  }

  assert.equal(typeof glossary.identicalAllowlist, 'object', `${locale}: identicalAllowlist is required`);
  for (const field of ['exact', 'caseInsensitive', 'patterns']) {
    assert.ok(Array.isArray(glossary.identicalAllowlist[field]), `${locale}: allowlist ${field} must be an array`);
    for (const value of glossary.identicalAllowlist[field]) {
      assert.equal(typeof value, 'string', `${locale}: allowlist ${field} values must be strings`);
    }
  }
  assert.equal(typeof glossary.identicalAllowlist.notes, 'string', `${locale}: allowlist notes must be a string`);
}

test('glossary schema is valid JSON and describes an object', () => {
  assert.equal(schema.type, 'object');
  assert.ok(Array.isArray(schema.required));
  assert.ok(schema.required.includes('domainTerms'));
  assert.ok(schema.required.includes('identicalAllowlist'));
});

for (const [locale, config] of Object.entries(registry)) {
  test(`${locale} glossary conforms to the shared schema and invariants`, (t) => {
    const glossaryPath = join(repoRoot, config.dir, config.glossary);
    if (!existsSync(glossaryPath)) {
      t.skip(`${locale}: glossary not found at ${glossaryPath}`);
      return;
    }

    let glossary;
    assert.doesNotThrow(() => {
      glossary = JSON.parse(readFileSync(glossaryPath, 'utf8'));
    }, `${locale}: glossary must be valid JSON`);
    assertConformsToGlossaryShape(glossary, locale);
    assert.equal(glossary.locale, locale);
    assert.equal(glossary.dialect, config.dialect);

    const fold = (value) => value.trim().toLocaleLowerCase(config.dialect);
    const domainTerms = new Set(glossary.domainTerms.map((entry) => fold(localizedTerm(entry, locale))));
    for (const entry of glossary.forbiddenTerms) {
      assert.equal(entry.term, entry.term.toLocaleLowerCase(config.dialect), `${locale}: forbidden term must be lowercase: ${entry.term}`);
      if (!entry.enWhen) {
        // enWhen-scoped bans may legitimately overlap a domain term: the word is
        // correct in its own sense and banned only under a different English source
        // (es "presupuesto" = budget, banned when the source is a sales quote).
        assert.equal(domainTerms.has(fold(entry.term)), false, `${locale}: ${entry.term} is both a domain and forbidden term`);
      }
    }

    for (const pattern of glossary.identicalAllowlist.patterns) {
      assert.doesNotThrow(() => new RegExp(pattern, 'u'), `${locale}: invalid allowlist pattern: ${pattern}`);
    }
  });

  test(`${locale} allowlist accepts placeholder-only formulas`, (t) => {
    const glossaryPath = join(repoRoot, config.dir, config.glossary);
    if (!existsSync(glossaryPath)) {
      t.skip(`${locale}: glossary not found at ${glossaryPath}`);
      return;
    }
    const glossary = JSON.parse(readFileSync(glossaryPath, 'utf8'));
    const allowlist = allowlistMatchers(glossary, config.dialect);

    // Pure interpolation formulas have no translatable words, so a locale value
    // identical to English is correct and must not be reported as untranslated.
    for (const formula of [
      '{{count}} × {{rate}} = {{amount}}',
      '{{serviceName}}: {{quantity}} × {{rate}} = {{amount}}',
      '{{start}} - {{end}}',
      '{{current}} → {{next}} / {{unit}} · {{source}}',
    ]) {
      assert.equal(allowlist.isAllowed(formula), true, `${locale}: ${formula} should be allowlisted`);
    }
    assert.equal(allowlist.isAllowed('{{count}} × catalog price'), false, `${locale}: prose must not be allowlisted`);
  });
}

test('nl allowlist accepts the Dutch copula "is" without admitting English sentences', () => {
  const config = registry.nl;
  const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
  const allowlist = allowlistMatchers(glossary, config.dialect);

  // The condition builder's "equals" operator reads "is" in both English and Dutch.
  assert.equal(allowlist.isAllowed('is'), true);
  assert.equal(allowlist.isAllowed('is not'), false);
  assert.equal(allowlist.isAllowed('Builder'), false);
});

test('ticket conversation audience strings use the formal register in es and nl', () => {
  // Formal-register locales must not ship informal address in new conversation
  // audience copy (es "tienes", nl "je"); the glossary forbids both.
  const cases = {
    es: ['conversation.shared.errors.forbidden'],
    nl: ['conversation.audience.required', 'errors.comment.audienceRequired'],
  };
  const lookup = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/features/tickets.json'), 'utf8'));

  for (const [locale, keys] of Object.entries(cases)) {
    const config = registry[locale];
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    const matchers = forbiddenMatchers(glossary, config.dialect);
    const strings = JSON.parse(readFileSync(join(repoRoot, `server/public/locales/${locale}/features/tickets.json`), 'utf8'));
    for (const key of keys) {
      const value = lookup(strings, key);
      nonEmptyString(value, `${locale}: features/tickets:${key} must exist`);
      const hits = findForbiddenTerms(value, matchers, config.dialect, lookup(en, key), `features/tickets:${key}`);
      assert.deepEqual(hits.map((hit) => hit.term), [], `${locale}: features/tickets:${key} = ${value}`);
    }
  }
});

test('Spanish quote acceptance title uses the glossary term for a sales quote', () => {
  const locale = 'es';
  const config = registry[locale];
  const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
  const matchers = forbiddenMatchers(glossary, config.dialect);
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/documents.json'), 'utf8'));
  const strings = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/es/documents.json'), 'utf8'));
  const source = en.labels.quoteAcceptance.title;
  const translation = strings.labels.quoteAcceptance.title;

  nonEmptyString(translation, 'es: documents:labels.quoteAcceptance.title must exist');
  assert.deepEqual(
    findForbiddenTerms(translation, matchers, config.dialect, source, 'documents:labels.quoteAcceptance.title'),
    [],
    `es: documents:labels.quoteAcceptance.title = ${translation}`,
  );
});

test('Microsoft calendar provider strings respect every locale glossary', () => {
  // The bring-your-own Microsoft app copy talks about single-/multitenant apps and
  // the directory (tenant) ID; locales must render "tenant" with the glossary term
  // (e.g. pl "organizacja", never "dzierżawa").
  const lookup = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);
  const leaves = (node, prefix) => Object.entries(node).flatMap(([name, value]) => {
    const key = `${prefix}.${name}`;
    return typeof value === 'string' ? [key] : leaves(value, key);
  });
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/msp/calendar.json'), 'utf8'));
  const keys = leaves(lookup(en, 'calendar.providers.microsoft'), 'calendar.providers.microsoft');
  assert.ok(keys.includes('calendar.providers.microsoft.setup.tenancy'), 'en: tenancy copy must exist');

  for (const [locale, config] of Object.entries(registry)) {
    if (locale === 'en' || !config.glossary) continue;
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    const matchers = forbiddenMatchers(glossary, config.dialect);
    const strings = JSON.parse(readFileSync(join(repoRoot, `server/public/locales/${locale}/msp/calendar.json`), 'utf8'));
    for (const key of keys) {
      const value = lookup(strings, key);
      nonEmptyString(value, `${locale}: msp/calendar:${key} must exist`);
      const hits = findForbiddenTerms(value, matchers, config.dialect, lookup(en, key), `msp/calendar:${key}`);
      assert.deepEqual(hits.map((hit) => hit.term), [], `${locale}: msp/calendar:${key} = ${value}`);
    }
  }
});

test('policy administration strings respect every locale glossary and leave no English behind', () => {
  // Closed bundles, client portfolios and denial explanations talk about users,
  // records and contacts; pt must use the Brazilian forms (usuário, registro,
  // contatos), and no locale may ship an English label such as nl "Tags".
  const lookup = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);
  const leaves = (node, prefix) => Object.entries(node).flatMap(([name, value]) => {
    const key = `${prefix}.${name}`;
    return typeof value === 'string' ? [key] : leaves(value, key);
  });
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/msp/admin.json'), 'utf8'));
  const keys = leaves(lookup(en, 'policyManagement'), 'policyManagement');
  for (const required of [
    'policyManagement.editor.baseline.previewIntro',
    'policyManagement.simulator.explanations.clientPortfolio',
    'policyManagement.portfolio.empty',
    'policyManagement.resourceTypes.contact',
    'policyManagement.resourceTypes.tag',
  ]) {
    assert.ok(keys.includes(required), `en: ${required} must exist`);
  }

  for (const [locale, config] of Object.entries(registry)) {
    if (locale === 'en' || !config.glossary) continue;
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    const matchers = forbiddenMatchers(glossary, config.dialect);
    const allowlist = allowlistMatchers(glossary, config.dialect);
    const strings = JSON.parse(readFileSync(join(repoRoot, `server/public/locales/${locale}/msp/admin.json`), 'utf8'));
    for (const key of keys) {
      const value = lookup(strings, key);
      const enValue = lookup(en, key);
      nonEmptyString(value, `${locale}: msp/admin:${key} must exist`);
      const hits = findForbiddenTerms(value, matchers, config.dialect, enValue, `msp/admin:${key}`);
      assert.deepEqual(hits.map((hit) => hit.term), [], `${locale}: msp/admin:${key} = ${value}`);
      assert.ok(
        value.trim() !== enValue.trim() || allowlist.isAllowed(value),
        `${locale}: msp/admin:${key} is still English: ${value}`,
      );
    }
  }
});

// Hour-bucket bans ("bucket" -> prepaid hour pool) must not fire on object-storage
// copy, where "bucket" is the S3 term and the hour-pool rendering would be wrong.
const objectStorageEn =
  'When a document is attached by URL, AlgaPSA only downloads it from the hosts listed here. Prefer bucket-specific hosts like acme-uploads.s3.us-east-1.amazonaws.com over generic ones.';
const hourBucketEn = 'Bucket hours remaining for this contract line';

for (const locale of ['de', 'es', 'fr', 'it', 'nl', 'pl']) {
  test(`${locale} hour-bucket bans ignore object-storage buckets but still catch hour buckets`, () => {
    const config = registry[locale];
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    const matchers = forbiddenMatchers(glossary, config.dialect);
    const value = 'bucket';

    assert.deepEqual(
      findForbiddenTerms(`acme-uploads ${value}`, matchers, config.dialect, objectStorageEn, 'msp/settings:fixture'),
      [],
      `${locale}: storage bucket copy must not trip the hour-bucket ban`,
    );
    assert.ok(
      findForbiddenTerms(`${value} 10h`, matchers, config.dialect, hourBucketEn, 'msp/settings:fixture')
        .some((item) => item.term === 'bucket'),
      `${locale}: an untranslated hour bucket must still be flagged`,
    );
  });
}

test('it and pl allowlist the loanword "Host" as a field label', () => {
  for (const locale of ['it', 'pl']) {
    const config = registry[locale];
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    assert.equal(allowlistMatchers(glossary, config.dialect).isAllowed('Host'), true, `${locale}: Host`);
  }
});

test('seat technician settings strings respect every locale glossary and use Brazilian Portuguese', () => {
  // The seat technicians table and effective-access dialog in user administration.
  // pt is pt-BR: the glossary bans the singular European forms, but the matcher is
  // whole-word, so plural and progressive forms (utilizadores, registos,
  // "A verificar") must be kept out of these strings explicitly.
  const lookup = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);
  const leaves = (node, prefix) => Object.entries(node).flatMap(([name, value]) => {
    const key = `${prefix}.${name}`;
    return typeof value === 'string' ? [key] : leaves(value, key);
  });
  const findSection = (node, name, path = []) => {
    if (!node || typeof node !== 'object') return null;
    if (node[name] && typeof node[name] === 'object') return [...path, name].join('.');
    for (const [child, value] of Object.entries(node)) {
      const hit = findSection(value, name, [...path, child]);
      if (hit) return hit;
    }
    return null;
  };
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/msp/settings.json'), 'utf8'));
  const sectionKey = findSection(en, 'seatTechnicians');
  assert.ok(sectionKey, 'en: msp/settings seatTechnicians section must exist');
  const keys = leaves(lookup(en, sectionKey), sectionKey);
  for (const required of ['description', 'dialog.help', 'dialog.checking', 'dialog.noReasons']) {
    assert.ok(keys.includes(`${sectionKey}.${required}`), `en: ${sectionKey}.${required} must exist`);
  }
  const europeanPortuguese = /\b(?:utilizador(?:es)?|registos?|ecrã|ficheiros?|contactos?)\b|\bA verificar\b/i;

  for (const [locale, config] of Object.entries(registry)) {
    if (locale === 'en' || !config.glossary) continue;
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    const matchers = forbiddenMatchers(glossary, config.dialect);
    const strings = JSON.parse(readFileSync(join(repoRoot, `server/public/locales/${locale}/msp/settings.json`), 'utf8'));
    for (const key of keys) {
      const value = lookup(strings, key);
      nonEmptyString(value, `${locale}: msp/settings:${key} must exist`);
      const hits = findForbiddenTerms(value, matchers, config.dialect, lookup(en, key), `msp/settings:${key}`);
      assert.deepEqual(hits.map((hit) => hit.term), [], `${locale}: msp/settings:${key} = ${value}`);
      if (locale === 'pt') {
        assert.doesNotMatch(value, europeanPortuguese, `pt: msp/settings:${key} uses European Portuguese: ${value}`);
      }
    }
  }
});

test('workspace export uncarried-area and detail strings respect every locale glossary', () => {
  // Shown on the export result as the areas and details a package leaves behind;
  // af is formal ("u", never "jou"), like the rest of its settings copy.
  const lookup = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/msp/settings.json'), 'utf8'));
  const keys = ['uncarriedAreas', 'uncarriedDetails'].flatMap((section) => {
    const prefix = `importExport.export.${section}`;
    const node = lookup(en, prefix);
    assert.equal(typeof node, 'object', `en: msp/settings:${prefix} must exist`);
    return Object.keys(node).map((name) => `${prefix}.${name}`);
  });
  assert.ok(keys.includes('importExport.export.uncarriedDetails.shared_audience'));

  for (const [locale, config] of Object.entries(registry)) {
    if (locale === 'en' || !config.glossary) continue;
    const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
    const matchers = forbiddenMatchers(glossary, config.dialect);
    const strings = JSON.parse(readFileSync(join(repoRoot, `server/public/locales/${locale}/msp/settings.json`), 'utf8'));
    for (const key of keys) {
      const value = lookup(strings, key);
      nonEmptyString(value, `${locale}: msp/settings:${key} must exist`);
      const hits = findForbiddenTerms(value, matchers, config.dialect, lookup(en, key), `msp/settings:${key}`);
      assert.deepEqual(hits.map((hit) => hit.term), [], `${locale}: msp/settings:${key} = ${value}`);
    }
  }
});

test('Spanish quote price-required messages use cotización rather than presupuesto', () => {
  const locale = 'es';
  const config = registry[locale];
  const glossary = JSON.parse(readFileSync(join(repoRoot, config.dir, config.glossary), 'utf8'));
  const matchers = forbiddenMatchers(glossary, config.dialect);
  const en = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/en/msp/quotes.json'), 'utf8'));
  const es = JSON.parse(readFileSync(join(repoRoot, 'server/public/locales/es/msp/quotes.json'), 'utf8'));
  const lookup = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);

  for (const key of ['quoteForm.validation.priceRequired', 'errors.quote.priceRequired']) {
    const source = lookup(en, key);
    const translation = lookup(es, key);
    nonEmptyString(source, `en: msp/quotes:${key} must exist`);
    nonEmptyString(translation, `es: msp/quotes:${key} must exist`);
    assert.match(translation, /cotización/i, `es: msp/quotes:${key} should refer to cotización`);
    assert.deepEqual(
      findForbiddenTerms(translation, matchers, config.dialect, source, `msp/quotes:${key}`),
      [],
      `es: msp/quotes:${key} = ${translation}`,
    );
  }
});
