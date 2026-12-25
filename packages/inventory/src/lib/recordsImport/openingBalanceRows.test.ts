import { describe, expect, it } from 'vitest';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { OPENING_BALANCE_RECORDS_IMPORT_FIELDS, parseOpeningBalanceImportOptions } from './fields';
import { inImportOrder, parseCsv, readOpeningBalanceRows, shapeOpeningBalanceRow, toImportFileRow } from './openingBalanceRows';

/**
 * Opening-balance import is how a tenant's physical stock first enters the
 * system, so a row silently mis-shaped here becomes a permanent inventory
 * discrepancy rather than a visible error.
 */

const HEADER = 'sku,product,location,quantity,serial_number,mac_address,unit_cost';

/** Build a CSV with the canonical header and the given data lines. */
function csv(...lines: string[]): string {
  return [HEADER, ...lines].join('\n');
}

/** Shapes every data line, as the preview does. A row with an error is null. */
function shape(...lines: string[]) {
  const shaped = readOpeningBalanceRows(csv(...lines)).rows
    .map(({ rowNumber, values }) => ({ rowNumber, ...shapeOpeningBalanceRow(values, 'USD') }));
  return {
    rows: shaped.map(({ row }) => row),
    errors: shaped.flatMap(({ rowNumber, errors }) => errors.map(({ text }) => ({ row: rowNumber, message: text }))),
  };
}

describe('parseCsv', () => {
  it('splits the header from the data rows', () => {
    const result = parseCsv('a,b\n1,2\n3,4');
    expect(result.header).toEqual(['a', 'b']);
    expect(result.rows).toEqual([['1', '2'], ['3', '4']]);
  });

  it('returns an empty header for empty input', () => {
    expect(parseCsv('')).toEqual({ header: [], rows: [] });
  });

  it('reads the last row when the file has no trailing newline', () => {
    expect(parseCsv('a,b\n1,2').rows).toEqual([['1', '2']]);
  });

  it('handles both LF and CRLF line endings', () => {
    expect(parseCsv('a,b\r\n1,2\r\n3,4').rows).toEqual([['1', '2'], ['3', '4']]);
  });

  it('keeps commas, quotes and newlines inside a quoted field', () => {
    const { rows } = parseCsv('a,b\n"x,y","say ""hi"""\n"line1\nline2",z');
    expect(rows[0]).toEqual(['x,y', 'say "hi"']);
    expect(rows[1][0]).toBe('line1\nline2');
  });

  it('preserves spacing inside a quoted field', () => {
    expect(parseCsv('a\n"  padded  "').rows[0][0]).toBe('  padded  ');
  });

  it('treats a quote after the field start as literal text', () => {
    expect(parseCsv('a\nab"cd').rows[0][0]).toBe('ab"cd');
  });

  it('preserves empty cells rather than collapsing them', () => {
    expect(parseCsv('a,b,c\n1,,3').rows[0]).toEqual(['1', '', '3']);
  });

  it('skips a completely blank line', () => {
    expect(parseCsv('a,b\n1,2\n\n3,4').rows).toEqual([['1', '2'], ['3', '4']]);
  });
});

describe('readOpeningBalanceRows', () => {
  const problems = (text: string) => readOpeningBalanceRows(text).errors.map((error) => error.text);

  it('rejects a file with no header row', () => {
    expect(readOpeningBalanceRows('')).toMatchObject({ rows: [], errors: [{ text: 'The file needs a header row' }] });
  });

  it('names every missing column', () => {
    expect(problems('sku,location\nW-1,Warehouse')).toEqual(
      ['product', 'quantity', 'serial_number', 'mac_address', 'unit_cost'].map((column) => `Missing column: ${column}`),
    );
  });

  it('accepts headers in any case and any column order, and leaves other columns out', () => {
    const { rows, errors } = readOpeningBalanceRows('UNIT_COST,Notes,Mac_Address,Serial_Number,Quantity,Location,Product,SKU\n1.50,x,,,2,Warehouse,Widget,W-1');
    expect(errors).toEqual([]);
    expect(rows).toEqual([{
      rowNumber: 1,
      values: { sku: 'W-1', product: 'Widget', location: 'Warehouse', quantity: '2', serial_number: '', mac_address: '', unit_cost: '1.50' },
    }]);
  });

  it('tolerates a UTF-8 BOM on the first header', () => {
    // Excel writes one on export; without stripping it the sku column goes missing.
    expect(problems(`\uFEFF${HEADER}\nW-1,,Warehouse,1,,,`)).toEqual([]);
  });

  it('refuses a file above 100,000 rows and takes one of exactly that size', () => {
    const file = (rows: number) => `${HEADER}\n${'W-1,,Warehouse,1,,,\n'.repeat(rows)}`;
    expect(readOpeningBalanceRows(file(100_000)).rows).toHaveLength(100_000);
    expect(readOpeningBalanceRows(file(100_001))).toMatchObject({ rows: [], errors: [{ params: { max: 100_000 } }] });
  });

  it('writes an import file with the cells as typed and the numbers of the user\'s rows', () => {
    const { rows } = readOpeningBalanceRows(csv('W-1, Widget ,Warehouse, 5 ,,,1.50', ',,,,,,', ',Radio,Van,,SN-1,,'));
    const sent = rows.filter((row) => row.rowNumber !== 2);
    expect(serializeRecordsImportFile(OPENING_BALANCE_RECORDS_IMPORT_FIELDS, sent.map(toImportFileRow), sent.map((row) => row.rowNumber)).split('\r\n')).toEqual([
      '"item","sku","product","location","quantity","serial_number","mac_address","unit_cost","__row"',
      '"W-1 / Widget","W-1"," Widget ","Warehouse"," 5 ","","","1.50","1"',
      '"Radio","","Radio","Van","","SN-1","","","3"',
      '',
    ]);
  });

  it('puts quantities without a cost last, and keeps the order of the file otherwise', () => {
    const { rows } = readOpeningBalanceRows(csv('A,,Main,1,,,', 'B,,Main,1,,,2', 'C,,Main,,SN-1,,', 'D,,Main,1,, , ', 'E,,Main,1,,,0'));
    expect(inImportOrder(rows).map((row) => row.rowNumber)).toEqual([2, 3, 5, 1, 4]);
  });
});

describe('parseOpeningBalanceImportOptions', () => {
  it('gives a blank batch label the usual one, so that a repeat is recognised', () => {
    expect(parseOpeningBalanceImportOptions(undefined)).toEqual({ batchLabel: 'opening-balance', createMissingSettings: true });
    expect(parseOpeningBalanceImportOptions({ batchLabel: '  ' }).batchLabel).toBe('opening-balance');
    expect(parseOpeningBalanceImportOptions({ batchLabel: ' Van 2 ', createMissingSettings: false })).toEqual({ batchLabel: 'Van 2', createMissingSettings: false });
    expect(() => parseOpeningBalanceImportOptions({ batchLabel: 'x'.repeat(201) })).toThrow();
  });
});

describe('shapeOpeningBalanceRow', () => {
  it('accepts a bulk row identified by sku', () => {
    const { rows, errors } = shape('W-1,,Warehouse,5,,,');

    expect(errors).toEqual([]);
    expect(rows[0]).toMatchObject({
      sku: 'W-1', product: null, location: 'Warehouse', quantity: 5, serial_number: null,
    });
  });

  it('accepts a bulk row identified by product name alone', () => {
    const { errors } = shape(',Widget,Warehouse,5,,,');
    expect(errors).toEqual([]);
  });

  it('requires either a sku or a product', () => {
    const { errors } = shape(',,Warehouse,5,,,');
    expect(errors).toEqual([{ row: 1, message: 'SKU or product is required' }]);
  });

  it('requires a location', () => {
    const { errors } = shape('W-1,,,5,,,');
    expect(errors.map(e => e.message)).toContain('Location is required');
  });

  it('numbers errors by data row, not by file line', () => {
    const { errors } = shape('W-1,,Warehouse,5,,,', ',,Warehouse,5,,,');
    expect(errors[0].row).toBe(2);
  });

  describe('quantity', () => {
    it('requires a quantity on bulk rows', () => {
      const { errors } = shape('W-1,,Warehouse,,,,');
      expect(errors.map(e => e.message)).toContain('Quantity is required for a row without a serial number');
    });

    it('rejects zero, negatives, decimals and non-numeric text', () => {
      for (const q of ['0', '-1', '1.5', 'many', '1e3', '2147483648']) {
        const { errors } = shape(`W-1,,Warehouse,${q},,,`);
        expect(errors.map(e => e.message), `quantity: ${q}`)
          .toContain('Quantity must be a positive whole number');
      }
    });

    it('accepts a plain positive integer', () => {
      const { rows, errors } = shape('W-1,,Warehouse,42,,,');
      expect(errors).toEqual([]);
      expect(rows[0]!.quantity).toBe(42);
    });

    it('tolerates padding around the number', () => {
      // Spreadsheet exports pad numeric columns; the value is still unambiguous.
      const { rows, errors } = shape('W-1,,Warehouse,  2  ,,,');
      expect(errors).toEqual([]);
      expect(rows[0]!.quantity).toBe(2);
    });
  });

  describe('serialized rows', () => {
    it('allows a serialized row with no quantity', () => {
      const { rows, errors } = shape('W-1,,Warehouse,,SN-1,,');
      expect(errors).toEqual([]);
      expect(rows[0]).toMatchObject({ serial_number: 'SN-1', quantity: 1 });
    });

    it('allows a serialized row with quantity 1', () => {
      const { errors } = shape('W-1,,Warehouse,1,SN-1,,');
      expect(errors).toEqual([]);
    });

    it('rejects a serialized row claiming more than one unit', () => {
      // A serial number identifies exactly one physical unit.
      const { errors } = shape('W-1,,Warehouse,2,SN-1,,');
      expect(errors.map(e => e.message)).toContain('A row with a serial number must have a quantity of 1 or none');
    });

    it('keeps the MAC address only on serialized rows', () => {
      const serialized = shape('W-1,,Warehouse,1,SN-1,AA:BB:CC:DD:EE:FF,');
      const bulk = shape('W-1,,Warehouse,5,,AA:BB:CC:DD:EE:FF,');

      expect(serialized.rows[0]!.mac_address).toBe('AA:BB:CC:DD:EE:FF');
      // A MAC belongs to one device; on a bulk row it cannot identify anything.
      expect(bulk.rows[0]!.mac_address).toBeNull();
    });
  });

  describe('unit cost', () => {
    it('converts a decimal amount to minor units', () => {
      const { rows, errors } = shape('W-1,,Warehouse,1,,,12.34');
      expect(errors).toEqual([]);
      expect(rows[0]!.unit_cost_cents).toBe(1234);
    });

    it('accepts a whole number and zero', () => {
      expect(shape('W-1,,Warehouse,1,,,15').rows[0]!.unit_cost_cents).toBe(1500);
      expect(shape('W-1,,Warehouse,1,,,0').rows[0]!.unit_cost_cents).toBe(0);
    });

    it('leaves the cost null when the column is blank', () => {
      const { rows, errors } = shape('W-1,,Warehouse,1,,,');
      expect(errors).toEqual([]);
      expect(rows[0]!.unit_cost_cents).toBeNull();
    });

    it('rejects negative and non-numeric costs', () => {
      // 1,234 is quoted so it stays one field — unquoted it would simply be two
      // CSV columns, which is a different (and harmless) thing.
      for (const cost of ['-1', '-0.01', 'free', '"1,234"', '$5']) {
        const { errors } = shape(`W-1,,Warehouse,1,,,${cost}`);
        expect(errors.map(e => e.message), `cost: ${cost}`)
          .toContain('Unit cost must be zero or a positive amount');
      }
    });
  });

  it('reports every problem in a file rather than stopping at the first', () => {
    const { errors } = shape(
      ',,Warehouse,5,,,',
      'W-1,,,0,,,',
      'W-2,,Warehouse,1,,,-3',
    );

    expect(new Set(errors.map(e => e.row))).toEqual(new Set([1, 2, 3]));
  });

  it('refuses a row that could make the engine refuse the whole file', () => {
    // A quote that is never closed takes the rest of the file into one cell.
    const { errors } = shape('W-1,,Warehouse,1,,,', `W-1,,Warehouse,1,,,"${'x'.repeat(5000)}`);
    expect(errors).toEqual([{ row: 2, message: 'This row is too long to import' }]);
  });
});
