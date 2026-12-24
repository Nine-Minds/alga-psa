// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TaskDescriptionImageError } from '@alga-psa/shared/lib/taskDescriptionUploadSession';
import { describeProjectTaskRowError } from './projectTaskImportMessages';

const LOCALES = path.resolve(__dirname, '../../../../../server/public/locales');
const at = (pack: any, key: string) => key.split('.').reduce((value, part) => value?.[part], pack);

describe('what a refused task row says', () => {
  it('names what it knows, and leaves anything else to the engine, which logs it', () => {
    const key = (error: unknown) => describeProjectTaskRowError(error)?.key;
    const sql = (code: string, extra = {}) => Object.assign(new Error('x'), { code, ...extra });
    expect(key(new Error('Permission denied: Cannot assign this task to that person'))).toBe('common:recordsImport.rowNotPermitted');
    // Its text says "Permission denied" too, but the reader can do something about an image.
    expect(key(new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share description images'))).toBe('features/projects:import.rows.imageNotPermitted');
    expect(key(new TaskDescriptionImageError('unavailable', 'gone'))).toBe('features/projects:import.rows.imageUnavailable');
    expect(key(sql('HUMAN_WORK_ASSIGNEE_INVALID'))).toBe('features/projects:import.rows.assigneeInvalid');
    expect(key(sql('23505'))).toBe('features/projects:import.rows.conflict');
    expect(key(sql('23503'))).toBe('features/projects:import.rows.referenceMissing');
    expect(describeProjectTaskRowError(sql('23502', { column: 'task_name' }))).toMatchObject({ params: { field: 'task_name' } });
    for (const code of ['22P02', '22001', '23514']) expect(key(sql(code))).toBe('features/projects:import.rows.invalidValue');
    // A deadlock is tried again, and an unknown error may quote SQL.
    expect(describeProjectTaskRowError(sql('40P01'))).toBeNull();
    expect(describeProjectTaskRowError(new Error('select * from secrets'))).toBeNull();
  });

  it('has every message in every language, with the same names in it', () => {
    const source = ['projectTaskImportMessages.ts', 'projectTaskImportReferences.ts', 'projectTaskRowImporter.ts']
      .map((file) => readFileSync(path.join(__dirname, file), 'utf8')).join('\n');
    const keys = [...source.matchAll(/(?:failRow|taskMessage)\('(\w+)'/g)].map(([, key]) => `import.rows.${key}`);
    expect(new Set(keys).size).toBeGreaterThan(12);
    const pack = (locale: string) => JSON.parse(readFileSync(path.join(LOCALES, locale, 'features/projects.json'), 'utf8'));
    const names = (text: string) => (text.match(/{{\w+}}/g) ?? []).sort();
    const english = pack('en');
    for (const locale of readdirSync(LOCALES).filter((name) => /^[a-z]{2}$/.test(name))) {
      const translated = pack(locale);
      for (const key of keys) {
        expect(typeof at(translated, key), `${locale} ${key}`).toBe('string');
        expect(names(at(translated, key)), `${locale} ${key}`).toEqual(names(at(english, key)));
      }
    }
  });
});
