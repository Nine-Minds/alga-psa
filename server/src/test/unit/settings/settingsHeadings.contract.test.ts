import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTINGS_TABS } from '@/components/settings/settingsTabsRegistry';

const LOCALES = ['en', 'af', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'];
const locale = (name: string) => {
  const file = resolve(__dirname, `../../../../public/locales/${name}/msp/settings.json`);
  expect(existsSync(file), file).toBe(true);
  return JSON.parse(readFileSync(file, 'utf8'));
};
const read = (strings: unknown, key: string) =>
  key.split('.').reduce<any>((value, part) => value?.[part], strings);

describe('settings page headings', () => {
  it.each(LOCALES)('names every settings page in %s', (name) => {
    const strings = locale(name);
    for (const tab of SETTINGS_TABS) {
      for (const key of [tab.headingKey ?? tab.labelKey, tab.descriptionKey]) {
        if (key) expect(typeof read(strings, key), `${tab.id}: ${key}`).toBe('string');
      }
    }
  });
});
