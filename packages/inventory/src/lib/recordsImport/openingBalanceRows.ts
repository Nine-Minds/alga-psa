import { toMinorUnits } from '@alga-psa/core';
import type { CsvFileContents } from '@alga-psa/core/csvFile';
import { readCsvDecimal } from '@alga-psa/core/csvValues';
import { RECORDS_IMPORT_ROW_COLUMN } from '@alga-psa/shared/lib/recordsImport/file';
import { RECORDS_IMPORT_MAX_ROWS, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { stockMessage } from './openingBalanceImportMessages';

/**
 * Reads an opening balances CSV. The dialog, the preview and the row importer use the same functions, so they agree on
 * what a row says. Free of server imports.
 */

export interface CsvParseResult {
  header: string[];
  rows: string[][];
}

export function parseCsv(text: string): CsvParseResult {
  const parsedRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;

  const commitField = () => {
    row.push(field);
    field = '';
    atFieldStart = true;
  };

  const commitRow = () => {
    commitField();
    if (row.length > 1 || row[0] !== '') {
      parsedRows.push(row);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          atFieldStart = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === ',') {
      commitField();
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      commitRow();
    } else if (ch === '\n') {
      commitRow();
    } else {
      field += ch;
      atFieldStart = false;
    }
  }

  if (row.length > 0 || field !== '') {
    commitRow();
  }

  return {
    header: parsedRows[0] ?? [],
    rows: parsedRows.slice(1),
  };
}

const OPENING_BALANCE_HEADERS = ['sku', 'product', 'location', 'quantity', 'serial_number', 'mac_address', 'unit_cost'] as const;

/** The cells of one row as typed. The import file carries exactly these. */
export type OpeningBalanceValues = Partial<Record<(typeof OPENING_BALANCE_HEADERS)[number], string>>;

export interface OpeningBalanceFileRow {
  /** From the text's own row number column. Without one it counts data rows: the row under the headers is 1. */
  rowNumber: number;
  values: OpeningBalanceValues;
}

const headerKey = (value: string) => value.trim().replace(/^\uFEFF/, '').toLowerCase();

export interface AmbiguousOpeningBalanceValue {
  row: number;
  column: 'quantity' | 'unit_cost';
  value: string;
}

/**
 * The user's file as `readOpeningBalanceRows` reads it: commas, decimal points, and the row numbers of the file. A number
 * that can mean two things is made unreadable, so that its row is refused and still counts as one of its product.
 */
export function openingBalanceFileText(contents: CsvFileContents): { csvText: string; ambiguous: AmbiguousOpeningBalanceValue[] } {
  const ambiguous: AmbiguousOpeningBalanceValue[] = [];
  const headers = contents.headers.map(headerKey);
  const numbers = (['quantity', 'unit_cost'] as const).map((name) => [name, headers.indexOf(name)] as const);
  const rows = contents.rows.map((cells, index) => {
    const row = contents.rowNumbers[index];
    const written = [...cells];
    for (const [name, column] of numbers) {
      if (!cells[column]?.trim()) continue;
      const number = readCsvDecimal(cells[column], contents.format.decimalMark);
      if (number.ok) written[column] = number.canonical;
      else if (number.reason === 'ambiguous') {
        written[column] = `${cells[column]} ?`;
        ambiguous.push({ row, column: name, value: cells[column] });
      }
    }
    return [...written, String(row)];
  });
  const quoted = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  const csvText = [[...contents.headers, RECORDS_IMPORT_ROW_COLUMN], ...rows].map((cells) => cells.map(quoted).join(',')).join('\n');
  return { csvText, ambiguous };
}

/** The rows of the user's file, or what is wrong with the file as a whole. */
export function readOpeningBalanceRows(csvText: string): { rows: OpeningBalanceFileRow[]; errors: RecordsImportMessage[] } {
  // PostgreSQL cannot store U+0000. The import file drops it too, so the preview sees the same row.
  const parsed = parseCsv(csvText.replaceAll('\u0000', ''));
  if (parsed.header.length === 0) {
    return { rows: [], errors: [stockMessage('headerRowMissing', 'The file needs a header row')] };
  }
  if (parsed.rows.length > RECORDS_IMPORT_MAX_ROWS) {
    return {
      rows: [],
      errors: [stockMessage('tooManyRows', `A file can hold at most ${RECORDS_IMPORT_MAX_ROWS} rows`, { max: RECORDS_IMPORT_MAX_ROWS })],
    };
  }
  const headers = parsed.header.map(headerKey);
  const missing = OPENING_BALANCE_HEADERS.filter((name) => !headers.includes(name));
  if (missing.length > 0) {
    return { rows: [], errors: missing.map((column) => stockMessage('columnMissing', `Missing column: ${column}`, { column })) };
  }
  const columns = OPENING_BALANCE_HEADERS.map((name) => [name, headers.indexOf(name)] as const);
  const numberColumn = headers.lastIndexOf(RECORDS_IMPORT_ROW_COLUMN);
  return {
    rows: parsed.rows.map((cells, index) => ({
      rowNumber: Number(cells[numberColumn]) || index + 1,
      values: Object.fromEntries(columns.map(([name, column]) => [name, cells[column]])),
    })),
    errors: [],
  };
}

/**
 * The rows in the order the import writes them: quantities without a cost last. A row with a cost moves the average cost
 * over all stock on hand, so a quantity without one that this file added before it would distort the result.
 */
export function inImportOrder(rows: readonly OpeningBalanceFileRow[]): OpeningBalanceFileRow[] {
  const uncosted = ({ values }: OpeningBalanceFileRow) => !cell(values.serial_number) && !cell(values.unit_cost);
  return [...rows.filter((row) => !uncosted(row)), ...rows.filter(uncosted)];
}

/** The row for the import file. `item` lets the results name a row that has no saved record. */
export const toImportFileRow = ({ values }: OpeningBalanceFileRow) => ({
  item: [values.sku, values.product].map((name) => name?.trim()).filter(Boolean).join(' / '),
  ...values,
});

export interface OpeningBalanceRow {
  sku: string | null;
  product: string | null;
  location: string;
  /** 1 for a row with a serial number. */
  quantity: number;
  serial_number: string | null;
  mac_address: string | null;
  unit_cost_cents: number | null;
}

/** Far more than a real row needs, and far below the size at which the engine refuses the whole file. */
const MAX_ROW_LENGTH = 4000;
/** Quantities are stored in an integer column. */
const MAX_QUANTITY = 2_147_483_647;

const cell = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function parsePositiveInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed > 0 && parsed <= MAX_QUANTITY ? parsed : null;
}

function parseCostMinorUnits(value: string, currencyCode: string): number | null {
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  const minorUnits = toMinorUnits(parsed, undefined, currencyCode);
  return Number.isSafeInteger(minorUnits) ? minorUnits : null;
}

/** What a row says, or everything that is wrong with it. */
export function shapeOpeningBalanceRow(
  values: OpeningBalanceValues,
  currencyCode: string,
): { row: OpeningBalanceRow; errors: [] } | { row: null; errors: RecordsImportMessage[] } {
  if (OPENING_BALANCE_HEADERS.reduce((length, name) => length + (values[name]?.length ?? 0), 0) > MAX_ROW_LENGTH) {
    return { row: null, errors: [stockMessage('rowTooLong', 'This row is too long to import')] };
  }
  const errors: RecordsImportMessage[] = [];
  const [sku, product, location, serial] = [cell(values.sku), cell(values.product), cell(values.location), cell(values.serial_number)];
  if (!sku && !product) errors.push(stockMessage('productMissing', 'SKU or product is required'));
  if (!location) errors.push(stockMessage('locationMissing', 'Location is required'));

  const quantityText = cell(values.quantity);
  const quantity = quantityText ? parsePositiveInteger(quantityText) : null;
  if (quantityText && quantity === null) {
    errors.push(stockMessage('quantityInvalid', 'Quantity must be a positive whole number'));
  } else if (serial && quantity !== null && quantity !== 1) {
    errors.push(stockMessage('serialQuantity', 'A row with a serial number must have a quantity of 1 or none'));
  } else if (!serial && quantity === null) {
    errors.push(stockMessage('quantityMissing', 'Quantity is required for a row without a serial number'));
  }

  const costText = cell(values.unit_cost);
  const unitCost = costText ? parseCostMinorUnits(costText, currencyCode) : null;
  if (costText && unitCost === null) errors.push(stockMessage('costInvalid', 'Unit cost must be zero or a positive amount'));

  if (errors.length > 0) return { row: null, errors };
  return {
    row: {
      sku: sku || null,
      product: product || null,
      location,
      quantity: quantity ?? 1,
      serial_number: serial || null,
      // A MAC address belongs to one device, so it says nothing about a bulk quantity.
      mac_address: (serial && cell(values.mac_address)) || null,
      unit_cost_cents: unitCost,
    },
    errors: [],
  };
}
