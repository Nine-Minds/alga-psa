import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import {
  CsvDecoder,
  CsvEncodingSniffer,
  CsvReadError,
  defaultDecimalMark,
  detectCsvDelimiter,
  type CsvDelimiter,
  type CsvEncoding,
  type CsvFormat,
  type CsvReadErrorCode,
  type CsvReadErrorDetail,
} from '@alga-psa/core/csvFile';
import Papa from 'papaparse';
import ExcelJS from 'exceljs';
import { withFileRow } from './fileRows';

/**
 * A parsed spreadsheet: the header row plus one string record per data row.
 * `fileRowOf` says where in the file a record stood. Values are raw strings;
 * normalization happens in the engine.
 */
export interface ParsedSheet {
  headers: string[];
  rows: Array<Record<string, string>>;
}

/**
 * Parse a CSV or XLSX file into headers + string records. XLSX is selected
 * by the `.xlsx` extension; everything else is parsed as CSV.
 */
export async function parseSpreadsheet(path: string): Promise<ParsedSheet> {
  if (path.toLowerCase().endsWith('.xlsx')) {
    return parseXlsx(path);
  }
  return parseCsv(path);
}

export interface StreamingSheet {
  headers: string[];
  /** Replayable: lookup feeds may need a second pass without retaining rows. */
  rows: AsyncIterable<Record<string, string>>;
  /** How a CSV file was read. A workbook has none of this. */
  format?: CsvFormat;
}

const READ_FAILURE_CODES = {
  empty: 'csv_empty',
  no_header: 'csv_no_header',
  column_count: 'csv_column_count',
  unclosed_quote: 'csv_unclosed_quote',
  encoding: 'csv_encoding',
} as const satisfies Record<CsvReadErrorCode, string>;

/** A CSV file that cannot be read. The code and the finding travel with the job, for a message the user can act on. */
export class SpreadsheetReadError extends Error {
  readonly code: (typeof READ_FAILURE_CODES)[CsvReadErrorCode];
  readonly reason: CsvReadErrorCode;
  readonly detail: CsvReadErrorDetail;
  readonly diagnostics: Array<{ code: string; message: string; file: string } & CsvReadErrorDetail>;

  constructor(reason: CsvReadErrorCode, path: string, message: string, detail: CsvReadErrorDetail = {}) {
    super(message);
    this.name = 'SpreadsheetReadError';
    this.code = READ_FAILURE_CODES[reason];
    this.reason = reason;
    this.detail = detail;
    this.diagnostics = [{ code: this.code, message, file: basename(path), ...detail }];
  }
}

const DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t', '|'];

/** Reads the whole file once: the first letter that is not ASCII can be far down. */
async function sniffEncoding(path: string): Promise<CsvEncoding> {
  const sniffer = new CsvEncodingSniffer();
  try {
    for await (const chunk of createReadStream(path)) sniffer.push(chunk as Buffer);
    return sniffer.finish();
  } catch (error) {
    throw readError(path, error);
  }
}

function readError(path: string, error: unknown): unknown {
  return error instanceof CsvReadError
    ? new SpreadsheetReadError(error.code, path, `CSV file ${path}: ${error.message}`, error.detail)
    : error;
}

/** For a CSV file imported on its own. In an export of several files an empty one is normal. */
export async function requireRows(sheet: StreamingSheet, path: string): Promise<void> {
  if (!sheet.format) return;
  for await (const _ of sheet.rows) return;
  throw new SpreadsheetReadError('empty', path, `CSV file ${path} has no rows below its header row.`);
}

/**
 * CSV stays on disk; XLSX keeps its existing workbook parsing behaviour. `chosen` is what the user says about a CSV file,
 * the rest is detected.
 */
export async function streamSpreadsheet(path: string, chosen: Partial<CsvFormat> = {}): Promise<StreamingSheet> {
  if (path.toLowerCase().endsWith('.xlsx')) {
    const sheet = await parseXlsx(path);
    return { headers: sheet.headers, rows: { async *[Symbol.asyncIterator]() { yield* sheet.rows; } } };
  }
  const encoding = chosen.encoding ?? await sniffEncoding(path);
  const source: CsvSource = { path, encoding, delimiter: chosen.delimiter };
  const first = csvCells(source);
  const headerRow = ((await first.next()).value as CsvRecord | undefined)?.cells;
  await first.return(undefined);
  const seenHeaders = new Set<string>();
  const headersByColumn = (headerRow ?? []).map(raw => {
    const normalized = String(raw ?? '').replace(/^\uFEFF/, '');
    if (!normalized.trim()) return '';
    let header = normalized, suffix = 0;
    while (seenHeaders.has(header)) header = `${normalized}_${++suffix}`;
    seenHeaders.add(header);
    return header;
  });
  const headers = headersByColumn.filter(Boolean);
  if (!headers.length) {
    const blank = (await stat(path)).size > 3; // more than a byte order mark
    throw new SpreadsheetReadError(blank ? 'no_header' : 'empty', path, `CSV file ${path} has no header row.`);
  }
  const delimiter = source.delimiter ?? ',';
  const format: CsvFormat = { encoding, delimiter, decimalMark: chosen.decimalMark ?? defaultDecimalMark(delimiter) };
  return { headers, format, rows: { async *[Symbol.asyncIterator]() {
    let isHeader = true;
    for await (const { cells, row } of csvCells(source)) {
      if (isHeader) { isHeader = false; continue; }
      if (cells.length !== headersByColumn.length) {
        throw new SpreadsheetReadError(
          'column_count', path,
          `CSV file ${path}: row ${row} has ${cells.length} columns; expected ${headersByColumn.length}. Check for missing or extra delimiters.`,
          { row, found: cells.length, expected: headersByColumn.length },
        );
      }
      const record: Record<string, string> = Object.create(null);
      headersByColumn.forEach((header, column) => { if (header) record[header] = String(cells[column] ?? ''); });
      yield withFileRow(record, row);
    }
  } } };
}

interface CsvSource {
  path: string;
  encoding: CsvEncoding;
  /** Found in the first chunk when the user did not choose it. */
  delimiter?: CsvDelimiter;
}

interface CsvRecord {
  cells: string[];
  /** Position in the file. The header row is 1, and blank rows count. */
  row: number;
}

async function* decodedChunks({ path, encoding }: CsvSource): AsyncGenerator<string> {
  const decoder = new CsvDecoder(encoding);
  for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) {
    const text = decoder.decode(chunk as Buffer);
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

/**
 * Consume one 64 KiB chunk at a time. Papa's pause stops its parser, not the
 * underlying fs stream: its streamer can queue chunks while a consumer awaits
 * I/O. The production row consumer only does synchronous SQLite work between
 * yields. If it starts awaiting I/O, also pause/resume the source stream here
 * and test slow-consumer memory before relying on this bound.
 */
async function* csvCells(csv: CsvSource): AsyncGenerator<CsvRecord> {
  const { path } = csv;
  const source = Readable.from(decodedChunks(csv), { highWaterMark: 1 });
  let parser: Papa.Parser | undefined, pending: CsvRecord[] | undefined, failure: unknown;
  let done = false;
  let parsedRows = 0;
  let wake: (() => void) | undefined;
  Papa.parse<string[]>(source, {
    // Keep empty records until after counting: Papa quote errors use the raw
    // chunk row index, before its skipEmptyLines filtering.
    header: false, skipEmptyLines: false,
    delimiter(input) {
      csv.delimiter ??= detectCsvDelimiter(input, DELIMITERS);
      return csv.delimiter;
    },
    chunk(result, handle) {
      parser = handle;
      handle.pause();
      if (result.errors.length) {
        const first = result.errors[0];
        const row = first.row === undefined ? undefined : parsedRows + first.row + 1;
        const location = row === undefined ? '' : ` (data row ${row})`;
        failure = new SpreadsheetReadError('unclosed_quote', path, `Could not parse CSV file ${path}: ${first.message}${location}`, { row });
      }
      pending = result.data
        .map((cells, index) => ({ cells, row: parsedRows + index + 1 }))
        .filter(({ cells }) => cells.join('').trim().length > 0);
      parsedRows += result.data.length;
      wake?.();
    },
    complete() { done = true; wake?.(); },
    error(error) { failure = readError(path, error); done = true; wake?.(); },
  });
  try {
    for (;;) {
      if (!pending && !done && !failure) await new Promise<void>(resolve => { wake = resolve; });
      wake = undefined;
      if (failure) throw failure;
      if (pending) {
        const rows = pending; pending = undefined;
        yield* rows;
        parser?.resume();
      } else if (done) return;
    }
  } finally { parser?.abort(); source.destroy(); }
}

async function parseCsv(path: string): Promise<ParsedSheet> {
  const sheet = await streamSpreadsheet(path);
  const rows: Record<string, string>[] = [];
  for await (const row of sheet.rows) rows.push(row);
  return { headers: sheet.headers, rows };
}

async function parseXlsx(path: string): Promise<ParsedSheet> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error(`XLSX file ${path} contains no worksheets.`);
  }
  const sheet = worksheetToSheet(worksheet);
  if (!sheet) {
    throw new Error(`XLSX file ${path}: the first row of worksheet "${worksheet.name}" has no headers.`);
  }
  return sheet;
}

/** A worksheet's name plus its parsed contents. */
export interface ParsedWorksheet extends ParsedSheet {
  name: string;
}

/** Every worksheet with a header row, in workbook order; sheets without one are skipped. */
export async function parseXlsxSheets(path: string): Promise<ParsedWorksheet[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const sheets: ParsedWorksheet[] = [];
  for (const worksheet of workbook.worksheets) {
    const sheet = worksheetToSheet(worksheet);
    if (sheet) sheets.push({ name: worksheet.name, ...sheet });
  }
  return sheets;
}

/** Null when the first row has no headers. */
function worksheetToSheet(worksheet: ExcelJS.Worksheet): ParsedSheet | null {
  const headerRow = worksheet.getRow(1);
  const headersByColumn = new Map<number, string>();
  for (let column = 1; column <= headerRow.cellCount; column += 1) {
    const header = cellString(headerRow.getCell(column)).trim();
    if (header.length > 0) {
      headersByColumn.set(column, header);
    }
  }
  if (headersByColumn.size === 0) {
    return null;
  }

  const rows: Array<Record<string, string>> = [];
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) {
      return;
    }
    const record: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [column, header] of headersByColumn) {
      record[header] = cellString(row.getCell(column));
    }
    rows.push(withFileRow(record, rowNumber));
  });

  return { headers: [...headersByColumn.values()], rows };
}

function cellString(cell: ExcelJS.Cell): string {
  // Date cells convert deterministically instead of through the cell's
  // display format, which is locale-dependent. So does a date that a formula
  // computed, whose text would depend on this machine's time zone.
  const value = cell.formula ? cell.result : cell.value;
  if (value instanceof Date) {
    return value.toISOString().replace(/\.000Z$/, 'Z');
  }
  return cell.text ?? '';
}
