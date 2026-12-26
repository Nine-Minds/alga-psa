import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { priceBookImportIdentity } from '@/lib/migrations/priceBookImportIdentity';

const source = {
  sourceDigest: 'digest', priceBookId: 'book', mapping: { SKU: 'sku', Price: 'price' }, resolvedImportCurrency: 'EUR',
};
const identity = (readAs?: CsvFormat, chosenFormat?: Partial<CsvFormat>, decimalCommaMatters = readAs?.decimalMark === 'comma') =>
  priceBookImportIdentity({ ...source, readAs, chosenFormat, decimalCommaMatters });
/** What the upload route stored before it knew file formats. */
const earlier = createHash('sha256').update(JSON.stringify({
  sourceDigest: 'digest', priceBookId: 'book', mapping: [['Price', 'price'], ['SKU', 'sku']], resolvedImportCurrency: 'EUR',
})).digest('hex');

describe('the identity of a price book upload', () => {
  it.each<[string, CsvFormat | undefined]>([
    ['a workbook', undefined],
    ['UTF-8 with commas', { encoding: 'utf-8', delimiter: ',', decimalMark: 'point' }],
    ['UTF-8 with tabs', { encoding: 'utf-8', delimiter: '\t', decimalMark: 'point' }],
  ])('stays the same for %s, which was always read this way', (_name, readAs) => {
    expect(identity(readAs)).toBe(earlier);
  });

  it.each<[string, CsvFormat]>([
    ['Windows-1252 text', { encoding: 'windows-1252', delimiter: ',', decimalMark: 'point' }],
    ['decimal commas', { encoding: 'utf-8', delimiter: ';', decimalMark: 'comma' }],
  ])('does not find the job of an earlier version that misread %s', (_name, readAs) => {
    expect(identity(readAs)).not.toBe(earlier);
    expect(identity(readAs)).toBe(identity({ ...readAs }));
  });

  const semicolons: CsvFormat = { encoding: 'utf-8', delimiter: ';', decimalMark: 'comma' };

  it('finds the job of a semicolon file whose prices, such as 12.50, were always read correctly', () => {
    expect(identity(semicolons, undefined, false)).toBe(earlier);
  });

  it('follows a correction by the user, and is the same for one that changes nothing', () => {
    expect(identity({ ...semicolons, decimalMark: 'point' }, { decimalMark: 'point' })).not.toBe(identity(semicolons));
    expect(identity(semicolons, { decimalMark: 'comma' })).toBe(identity(semicolons));
    expect(identity({ ...semicolons, delimiter: '\t', decimalMark: 'point' }, { delimiter: '\t' })).not.toBe(earlier);
  });
});
