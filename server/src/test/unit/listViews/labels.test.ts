import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ListColumnCatalog } from '@alga-psa/types';
import { ASSET_LIST_COLUMNS } from '../../../../../packages/assets/src/lib/assetListColumns';
import { CLIENT_LIST_COLUMNS, CONTACT_LIST_COLUMNS } from '../../../../../packages/clients/src/lib/clientListColumns';
import { TICKET_LIST_COLUMNS } from '../../../../../packages/tickets/src/lib/ticketColumnCatalog';
import { ACTIVITY_LIST_COLUMNS } from '../../../../../packages/user-activities/src/lib/activityListColumns';

const root = path.resolve(__dirname, '../../../../..');
const locales = path.join(root, 'server/public/locales');
const languages = readdirSync(locales, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

const label = (language: string, namespace: string, key: string): unknown =>
  key.split('.').reduce<any>((node, part) => node?.[part], JSON.parse(readFileSync(path.join(locales, language, `${namespace}.json`), 'utf8')));

/** The keys of the list view control, read from its own files. */
const sources = ['components', 'hooks'].flatMap((folder) => {
  const directory = path.join(root, 'packages/list-views/src', folder);
  return readdirSync(directory).filter((file) => !file.includes('.test.')).map((file) => readFileSync(path.join(directory, file), 'utf8'));
});
const controlKeys = [...new Set(sources.flatMap((source) => source.match(/listViews(?:\.\w+)+/g) ?? []))]
  .filter((key) => typeof label('en', 'common', key) === 'string');

const catalogs: [string, ListColumnCatalog][] = [
  ['tickets', TICKET_LIST_COLUMNS],
  ['clients', CLIENT_LIST_COLUMNS],
  ['contacts', CONTACT_LIST_COLUMNS],
  ['assets', ASSET_LIST_COLUMNS],
  ['user activities', ACTIVITY_LIST_COLUMNS],
];

describe('labels of the list view control', () => {
  it('knows every key the control asks for', () => {
    const asked = [...new Set(sources.flatMap((source) => [...source.matchAll(/\bt\(\s*'(listViews[^']+)'/g)].map((match) => match[1])))];
    expect(asked.length).toBeGreaterThan(30);
    expect(asked.filter((key) => !controlKeys.includes(key))).toEqual([]);
  });

  it.each(languages)('has every label in %s, with the same placeholders', (language) => {
    const placeholders = (text: unknown) => String(text).match(/\{\{\w+\}\}/g)?.sort() ?? [];
    for (const key of controlKeys) {
      expect(label(language, 'common', key), key).toEqual(expect.any(String));
      expect(placeholders(label(language, 'common', key)), key).toEqual(placeholders(label('en', 'common', key)));
    }
  });

  it.each(languages)('has board settings name the defaults as the control does in %s', (language) => {
    const bare = (text: unknown) => String(text).replace(/[⟦⟧〖〗·]/g, '').trim();
    const inPanel = (key: string) => bare(label(language, 'common', `listViews.defaults.${key}`));
    const inSettings = (key: string) => bare(label(language, 'msp/settings', `ticketing.boards.appearance.${key}`));
    expect(inSettings('inheritsTenant')).toBe(inPanel('everyone'));
    expect(inSettings('resetToTenant')).toBe(inPanel('resetBoard'));
    expect(inSettings('arrangeNote')).toContain(inPanel('saveBoard'));
  });

  it.each(catalogs)('names every listed column of %s in every language, no two alike', (_list, { namespace, columns }) => {
    const listed = columns.filter(({ fixed }) => !fixed);
    expect(listed.map(({ labelKey }) => label('en', namespace, labelKey))).toEqual(listed.map((column) => column.label));
    for (const language of languages) {
      const names = listed.map(({ labelKey }) => label(language, namespace, labelKey));
      expect(names.every((name) => typeof name === 'string' && name.length > 0), language).toBe(true);
      expect(new Set(names).size, language).toBe(names.length);
    }
  });
});
