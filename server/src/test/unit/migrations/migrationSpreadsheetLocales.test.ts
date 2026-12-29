import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MIGRATION_UPLOAD_ERROR_CODES } from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { spreadsheetMappingTargets } from '@alga-psa/migration-connectors/spreadsheetMapping';
import { MIGRATION_SPREADSHEET_ENTITY_TYPES } from '@/lib/migrations/types';
import { spreadsheetFieldLabel } from '@/components/settings/migrations/spreadsheetMappingLabels';
import { migrationUploadErrorCopy } from '@/components/settings/migrations/migrationUi';

const root = join(import.meta.dirname, '../../../../public/locales');
const codes = MIGRATION_UPLOAD_ERROR_CODES.filter((code) => /^AMP_SPREADSHEET_(ROW_WIDTH|MALFORMED_QUOTES|NO_HEADER|UNDETECTABLE_DELIMITER|UNREADABLE_WORKBOOK|NO_WORKSHEET)$/.test(code));
const tokens = (copy: string) => [...copy.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();

it('ships all spreadsheet error keys and interpolation parameters in every settings locale', () => {
  expect(codes).toHaveLength(6);
  const locales = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
  expect(locales).toEqual(expect.arrayContaining(['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy']));
  for (const locale of locales) {
    const settings = JSON.parse(readFileSync(join(root, locale, 'msp/settings.json'), 'utf8'));
    for (const code of [...codes, 'AMP_SPREADSHEET_MAPPING_INVALID']) {
      const { key, defaultValue } = migrationUploadErrorCopy(code);
      const translated = key.split('.').reduce((value, segment) => value?.[segment], settings);
      expect(typeof translated, `${locale}: ${key}`).toBe('string');
      expect(tokens(translated), `${locale}: ${key}`).toEqual(tokens(defaultValue));
      if (locale === 'en') expect(translated).toBe(defaultValue);
    }
    expect(tokens(settings.importExport.migration.conversion.encodingAssumed)).toEqual(['encoding']);
    const { mapping } = settings.importExport.migration.spreadsheet;
    for (const [key, parameters] of Object.entries({
      ignore: [], requirements: [], mappedField: ['fields'], missingField: ['fields'], saved: [], reset: [],
      noRecognition: [], submit: [], unknownHeader: ['header'], unknownTarget: ['header'],
      duplicateTarget: ['field'], malformedMapping: [], mappingTooLarge: [],
    })) {
      expect(mapping[key], `${locale}: ${key}`).toEqual(expect.any(String));
      expect(tokens(mapping[key])).toEqual(parameters);
    }
    for (const entity of MIGRATION_SPREADSHEET_ENTITY_TYPES) {
      for (const { value } of spreadsheetMappingTargets(entity).targets) {
        spreadsheetFieldLabel(entity, value, (key) => {
          expect(key.endsWith('.other_link'), `${entity}.${value}`).toBe(false);
          const label = key.split('.').reduce((node, segment) => node?.[segment], settings);
          expect(label, `${locale}: ${key}`).toEqual(expect.any(String));
          return label;
        });
      }
    }
  }
});
