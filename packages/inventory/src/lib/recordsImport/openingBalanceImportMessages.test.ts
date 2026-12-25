// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeOpeningBalanceRowError } from './openingBalanceRowImporter';

const LOCALES = path.resolve(__dirname, '../../../../../server/public/locales');
const at = (pack: any, key: string) => key.split('.').reduce((value, part) => value?.[part], pack);

describe('what a refused stock row says', () => {
  it('names what it knows, and leaves anything else to the engine, which logs it', () => {
    const key = (error: unknown) => describeOpeningBalanceRowError(error)?.key;
    const sql = (code: string) => Object.assign(new Error('insert into "stock_units"'), { code });
    expect(key(new Error('Permission denied: inventory create required'))).toBe('common:recordsImport.rowNotPermitted');
    expect(key(sql('23505'))).toBe('features/inventory:import_.rows.conflict');
    expect(key(sql('23503'))).toBe('features/inventory:import_.rows.referenceMissing');
    for (const code of ['22003', '22P02', '23514']) expect(key(sql(code))).toBe('features/inventory:import_.rows.invalidValue');
    // A deadlock is tried again, and an unknown error may quote SQL.
    expect(describeOpeningBalanceRowError(sql('40P01'))).toBeNull();
    expect(describeOpeningBalanceRowError(new Error('select * from secrets'))).toBeNull();
  });

  it('has every message in every language, with the same names in it', () => {
    const sources = [...readdirSync(__dirname).filter((file) => !file.includes('.test.')), '../openingBalanceCsv.ts'];
    const source = sources.map((file) => readFileSync(path.join(__dirname, file), 'utf8')).join('\n');
    const keys = [...source.matchAll(/stockMessage\(\s*'(\w+)'/g)].map(([, key]) => `import_.rows.${key}`);
    expect(new Set(keys).size).toBeGreaterThan(20);
    const pack = (locale: string) => JSON.parse(readFileSync(path.join(LOCALES, locale, 'features/inventory.json'), 'utf8'));
    const names = (text: string) => [...new Set(text.match(/{{\w+}}/g) ?? [])].sort();
    const english = pack('en');
    for (const locale of readdirSync(LOCALES).filter((name) => /^[a-z]{2}$/.test(name))) {
      const translated = pack(locale);
      for (const key of keys) {
        expect(typeof at(translated, key), `${locale} ${key}`).toBe('string');
        expect(names(at(translated, key)), `${locale} ${key}`).toEqual(names(at(english, key)));
      }
      expect(Object.keys(translated.import_.rows).sort(), locale).toEqual([...new Set(keys)].map((key) => key.split('.')[2]).sort());
    }
  });
});
