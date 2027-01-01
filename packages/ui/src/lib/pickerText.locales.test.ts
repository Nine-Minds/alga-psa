import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCALE_CONFIG } from './i18n/config';

const COMPONENTS = path.resolve(__dirname, '../components');
const LOCALES = path.resolve(__dirname, '../../../../server/public/locales');

/** `usePickerText` falls back to English in silence, so a missing key shows only in another language. */
const usedKeys = ['DateTimeField.tsx', 'Calendar.tsx'].flatMap((file) =>
  [...readFileSync(path.join(COMPONENTS, file), 'utf8').matchAll(/\bt\('([\w.]+)'/g)].map(([, key]) => key),
);
const pseudo = ['xx', 'yy'];
const locales = readdirSync(LOCALES).filter((locale) => /^[a-z]{2}$/.test(locale) && !pseudo.includes(locale));

describe('the words of the date and time pickers', () => {
  it('finds the keys and the languages', () => {
    expect(usedKeys).toContain('datePicker.today');
    expect(usedKeys).toContain('timePicker.format.hour');
    expect([...LOCALE_CONFIG.supportedLocales].filter((locale) => !pseudo.includes(locale)).sort()).toEqual(locales.sort());
  });

  it.each(locales)('are all translated in %s', (locale) => {
    const texts = JSON.parse(readFileSync(path.join(LOCALES, locale, 'common.json'), 'utf8'));
    const missing = usedKeys.filter((key) => typeof key.split('.').reduce((node, part) => node?.[part], texts) !== 'string');
    expect(missing).toEqual([]);
  });
});
