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

  it('gives each work management page a title of its own', () => {
    const strings = locale('en');
    const titles = Object.fromEntries(
      SETTINGS_TABS.map((tab) => [tab.id, read(strings, tab.headingKey ?? tab.labelKey)]),
    );
    expect(titles).toMatchObject({
      ticketing: 'Ticket settings',
      tags: 'Tag settings',
      projects: 'Project settings',
      assets: 'Asset settings',
      interactions: 'Interaction settings',
      opportunities: 'Opportunity settings',
    });
    expect(Object.values(titles)).not.toContain(read(strings, 'page.title'));

    const withoutSentence = SETTINGS_TABS.filter((tab) => !tab.descriptionKey).map((tab) => tab.id);
    for (const id of ['ticketing', 'tags', 'projects', 'assets', 'interactions', 'opportunities']) {
      expect(withoutSentence).not.toContain(id);
    }
  });
});
