import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AMP_CONTENT_TABLES } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';
import { convertPriceBookSpreadsheet, runConversion } from '../src/csv/convert';
import { expandPriceBookSheet, streamPriceBookInputs } from '../src/csv/priceBook';
import { inferPriceBookMappingFromHeaders } from '../src/csv/mapping';
import * as parser from '../src/csv/parse';
import type { CsvConversionDiagnostic } from '../src/csv/engine';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'amp-pricebook-stream-mc3-'));
  dirs.push(dir);
  return dir;
}
function records(path: string) {
  const reader = new AmpSqliteReader(path);
  try {
    // A table newer than the version a package declares is left out of it.
    const present = reader.tableNames();
    return JSON.stringify(Object.fromEntries([...AMP_CONTENT_TABLES, 'package_diagnostics' as const]
      .filter(table => present.includes(table)).map(table => [table, reader.allRows(table)])));
  } finally { reader.close(); }
}

describe('streaming price-book conversion', () => {
  it('preserves collecting expansion records, identities, hashes and diagnostic order', async () => {
    const dir = await directory();
    const path = join(dir, 'prices.csv');
    await writeFile(path, [
      'Type,SKU,Name,Price,Currency,Price CAD,Cost,Is Active',
      'product,A,Switch,9.99,CAD,10.00,2.00,true',
      'service,,Hosting,30.00,USD,,,false',
      'unknown,B,Another,bad,CAD,,,maybe',
      ',,,,ZZZ,,,',
      'product,C,Last,15.00,CAD,,,',
    ].join('\n'));
    const sheet = await parser.parseSpreadsheet(path);
    const mapping = inferPriceBookMappingFromHeaders(sheet.headers);
    const diagnostics: CsvConversionDiagnostic[] = [];
    const legacyInputs = expandPriceBookSheet(sheet, mapping, { label: 'prices.csv', defaultCurrency: 'CAD', diagnostics });
    const legacy = await runConversion({
      outputPath: join(dir, 'legacy.amp'), namespace: 'prices', sourceSystem: 'csv',
      producerName: 'alga-csv-adapter', producerVersion: '1.0.0', inputs: legacyInputs, extraDiagnostics: diagnostics,
    });
    const collecting = vi.spyOn(parser, 'parseSpreadsheet').mockImplementation(async () => { throw new Error('whole-file parse'); });
    const streaming = await convertPriceBookSpreadsheet({
      path: 'prices.csv', outputPath: 'stream.amp', namespace: 'prices', sourceSystem: 'csv', defaultCurrency: 'CAD', mapping,
    }, dir);
    expect(collecting).not.toHaveBeenCalled();
    expect(records(streaming.outputPath)).toBe(records(legacy.outputPath));
    expect(streaming.manifest.content_sha256).toBe(legacy.manifest.content_sha256);
    expect(JSON.stringify(streaming.diagnostics)).toBe(JSON.stringify(legacy.diagnostics));
    expect(streaming.rowCounts).toEqual(legacy.rowCounts);
  });

  it('bounds batches and diagnostic samples while counting every expansion warning', async () => {
    const dir = await directory();
    const path = join(dir, 'warnings.csv');
    await writeFile(path, 'Type,SKU,Name,Price\n' + Array.from({ length: 1200 }, (_, i) => `unknown,P${i},Product ${i},10.00`).join('\n'));
    const append = vi.spyOn(AmpPackageBuilder.prototype, 'appendRows');
    const result = await convertPriceBookSpreadsheet({
      path, outputPath: join(dir, 'out.amp'), namespace: 'prices', sourceSystem: 'csv', defaultCurrency: 'USD',
      mapping: { Type: 'item_kind', SKU: 'sku', Name: 'name', Price: 'price' },
    }, dir);
    expect(result.valid).toBe(true);
    expect(result.rowCounts).toEqual({ products: 1200, catalog_prices: 1200 });
    expect(result.diagnosticCount).toBe(1200);
    expect(result.diagnostics).toHaveLength(500);
    expect(Math.max(...append.mock.calls.map(([, rows]) => rows.length))).toBeLessThanOrEqual(500);
    const reader = new AmpSqliteReader(result.outputPath);
    try {
      expect(reader.allRows('package_diagnostics').find(row => row.code === 'CSV_DIAGNOSTICS_TRUNCATED')).toMatchObject({
        code: 'CSV_DIAGNOSTICS_TRUNCATED', message: '701 further diagnostic(s) were truncated from this table.',
      });
    } finally { reader.close(); }
  });

  it('detects repeated expanded identities across input streams on disk', async () => {
    const dir = await directory();
    const path = join(dir, 'prices.csv');
    await writeFile(path, 'SKU,Name,Price\nA,Widget,2.00\n');
    const sheet = await parser.streamSpreadsheet(path);
    const mapping = inferPriceBookMappingFromHeaders(sheet.headers);
    const inputs = { async *[Symbol.asyncIterator]() {
      yield* streamPriceBookInputs(sheet, mapping, { label: 'prices.csv', defaultCurrency: 'USD' });
      yield* streamPriceBookInputs(sheet, mapping, { label: 'prices.csv', defaultCurrency: 'USD' });
    } };
    const result = await runConversion({ outputPath: join(dir, 'out.amp'), namespace: 'prices', sourceSystem: 'csv',
      producerName: 'test', producerVersion: '1', inputs });
    expect(result.rowCounts).toEqual({ products: 1, catalog_prices: 1 });
    expect(result.diagnostics.filter(d => d.code === 'CSV_DUPLICATE_RECORD')).toHaveLength(2);
    expect(result.valid).toBe(true);
  });
});
