import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { streamSpreadsheet } from '../src/csv/parse';

describe('streamed CSV quote diagnostics', () => {
  for (const newline of ['\n', '\r\n']) for (const malformed of ['"unterminated', '"bad"quote']) {
    it(`preserves whole-parser row positions across chunks (${JSON.stringify(newline)}, ${malformed})`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'csv-errors-mc3-'));
      const path = join(dir, 'input.csv');
      // Blank rows count in Papa's quote errors; quoted multiline cells count
      // as one record. Include both on each side of the 64 KiB boundary.
      const text = ['id,name', ...Array.from({ length: 4000 }, (_, i) =>
        i % 5 === 0 ? '  ,  ' : `${i},"a multiline${newline}${'x'.repeat(35)}"`), `4001,${malformed}`].join(newline);
      const first = Papa.parse(text, { header: true, skipEmptyLines: 'greedy' }).errors[0];
      expect(Buffer.byteLength(text)).toBeGreaterThan(130000);
      expect(first.type).toBe('Quotes');
      try {
        await writeFile(path, text);
        await expect((async () => {
          const sheet = await streamSpreadsheet(path);
          for await (const _ of sheet.rows) { /* consume */ }
        })()).rejects.toMatchObject({
          code: 'csv_unclosed_quote', detail: { row: first.row! + 1 },
          message: `Invalid CSV quoting in row ${first.row! + 1}.`,
        });
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }
});
