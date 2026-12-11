import { describe, expect, it } from 'vitest';
import {
  migrationUploadErrorCopy,
  migrationFailureMessage,
  MIGRATION_FAILURE_CODE_LIST,
  MIGRATION_UPLOAD_CODES,
} from '@/components/settings/migrations/migrationUi';

describe('migration upload error copy', () => {
  it('provides mapped copy for every code in the closed set', () => {
    for (const code of MIGRATION_UPLOAD_CODES) {
      const copy = migrationUploadErrorCopy(code);
      expect(copy.key).toMatch(/^importExport\.migration\.errors\./);
      expect(copy.defaultValue.length).toBeGreaterThan(0);
    }
  });

  it('separates a storage rejection from a bad file', () => {
    const storage = migrationUploadErrorCopy('AMP_STORAGE_REJECTED');
    const spreadsheet = migrationUploadErrorCopy('AMP_SPREADSHEET_FAILED');
    expect(storage.key).not.toBe(spreadsheet.key);
    expect(storage.defaultValue).not.toBe(spreadsheet.defaultValue);
  });

  it('tells an AMP 1.x uploader the format is unsupported instead of inviting a retry', () => {
    const legacy = migrationUploadErrorCopy('AMP_UNSUPPORTED_FORMAT');
    const generic = migrationUploadErrorCopy('AMP_UPLOAD_FAILED');
    expect(legacy.key).toBe('importExport.migration.errors.unsupportedAmpFormat');
    expect(legacy.defaultValue).toMatch(/AMP 1\.x/);
    expect(legacy.defaultValue).toMatch(/AMP 2/);
    expect(legacy.defaultValue).not.toMatch(/try again/i);
    expect(generic.key).not.toBe(legacy.key);
  });

  it('has the AMP 1.x copy in every shipped locale', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(__dirname, '../../../../public/locales');
    for (const locale of readdirSync(root)) {
      const settings = JSON.parse(readFileSync(join(root, locale, 'msp/settings.json'), 'utf8'));
      expect(settings.importExport.migration.errors.unsupportedAmpFormat, locale).toEqual(expect.any(String));
    }
  });

  it('falls back to generic copy for an unknown code and never echoes the raw string', () => {
    const copy = migrationUploadErrorCopy('File type not allowed');
    expect(copy.key).toBe('importExport.migration.errors.unknown');
    expect(copy.defaultValue).not.toContain('File type not allowed');
  });

  it('has translated copy for every reason a preparation job can fail with', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(__dirname, '../../../../public/locales');
    const locales = readdirSync(root).map((locale) => [
      locale,
      JSON.parse(readFileSync(join(root, locale, 'msp/settings.json'), 'utf8')).importExport.migration.failures,
    ] as const);

    for (const code of MIGRATION_FAILURE_CODE_LIST) {
      // The code never reaches the screen: it is always a sentence first.
      const rendered = migrationFailureMessage(code, (key, options) => `${key}|${options?.defaultValue ?? ''}`);
      expect(rendered, code).toMatch(/^importExport\.migration\.failures\./);
      const [key] = rendered!.split('|');
      const leaf = key.split('.').pop()!;
      for (const [locale, failures] of locales) {
        expect(failures[leaf], `${locale} ${code}`).toEqual(expect.any(String));
      }
    }
    expect(migrationFailureMessage(null, () => 'x')).toBeNull();
    expect(migrationFailureMessage('not_a_code', () => 'x')).toBeNull();
  });
});
