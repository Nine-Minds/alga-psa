import { describe, expect, it } from 'vitest';
import { exportFailureMessage, formatMigrationBytes } from '@/components/settings/migrations/migrationUi';

describe('localized export sizes', () => {
  it.each(['de', 'fr', 'es', 'pt', 'en', 'xx', 'yy'])('formats numbers and units in %s', locale => {
    const intlLocale = ({ es: 'es-419', pt: 'pt-BR', xx: 'en', yy: 'en' } as Record<string, string>)[locale] ?? locale;
    const format = (value: number, unit: string) => new Intl.NumberFormat(intlLocale, {
      style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 2,
    }).format(value);
    expect(formatMigrationBytes(1536, locale)).toBe(format(1.5, 'kilobyte'));
    expect(formatMigrationBytes(0, locale)).toBe(format(0, 'byte'));
    expect(formatMigrationBytes(512, locale)).toBe(format(512, 'byte'));
  });

  it('uses the same localized sizes in stored failure diagnostics', () => {
    const values: Record<string, unknown>[] = [];
    const translate = (_key: string, parameters?: Record<string, unknown>) => {
      values.push(parameters ?? {});
      return String(parameters?.defaultValue);
    };
    exportFailureMessage({ error: null, errorCode: 'LIMIT', errorValues: { limit: 'packageBytes', value: 1536 } }, translate, 'de');
    exportFailureMessage({ error: null, errorCode: 'ARTIFACT_TOO_LARGE', errorValues: { kind: 'amp', size: 1536, limit: 1024 } }, translate, 'fr');
    expect(values).toContainEqual(expect.objectContaining({ value: formatMigrationBytes(1536, 'de') }));
    expect(values).toContainEqual(expect.objectContaining({ size: formatMigrationBytes(1536, 'fr'), limit: formatMigrationBytes(1024, 'fr') }));
  });
});
