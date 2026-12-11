import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];
const dir = path.resolve(__dirname, '../../../../../../public/locales');
const load = (locale: string) =>
  JSON.parse(fs.readFileSync(path.join(dir, locale, 'msp/service-requests.json'), 'utf8'));
const get = (obj: any, key: string) => key.split('.').reduce((node, part) => node?.[part], obj);

const NEW_KEYS = [
  'editor.execution.visibility.description',
  ...[
    'whatItIs', 'ruleShapeTitle', 'ruleShape', 'ruleAll', 'ruleNone', 'ruleSource', 'ruleEarlier', 'ruleHidden', 'ruleHiddenAnswers',
    'operatorsTitle', 'operatorsIntro', 'contextTitle', 'contextIntro', 'placeholders.clientId',
    'placeholders.contactId', 'placeholders.requesterUserId', 'timingTitle', 'timing', 'editionTitle', 'edition',
    'examplesTitle', 'examples.showWhen.title', 'examples.hideWhen.title', 'examples.clientScoped.title', 'examples.clientScoped.note', 'copy',
    'copied', 'copyFailed',
  ].map((suffix) => `editor.execution.advanced.help.${suffix}`),
];
const RENAMED_KEYS = [
  'editor.execution.visibility.title',
  'editor.execution.advanced.title',
  'editor.form.visibility.advancedJson',
];
const REMOVED_KEYS = [
  'editor.execution.visibility.config',
  'editor.execution.visibility.save',
  'messages.error.visibilityNotObject',
  'messages.error.visibilityInvalid',
];

describe('service-requests locale keys for the visibility help', () => {
  it.each(LOCALES)('%s has every new/renamed key and none of the removed ones', (locale) => {
    const data = load(locale);
    for (const key of [...NEW_KEYS, ...RENAMED_KEYS]) {
      expect(typeof get(data, key), `${locale}:${key}`).toBe('string');
      expect(get(data, key).length).toBeGreaterThan(0);
    }
    for (const key of REMOVED_KEYS) expect(get(data, key), `${locale}:${key}`).toBeUndefined();
    expect(get(data, 'editor.execution.advanced.save')).toBeTypeOf('string');
  });

  it('en carries the agreed titles', () => {
    const en = load('en');
    expect(get(en, 'editor.execution.visibility.title')).toBe('Who can see this form');
    expect(get(en, 'editor.execution.advanced.title')).toBe('Show or hide fields (advanced)');
    expect(get(en, 'editor.form.visibility.advancedJson')).toBe('Edit as JSON');
  });

  it('real locales translate the new titles (differ from en)', () => {
    const en = load('en');
    for (const locale of ['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv']) {
      const data = load(locale);
      for (const key of ['editor.execution.visibility.title', 'editor.execution.advanced.title']) {
        expect(get(data, key), `${locale}:${key}`).not.toBe(get(en, key));
      }
    }
  });

  it('ruleShape names the operator tokens, not the display label', () => {
    expect(get(load('en'), 'editor.execution.advanced.help.ruleShape')).toContain('not-equals');
    for (const locale of ['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv']) {
      const text = get(load(locale), 'editor.execution.advanced.help.ruleShape');
      expect(text, locale).toContain('not-equals');
      expect(text, locale).not.toContain('does not equal');
    }
  });
  it.each(LOCALES)('%s help points to "Only show this when…" and no longer to "Show when…"', (locale) => {
    const data = load(locale);
    const staleLabel = (get(data, 'editor.form.visibility.title') as string).replace(/…$/, '');
    const label = (get(data, 'formBuilder.inspector.onlyShowWhen') as string).replace(/…$/, '');
    expect(staleLabel.length).toBeGreaterThan(0);
    const keys = [
      ...['whatItIs', 'edition', 'timing', 'ruleEarlier', 'ruleHidden', 'examples.showWhen.title', 'examples.hideWhen.title']
        .map((suffix) => `editor.execution.advanced.help.${suffix}`),
      'editor.form.visibility.advancedJsonHelp',
    ];
    for (const key of keys) {
      const text = get(data, key) as string;
      expect(text, `${locale}:${key}`).not.toContain(staleLabel);
      expect(text, `${locale}:${key}`).not.toContain('Show when');
    }
    // The pseudo-locales re-encode the words, so the label can only be matched verbatim in real locales.
    const verbatim = locale === 'xx' || locale === 'yy' ? [] : ['editor.execution.advanced.help.whatItIs', 'editor.execution.advanced.help.edition', 'editor.form.visibility.advancedJsonHelp'];
    for (const key of verbatim) {
      expect(get(data, key), `${locale}:${key}`).toContain(label);
    }
    if (verbatim.length) expect(get(data, 'editor.execution.advanced.help.whatItIs')).toContain('contextDefaults');
  });
});
