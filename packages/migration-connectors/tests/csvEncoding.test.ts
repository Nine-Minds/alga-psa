import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import {
  convertPriceBookSpreadsheet,
  convertSpreadsheets,
  decimalCommaMatters,
  extractMarketplaceRowsFromSpreadsheet,
  inferPriceBookMapping,
  inferSpreadsheetMapping,
  inspectSpreadsheet,
  normalizeDateOnly,
  normalizeTimestamp,
  streamSpreadsheet,
} from '../src/csv/index';
import { parseMoneyToMinorUnits } from '../src/csv/values';

const windows1252 = (text: string) => Buffer.from(text, 'latin1');
let dir: string;
let files = 0;

beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'csv-encoding-mc4-')); });
afterAll(() => rm(dir, { recursive: true, force: true }));

async function saved(content: string | Buffer): Promise<string> {
  const path = join(dir, `input-${files += 1}.csv`);
  await writeFile(path, content);
  return path;
}
async function read(content: string | Buffer, chosen?: Parameters<typeof streamSpreadsheet>[1]) {
  const sheet = await streamSpreadsheet(await saved(content), chosen);
  const rows: Array<Record<string, string>> = [];
  for await (const row of sheet.rows) rows.push({ ...row });
  return { headers: sheet.headers, format: sheet.format, rows };
}

describe('CSV files from other regions', () => {
  it('reads what Excel saves in Western Europe', async () => {
    expect(await read(windows1252('Name;Preis\r\nMüller;1,50\r\n\r\nGrößer, Sohn;2\r\n'))).toEqual({
      headers: ['Name', 'Preis'],
      format: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
      rows: [{ Name: 'Müller', Preis: '1,50' }, { Name: 'Größer, Sohn', Preis: '2' }],
    });
  });

  it.each([
    ['UTF-8 with a mark', Buffer.from('\uFEFFName,Ort\nMüller,Köln\n', 'utf8'), 'utf-8', ','],
    ['UTF-16 with tabs', Buffer.from('\uFEFFName\tOrt\nMüller\tKöln\n', 'utf16le'), 'utf-16le', '\t'],
    ['rows that end with a lone carriage return', Buffer.from('Name;Ort\rMüller;Köln\r', 'latin1'), 'windows-1252', ';'],
    ['UTF-8 with pipes', Buffer.from('Name|Ort\nMüller|Köln\n', 'utf8'), 'utf-8', '|'],
  ])('reads %s', async (_name, content, encoding, delimiter) => {
    const sheet = await read(content);
    expect(sheet.format).toMatchObject({ encoding, delimiter });
    expect(sheet.rows).toEqual([{ Name: 'Müller', Ort: 'Köln' }]);
  });

  it('keeps letters whole across chunks, and notices the first umlaut far down the file', async () => {
    const lines = Array.from({ length: 9000 }, (_, index) => `${index},${'ü'.repeat(5 + (index % 3))}`);
    const utf8 = await read(`id,name\n${lines.join('\n')}\n`);
    expect(utf8.rows).toHaveLength(9000);
    expect(utf8.rows.every(({ name }) => /^ü+$/.test(name))).toBe(true);

    const late = await read(windows1252(`id,name\n${Array.from({ length: 9000 }, (_, index) => `${index},plain text`).join('\n')}\n9000,Müller\n`));
    expect(late.format?.encoding).toBe('windows-1252');
    expect(late.rows.at(-1)).toEqual({ id: '9000', name: 'Müller' });
  });

  it('reads a file with one column', async () => {
    expect((await read('name\nAcme\n')).rows).toEqual([{ name: 'Acme' }]);
  });

  it('takes the format the user chose', async () => {
    const sheet = await read('a;b,c\n1;2,3\n', { delimiter: ';', decimalMark: 'point' });
    expect(sheet).toEqual({
      headers: ['a', 'b,c'], format: { encoding: 'utf-8', delimiter: ';', decimalMark: 'point' }, rows: [{ a: '1', 'b,c': '2,3' }],
    });
  });

  it.each([
    ['an empty file', '', 'csv_empty', {}],
    ['a file without headers', ',,\n, ,\n', 'csv_no_header', {}],
    ['a row with too few cells, counting blank lines', 'a,b,c\n1,2,3\n\n4,5\n', 'csv_column_count', { row: 4, found: 2, expected: 3 }],
    ['an open quote', 'a,b\n1,2\n3,"open\n', 'csv_unclosed_quote', { row: 3 }],
    ['bytes that no encoding allows', Buffer.from([0x61, 0x2c, 0x62, 0x0a, 0x81, 0xff, 0x2c, 0x62, 0x0a]), 'csv_encoding', {}],
  ])('names what is wrong with %s', async (_name, content, code, detail) => {
    const error: any = await read(content).then(() => null, (reason) => reason);
    expect(error).toMatchObject({ code, detail });
    // What the job keeps: the worker sends these findings back with the failure.
    expect(error.diagnostics).toEqual([{ code, message: error.message, file: expect.stringMatching(/^input-\d+\.csv$/), ...detail }]);
  });
});

describe('numbers and dates of other regions', () => {
  it('reads amounts with the decimal mark of the file, and refuses one with two meanings', () => {
    const minor = (text: string, mark?: 'point' | 'comma') => {
      const parsed = parseMoneyToMinorUnits(text, 'EUR', mark);
      return parsed.ok === true ? parsed.minor : parsed.reason;
    };
    expect(['1.299,50', '12,5', '1.299.000', '12.50', '1.299', '1,299.50'].map((text) => minor(text, 'comma')))
      .toEqual([129950, 1250, 129900000, 1250, 'ambiguous', 'invalid']);
    expect(['1,299.50', '12.50', '12,50', '0,125'].map((text) => minor(text))).toEqual([129950, 1250, 'invalid', 'invalid']);
  });

  it('reads a date with points with the day first', () => {
    expect(normalizeDateOnly('3.4.2026')).toBe('2026-04-03');
    expect(normalizeDateOnly('31.02.2026')).toBeUndefined();
    expect(normalizeTimestamp('24.12.2026 09:30')).toBe('2026-12-24T09:30:00Z');
    expect(normalizeTimestamp('24.12.2026')).toBe('2026-12-24T00:00:00Z');
    expect(normalizeTimestamp('03.04.2026 2:30 PM')).toBe('2026-04-03T14:30:00Z');
    expect(normalizeTimestamp('03.04.2026 14:30:00.250+02:00')).toBe('2026-04-03T12:30:00.250Z');
    expect(normalizeTimestamp('03.04.2026 noon')).toBeUndefined();
  });
});

describe('packages from such files', () => {
  const PRODUCTS = windows1252('SKU;Name;Cost;Cost Currency\nA-1;Kabel für Büro;1.234,50;EUR\n\nA-2;Träger;1.234;EUR\n');

  it('converts products, says how the file was read, and leaves out an unclear cost', async () => {
    const path = await saved(PRODUCTS);
    const result = await convertSpreadsheets({
      outputPath: join(dir, 'products.amp'), namespace: 't', sourceSystem: 't',
      files: [{ entityType: 'products', path, mapping: await inferSpreadsheetMapping(path, 'products') }],
    }, dir);
    expect(result.valid).toBe(true);
    expect(result.diagnostics.find(({ code }) => code === 'CSV_FILE_FORMAT')).toMatchObject({
      severity: 'info', params: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
    });
    expect(result.diagnostics.find(({ code }) => code === 'CSV_AMBIGUOUS_VALUE')).toMatchObject({
      sourceRow: 4, message: expect.stringContaining('row 4:'), params: { column: 'Cost' },
    });
    const reader = new AmpSqliteReader(join(dir, 'products.amp'));
    try {
      expect([...reader.rows('products')].map(({ name, cost_minor }: any) => [name, cost_minor])).toEqual([['Kabel für Büro', 123450], ['Träger', null]]);
      // Derived ids go on counting data rows, so that importing a file again finds its records.
      expect([...reader.rows('products')].map(({ source_record_id }: any) => source_record_id)).toEqual(['row-1', 'row-2']);
    } finally { reader.close(); }
  });

  it('says that a file has nothing below its header row', async () => {
    const path = await saved('SKU;Name\n');
    await expect(convertSpreadsheets({
      outputPath: join(dir, 'empty.amp'), namespace: 't', sourceSystem: 't',
      files: [{ entityType: 'products', path, mapping: { SKU: 'sku', Name: 'name' } }],
    }, dir)).rejects.toMatchObject({ code: 'csv_empty' });
    await expect(inspectSpreadsheet(path)).rejects.toMatchObject({ code: 'csv_empty' });
  });

  it('says nothing about a plain file', async () => {
    const path = await saved('SKU,Name\nA-1,Cable\n');
    const result = await convertSpreadsheets({
      outputPath: join(dir, 'plain.amp'), namespace: 't', sourceSystem: 't',
      files: [{ entityType: 'products', path, mapping: { SKU: 'sku', Name: 'name' } }],
    }, dir);
    expect(result.diagnostics.filter(({ code }) => code === 'CSV_FILE_FORMAT')).toEqual([]);
  });

  it('reads a price book as detected, or as the user says', async () => {
    const path = await saved(windows1252('SKU;Name;Price EUR\nA-1;Träger;1.299,50\nA-2;Bogen;1.299\n'));
    expect(await inspectSpreadsheet(path)).toMatchObject({
      headers: ['SKU', 'Name', 'Price EUR'], format: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
    });
    const convert = async (format?: { decimalMark: 'point' }) => {
      const result = await convertPriceBookSpreadsheet({
        outputPath: join(dir, `book-${format ? 'chosen' : 'detected'}.amp`), namespace: 't', sourceSystem: 't', path,
        mapping: await inferPriceBookMapping(path), format,
      }, dir);
      const reader = new AmpSqliteReader(result.outputPath);
      try {
        return [...reader.rows('catalog_prices')].map((row: any) => row.rate_minor ?? JSON.parse(row.extension_json).__price_error);
      } finally { reader.close(); }
    };
    expect(await convert()).toEqual([129950, 'ambiguous']);
    expect(await convert({ decimalMark: 'point' })).toEqual(['invalid', 'precision']);
  });

  it('numbers the rows of a price book as the spreadsheet does', async () => {
    const path = await saved('SKU;Name;Price EUR;Wholesale cost\nA-1;Seat;12,50;1\n\nA-2;Seat;1.299;2\n');
    const mapping = { SKU: 'sku', Name: 'name', 'Price EUR': 'price:EUR' };
    const { diagnostics, outputPath } = await convertPriceBookSpreadsheet({
      outputPath: join(dir, 'book-rows.amp'), namespace: 't', sourceSystem: 't', path, mapping,
    }, dir);
    expect(diagnostics.find(({ code }) => code === 'CSV_AMBIGUOUS_VALUE')).toMatchObject({ sourceRow: 4 });
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect([...reader.rows('catalog_prices')].map((row: any) => row.source_record_id)).toEqual(['row-2-EUR', 'row-4-EUR']);
    } finally { reader.close(); }
    const extracted = await extractMarketplaceRowsFromSpreadsheet(path, { ...mapping, 'Wholesale cost': 'wholesale_cost' }, { defaultCurrency: 'EUR' });
    expect(extracted.rows.map(({ sourceRow }) => sourceRow)).toEqual([2, 4]);
  });

  it('writes marketplace amounts with a decimal point', async () => {
    const path = await saved('SKU;Name;Wholesale cost;Price EUR\nA-1;Seat;1.299,50;12,5\nA-2;Seat;1.299;12\n');
    const { rows } = await extractMarketplaceRowsFromSpreadsheet(path, {
      SKU: 'sku', Name: 'name', 'Wholesale cost': 'wholesale_cost', 'Price EUR': 'price:EUR',
    }, { defaultCurrency: 'EUR' });
    expect(rows.map(({ wholesaleCost, wholesaleCostError, sellPrices }) => [wholesaleCost, wholesaleCostError, sellPrices[0].amountText])).toEqual([
      ['1299.500000', null, '12.5'], [null, 'ambiguous', '12'],
    ]);
  });

  it('says on the row which cost a new item goes without', async () => {
    const path = await saved('SKU;Name;Cost;Price EUR;Price USD\nA-1;Router;1.234;1500,00;1600\nA-2;Kabel;12 €;5;6\nA-3;Seil;1,50;5;6\nA-4;Haken;0.999;;\n');
    const { outputPath } = await convertPriceBookSpreadsheet({
      outputPath: join(dir, 'book-costs.amp'), namespace: 't', sourceSystem: 't', path, defaultCurrency: 'EUR',
      mapping: { SKU: 'sku', Name: 'name', Cost: 'cost', 'Price EUR': 'price:EUR', 'Price USD': 'price:USD' },
    }, dir);
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect([...reader.rows('products')].map((row: any) => row.cost_minor)).toEqual([null, null, 150, null]);
      expect([...reader.rows('catalog_prices')].map((row: any) => [row.source_record_id, JSON.parse(row.extension_json ?? '{}')])).toEqual([
        ['row-2-EUR', { __cost_text: '1.234', __cost_error: 'ambiguous' }], ['row-2-USD', {}],
        ['row-3-EUR', { __cost_text: '12 €', __cost_error: 'invalid' }], ['row-3-USD', {}],
        ['row-4-EUR', {}], ['row-4-USD', {}],
        ['row-5-NO_PRICE', { __price_error: 'price_missing', __cost_text: '0.999', __cost_error: 'precision' }],
      ]);
    } finally { reader.close(); }
  });

  it('says why a suggested retail price is left out, and counts the rows with data for the offer', async () => {
    const mapping = { Name: 'name', MSRP: 'suggested_retail' };
    const read = async (content: string) => (await extractMarketplaceRowsFromSpreadsheet(await saved(content), mapping, { defaultCurrency: 'EUR' })).rows
      .map(({ sourceRow, dataRow, suggestedRetail, suggestedRetailError }) => [sourceRow, dataRow, suggestedRetail, suggestedRetailError]);
    expect(await read('Name;MSRP\nSeat;1.234\n\nDesk;12,50\nLamp;\n')).toEqual([
      [2, 1, null, 'ambiguous'], [4, 2, '12.500000', null], [5, 3, null, null],
    ]);
    expect(await read('Name,MSRP\nSeat,"12,50"\n')).toEqual([[2, 1, null, 'invalid']]);
  });

  it.each([
    ['12.50', false], ['€ 12.50', false], ['1200', false], ['0.125', false], ['', false], ['on request', false],
    ['12,50', true], ['1.234', true], ['1.234.567', true], ['$1.234', true], ['1,234.50', true],
  ])('knows whether %j says something else with a decimal comma', async (price, matters) => {
    const sheet = await streamSpreadsheet(await saved(`SKU;Price;Note\nA-1;5;1,5\nA-2;${price};1.234\n`));
    expect(await decimalCommaMatters(sheet, { SKU: 'sku', Price: 'price' })).toBe(matters);
  });

  it('knows that a cost date with points used to be refused', async () => {
    const sheet = await streamSpreadsheet(await saved('SKU;Wholesale;From\nA-1;5;24.12.2026\n'));
    expect(await decimalCommaMatters(sheet, { SKU: 'sku', Wholesale: 'wholesale_cost', From: 'cost_effective_date' })).toBe(true);
  });
});
