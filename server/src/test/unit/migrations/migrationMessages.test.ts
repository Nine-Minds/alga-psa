import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import i18next from 'i18next';
import en from '../../../../public/locales/en/msp/settings.json';
import de from '../../../../public/locales/de/msp/settings.json';
import { MIGRATION_MESSAGE_CODES, translateMigrationMessage } from '@/components/settings/migrations/migrationMessages';

it('renders a persisted structured location failure in the operator locale with its identifier', async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'de', resources: { en: { translation: en }, de: { translation: de } } });
  const persisted = JSON.stringify({ code: 'CONTACT_LOCATION_NOT_APPLIED', context: { locationId: 'location-42' } });
  expect(translateMigrationMessage(persisted, i18n.t.bind(i18n))).toBe(
    'Der Kontaktstandort location-42 wurde nicht importiert. Beheben Sie den Fehler beim Standort und wiederholen Sie den Import.');
});
it.each(['legacy failure', '{invalid', '{"code":"UNKNOWN"}', '{"code":"CONTACT_LOCATION_NOT_APPLIED"}'])('preserves unknown legacy outcomes: %s', message => {
  expect(translateMigrationMessage(message, () => 'translated')).toBe(message);
});

const localesDir = path.resolve(__dirname, '../../../../public/locales');
it.each(readdirSync(localesDir))('carries every migration message code in %s', locale => {
  const file = path.join(localesDir, locale, 'msp', 'settings.json');
  const copy = JSON.parse(readFileSync(file, 'utf8')).importExport.migration.messages;
  for (const code of MIGRATION_MESSAGE_CODES) {
    expect(typeof copy[code], `${locale} is missing importExport.migration.messages.${code}`).toBe('string');
  }
});
