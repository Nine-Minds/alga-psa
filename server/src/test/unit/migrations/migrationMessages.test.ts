import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import i18next from 'i18next';
import en from '../../../../public/locales/en/msp/settings.json';
import de from '../../../../public/locales/de/msp/settings.json';
import { HALOPSA_FIELDS } from '@alga-psa/migration-sources';
import { translateConversionDiagnostic } from '@/components/settings/migrations/migrationConversionMessages';
import { MIGRATION_MESSAGE_CODES, translateMigrationMessage } from '@/components/settings/migrations/migrationMessages';

async function german() {
  const i18n = i18next.createInstance();
  await i18n.init({
    lng: 'de', resources: { en: { translation: en }, de: { translation: de } },
    interpolation: { escapeValue: false },
  });
  return i18n.t.bind(i18n);
}

it('renders a persisted structured location warning in the operator locale with its identifier', async () => {
  const t = await german();
  const persisted = JSON.stringify({ code: 'CONTACT_LOCATION_NOT_APPLIED', context: { locationId: 'location-42' } });
  expect(translateMigrationMessage(persisted, t)).toBe(
    'Der Kontaktstandort location-42 wurde nicht importiert. Der Kontakt wurde ohne diesen Standort importiert.');
});

it('renders a missing interaction type on resumed imports in the operator locale', async () => {
  expect(translateMigrationMessage('INTERACTION_TYPE_MISSING', await german())).toBe(
    'Der zugeordnete Interaktionstyp existiert in diesem Mandanten nicht mehr.');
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
it('renders an unsupported contract frequency in the operator locale', async () => {
  const t = await german();
  const coded = JSON.stringify({ code: 'CONTRACT_BILLING_FREQUENCY_DEFAULTED', context: { frequency: 'Semi-Annual' } });
  expect(translateMigrationMessage(coded, t)).toContain('Die Abrechnungshäufigkeit „Semi-Annual“ wird nicht unterstützt.');
});
it('names the unsupported source cadence in the conversion notice, and stays generic for older jobs', async () => {
  const t = await german();
  const note = { code: 'CSV_INVALID_BILLING_FREQUENCY', message: 'raw', sourceRow: 2 };
  const params = { feed: 'agreements.csv', column: 'Billing_Frequency' };
  expect(translateConversionDiagnostic({ ...note, params: { ...params, value: 'Semi-Annual' } }, t)).toBe(
    'agreements.csv · Zeile 2: Die Abrechnungshäufigkeit „Semi-Annual“ wird nicht unterstützt. Der Vertragsentwurf wird auf monatlich gesetzt.');
  expect(translateConversionDiagnostic({ ...note, params }, t)).toBe(
    'agreements.csv · Zeile 2: Ungültiger Wert in Billing_Frequency; der Wert wurde ausgelassen.');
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

it.each(readdirSync(localesDir))('carries the HaloPSA form, upload and conversion copy in %s', async locale => {
  const copy = JSON.parse(readFileSync(path.join(localesDir, locale, 'msp', 'settings.json'), 'utf8'));
  const i18n = i18next.createInstance();
  await i18n.init({ lng: locale, resources: { [locale]: { translation: copy } }, interpolation: { escapeValue: false } });
  const t = i18n.t.bind(i18n);
  const keys = [
    ...HALOPSA_FIELDS.flatMap(field => [field.labelKey, ...('helpKey' in field ? [field.helpKey] : [])]),
    'importExport.migration.pull.connect.permission.halopsa-rest',
    ...['instructions', 'omissions', 'accountHelp'].map(name => `importExport.migration.haloPsa.${name}`),
    'importExport.migration.errors.haloFilesInvalid', 'importExport.migration.errors.haloFeedUnknown',
  ];
  for (const key of keys) expect(i18n.exists(key), `${locale} ${key}`).toBe(true);
  for (const [code, params] of [
    ['HALO_REFERENCE_MISSING', { column: 'client_id', value: '999' }], ['HALO_INVALID_DATE', { column: 'end_date' }],
    ['HALO_INACTIVE_AS_ACTIVE', { count: 7 }], ['HALO_VISIBILITY_UNKNOWN', {}], ['HALO_RICH_TEXT_FLATTENED', {}],
  ] as const) {
    const text = translateConversionDiagnostic({ code, message: 'raw english', sourceRow: 3, params: { feed: 'Actions.csv', ...params } }, t);
    expect(text).toContain('Actions.csv');
    expect(text).not.toContain('raw english');
    expect(text).not.toContain('importExport.');
    for (const value of Object.values(params)) expect(text).toContain(String(value));
  }
});
