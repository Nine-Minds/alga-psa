import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import i18next from 'i18next';
import en from '../../../../public/locales/en/msp/settings.json';
import de from '../../../../public/locales/de/msp/settings.json';
import { MIGRATION_MESSAGE_CODES, translateMigrationMessage } from '@/components/settings/migrations/migrationMessages';

async function german() {
  const i18n = i18next.createInstance();
  await i18n.init({
    lng: 'de', resources: { en: { translation: en }, de: { translation: de } },
    interpolation: { escapeValue: false },
  });
  return i18n.t.bind(i18n);
}

it('translates malformed feed failures without parser text', async () => {
  const t = await german();
  const detail = JSON.stringify({ code: 'MSP_MANAGER_INVALID_JSON', context: { feed: 'ServiceItemRates.json' } });
  expect(translateMigrationMessage(detail, t)).toBe(
    de.importExport.migration.messages.MSP_MANAGER_INVALID_JSON.replace('{{feed}}', 'ServiceItemRates.json'));
});

it('renders a persisted structured location warning in the operator locale with its identifier', async () => {
  const t = await german();
  const persisted = JSON.stringify({ code: 'CONTACT_LOCATION_NOT_APPLIED', context: { locationId: 'location-42' } });
  expect(translateMigrationMessage(persisted, t)).toBe(
    'Der Kontaktstandort location-42 wurde nicht importiert. Der Kontakt wurde ohne diesen Standort importiert.');
});

/** A product skipped because its SKU already exists is a translated line too. */
it('renders a SKU match in the operator locale, from a code or from an older outcome', async () => {
  const t = await german();
  const coded = JSON.stringify({ code: 'PRODUCT_SKU_MATCHED', context: { productName: 'Edge Firewall', sku: 'FW-100' } });
  const translated = 'Das vorhandene Produkt „Edge Firewall“ wurde über die SKU FW-100 zugeordnet und nicht geändert.';
  expect(translateMigrationMessage(coded, t)).toBe(translated);
  // The English sentence older imports stored reads back into the same copy.
  expect(translateMigrationMessage(
    'sku_match: Matched existing product "Edge Firewall" by SKU FW-100; it was left unchanged.', t)).toBe(translated);
});
it.each([
  ['CONTRACT_OWNER_NOT_APPLIED', 'Contract owner has not been applied.'],
  ['TIME_ENTRY_TICKET_NOT_APPLIED', 'Time entry ticket has not been applied.'],
] as const)('translates %s and its earlier persisted text', async (code, legacy) => {
  const t = await german();
  const translated = de.importExport.migration.messages[code];
  expect(translateMigrationMessage(code, t)).toBe(translated);
  expect(translateMigrationMessage(legacy, t)).toBe(translated);
});

it.each(['service:create', 'service:update', 'billing:read', 'billing:create', 'time_entry:create', 'import_export:manage'])(
  'translates a revoked %s grant in new and previously stored failures', async permission => {
    const t = await german();
    const expected = de.importExport.migration.messages.AMP_PERMISSION_DENIED.replace('{{permission}}', permission);
    expect(translateMigrationMessage(`AMP_PERMISSION_DENIED:${permission}`, t)).toBe(expected);
    expect(translateMigrationMessage(`Permission denied: ${permission} is required to apply this import.`, t)).toBe(expected);
    expect(translateMigrationMessage('TIME_ENTRY_SCOPE_DENIED', t)).toBe(de.importExport.migration.messages.TIME_ENTRY_SCOPE_DENIED);
  },
);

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
