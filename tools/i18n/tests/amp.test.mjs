import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';
import { createInstance } from 'i18next';
import { collectLeaves, allowlistMatchers, forbiddenMatchers, findForbiddenTerms } from '../lib/translation-utils.cjs';
import { pseudoString } from '../lib/pseudo-locale.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const locales = ['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'af'];
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
const amp = (locale, namespace) => {
  if (namespace === 'controls') {
    const common = read(`server/public/locales/${locale}/common.json`);
    const clients = read(`server/public/locales/${locale}/msp/clients.json`);
    return {
      clearSelection: common.form.clearSelection,
      selected: common.form.selected,
      loadError: common.messages.loadError,
      searchClients: common.pickers.searchClients,
      noClientsFound: common.pickers.noClientsFound,
      inactive: clients.common.states.inactive,
      ...Object.fromEntries(['activeClients', 'inactiveClients', 'allClients', 'allTypes', 'companies', 'individuals', 'filterByStatus', 'filterByType', 'clientTypes'].map(key => [key, clients.clientsPage[key]])),
    };
  }
  const pack = read(`server/public/locales/${locale}/msp/${namespace}.json`);
  return namespace === 'settings' ? pack.importExport.migration : pack.coManaged.ampExport;
};
const tokens = text => (text.match(/\{\{[^}]+\}\}/g) ?? []).sort();
// These complete strings are legitimate shared vocabulary in these contexts.
const identical = { fr: { 'entities.work_impacts': 'Impacts' }, it: { 'upload.recordCaption': '(record: {{recordId}})' }, nl: { 'upload.recordCaption': '(record: {{recordId}})' } };
const pluralPattern = /_(zero|one|two|few|many|other)$/;

for (const locale of locales) {
  test(`AMP ${locale}: keys, interpolation, plural forms, glossary and real resources without fallback`, async () => {
    const glossary = read(`tools/i18n/${locale}/glossary.json`);
    const forbidden = forbiddenMatchers(glossary, glossary.dialect);
    const allowed = allowlistMatchers(glossary, glossary.dialect);
    for (const namespace of ['settings', 'licensing', 'controls']) {
      const source = collectLeaves(amp('en', namespace));
      const target = collectLeaves(amp(locale, namespace));
      const baseKeys = leaves => [...new Set([...leaves.keys()].map(key => key.replace(pluralPattern, '')))].sort();
      assert.deepEqual(baseKeys(target), baseKeys(source));
      const i18n = createInstance();
      await i18n.init({ lng: locale, fallbackLng: false, resources: { [locale]: { translation: amp(locale, namespace) } }, interpolation: { escapeValue: false } });
      const categories = new Set(Array.from({ length: 101 }, (_, count) => new Intl.PluralRules(locale).select(count)));
      categories.add('other');
      for (const [key, value] of source) {
        const base = key.replace(pluralPattern, '');
        const keys = pluralPattern.test(key) ? [...categories].map(category => `${base}_${category}`) : [key];
        for (const localKey of keys) {
          const translated = target.get(localKey);
          assert.equal(typeof translated, 'string', `${locale}:${localKey} is missing`);
          assert.ok(translated.trim(), `${locale}:${localKey} is empty`);
          assert.deepEqual(tokens(translated), tokens(value), `${locale}:${localKey} interpolation`);
          assert.deepEqual(findForbiddenTerms(translated, forbidden, glossary.dialect, value, `msp/${namespace}:importExport.migration.${localKey}`).map(hit => hit.term), [], `${locale}:${localKey} glossary`);
          assert.ok(translated !== value || allowed.isAllowed(translated) || identical[locale]?.[localKey] === translated, `${locale}:${localKey} unexpected English: ${translated}`);
          assert.ok(i18n.exists(localKey), `${locale}:${localKey} must resolve without English fallback`);
        }
        if (pluralPattern.test(key)) for (const count of [0, 1, 2, 5, 21, 100]) {
          const text = i18n.t(base, { count, sample: 'SOURCE', fields: 'CUSTOM', defaultValue: undefined });
          assert.notEqual(text, base, `${locale}:${base} plural resolution`);
          assert.ok(!text.includes('{{count}}'));
        }
      }
    }
  });
}

for (const locale of ['xx', 'yy']) test(`AMP ${locale} matches the repository pseudo-locale generator`, () => {
  for (const namespace of ['settings', 'licensing', 'controls']) {
    const target = collectLeaves(amp(locale, namespace));
    for (const [key, value] of collectLeaves(amp('en', namespace))) assert.equal(target.get(key), pseudoString(value, locale), `${locale}:${key}`);
  }
});
