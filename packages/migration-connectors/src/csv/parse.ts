import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import {
  CsvDecoder,
  CsvEncodingSniffer,
  CsvReadError,
  defaultDecimalMark,
  decodeSpreadsheetBytes,
  detectCsvDelimiter,
  type CsvDelimiter,
  type CsvEncoding,
  type CsvFormat,
  type CsvReadErrorCode,
  type CsvReadErrorDetail,
} from '@alga-psa/core/csvFile';
import { DelimitedColumnSample, detectDelimitedColumns } from '@alga-psa/core/csvParser';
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
  /** Ordered physical labels before display suffixes, including empty positions. */
  sourceHeaders: string[];
  rows: Array<Record<string, string>>;
  encoding?: CsvEncoding;
  encodingAssumed?: boolean;
  format?: CsvFormat;
}

export type SpreadsheetParseFailure =
  | { code: 'ROW_WIDTH'; params: { row: number; expected: number; actual: number } }
  | { code: 'MALFORMED_QUOTES'; params: { row: number } }
  | { code: 'NO_HEADER' | 'UNDETECTABLE_DELIMITER' | 'UNREADABLE_WORKBOOK' | 'NO_WORKSHEET'; params: Record<string, never> };

export class SpreadsheetParseError extends Error {
  readonly code: SpreadsheetParseFailure['code'];
  readonly params: SpreadsheetParseFailure['params'];

  constructor(failure: SpreadsheetParseFailure) {
    const { code, params } = failure;
    super(spreadsheetParseMessage(failure));
    this.name = 'SpreadsheetParseError';
    this.code = code;
    this.params = params;
  }
}

function spreadsheetParseMessage({ code, params }: SpreadsheetParseFailure): string {
  switch (code) {
    case 'ROW_WIDTH': return `CSV row ${params.row} has ${params.actual} columns; expected ${params.expected}.`;
    case 'MALFORMED_QUOTES': return `Invalid CSV quoting in row ${params.row}.`;
    case 'NO_HEADER': return 'The spreadsheet has no header row.';
    case 'UNDETECTABLE_DELIMITER': return 'The CSV separator could not be determined.';
    case 'UNREADABLE_WORKBOOK': return 'The workbook could not be opened.';
    case 'NO_WORKSHEET': return 'The workbook has no worksheet.';
  }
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

export interface StreamingSheet extends Pick<ParsedSheet, 'headers' | 'sourceHeaders'> {
  /** Replayable: lookup feeds may need a second pass without retaining rows. */
  rows: AsyncIterable<Record<string, string>>;
  /** How a CSV file was read. A workbook has none of this. */
  format?: CsvFormat;
  encodingAssumed?: boolean;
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
const UNSUPPORTED_SEPARATORS = ['\x1e', '\x1f'] as const;

function unsupportedSeparator(text: string): boolean {
  // Check outside quotes. Papa recognizes record and unit separators, but
  // AMP only supports the four separators above and genuine single columns.
  return detectDelimitedColumns(text, UNSUPPORTED_SEPARATORS) !== ',';
}

function delimiterSample(encoding: CsvEncoding, spreadsheet: boolean) {
  // The parser validates Unicode. While sampling, an unmarked UTF-8 candidate
  // can still turn out to be Windows-1252.
  const decoder = new TextDecoder(encoding);
  const sample = new DelimitedColumnSample(DELIMITERS, true);
  const unsupported = spreadsheet ? new DelimitedColumnSample(UNSUPPORTED_SEPARATORS) : undefined;
  const complete = () => sample.complete && (!unsupported || unsupported.complete);
  const push = (text: string) => {
    sample.push(text);
    unsupported?.push(text);
  };
  return {
    complete,
    push(chunk: Buffer) {
      if (!complete()) push(decoder.decode(chunk, { stream: true }));
    },
    finish() {
      if (!complete()) push(decoder.decode());
      const delimiter = sample.finish();
      return {
        delimiter,
        newline: sample.newline,
        unsupported: delimiter === ',' && unsupported !== undefined && unsupported.finish() !== ',',
      };
    },
  };
}

/** Sample the delimiter during the encoding pass, retaining counts and at most the leading encoding probe. */
async function csvFormatProbe(path: string, chosen: Partial<CsvFormat>, spreadsheet: boolean): Promise<{
  encoding: CsvEncoding;
  assumed: boolean;
  delimiter: CsvDelimiter;
  newline?: CsvSource['newline'];
  unsupported?: boolean;
}> {
  if (chosen.encoding && chosen.delimiter) return { encoding: chosen.encoding, assumed: false, delimiter: chosen.delimiter };
  const sniffer = chosen.encoding ? undefined : new CsvEncodingSniffer(spreadsheet);
  let head: Buffer[] = [];
  let samples: Map<CsvEncoding, ReturnType<typeof delimiterSample>> | undefined;
  const makeSamples = (encoding?: CsvEncoding) => {
    const candidates: CsvEncoding[] = encoding ? [encoding] : ['utf-8', 'windows-1252'];
    return new Map(candidates.map(candidate => [candidate, delimiterSample(candidate, spreadsheet)] as const));
  };
  try {
    for await (const chunk of createReadStream(path)) {
      if (sniffer && !sniffer.settledSpreadsheetEncoding) sniffer.push(chunk as Buffer);
      if (!chosen.delimiter) {
        if (!samples) {
          head.push(chunk as Buffer);
          if (sniffer && !sniffer.hasLeadingSample) continue;
          samples = makeSamples(chosen.encoding ?? sniffer?.identifiedUnicodeEncoding ?? sniffer?.settledSpreadsheetEncoding);
          for (const leading of head) for (const sample of samples.values()) sample.push(leading);
          head = [];
        } else {
          for (const sample of samples.values()) sample.push(chunk as Buffer);
        }
      }
      if ((!sniffer || sniffer.settledSpreadsheetEncoding)
        && (chosen.delimiter || (samples && [...samples.values()].every(sample => sample.complete())))) break;
    }
    const encoding = chosen.encoding ?? sniffer!.finish();
    if (!chosen.delimiter && !samples) {
      samples = makeSamples(encoding);
      for (const chunk of head) samples.get(encoding)!.push(chunk);
    }
    return {
      encoding,
      assumed: sniffer?.assumed ?? false,
      delimiter: chosen.delimiter ?? ',',
      ...samples?.get(encoding)?.finish(),
    };
  } catch (error) {
    throw readError(path, error);
  }
}

function readError(path: string, error: unknown): unknown {
  return error instanceof CsvReadError
    ? new SpreadsheetReadError(error.code, path, error.message, error.detail)
    : error;
}

/** For a CSV file imported on its own. In an export of several files an empty one is normal. */
export async function requireRows(sheet: StreamingSheet, path: string): Promise<void> {
  if (!sheet.format) return;
  for await (const _ of sheet.rows) return;
  throw new SpreadsheetReadError('empty', path, 'The CSV has no rows below its header row.');
}

/**
 * CSV stays on disk; XLSX keeps its existing workbook parsing behaviour. `chosen` is what the user says about a CSV file,
 * the rest is detected. Named feeds keep the historical last-cell lookup for repeated XLSX names.
 */
export async function streamSpreadsheet(
  path: string,
  chosen: Partial<CsvFormat> = {},
  mode: 'feed' | 'spreadsheet' | 'named-feed' = 'feed',
): Promise<StreamingSheet> {
  if (path.toLowerCase().endsWith('.xlsx')) {
    const sheet = await parseXlsx(path, mode === 'named-feed' ? 'last-value' : 'independent');
    return { headers: sheet.headers, sourceHeaders: sheet.sourceHeaders, rows: { async *[Symbol.asyncIterator]() { yield* sheet.rows; } } };
  }
  const spreadsheet = mode === 'spreadsheet';
  const { encoding, assumed, delimiter, newline, unsupported } = await csvFormatProbe(path, chosen, spreadsheet);
  const source: CsvSource = { path, encoding, delimiter, newline, spreadsheet };
  const header = await headerRecord(csvCells(source));
  const sourceHeaders = withoutHeaderBom(header?.cells ?? []);
  const headersByColumn = uniqueHeaders(sourceHeaders);
  const headers = headersByColumn.filter(Boolean);
  if (!headers.length) {
    if (spreadsheet) throw new SpreadsheetParseError({ code: 'NO_HEADER', params: {} });
    const blank = (await stat(path)).size > 3; // more than a byte order mark
    throw new SpreadsheetReadError(blank ? 'no_header' : 'empty', path, 'The CSV has no header row.');
  }
  if (unsupported && headersByColumn.length === 1) {
    throw new SpreadsheetParseError({ code: 'UNDETECTABLE_DELIMITER', params: {} });
  }
  const format: CsvFormat = { encoding, delimiter, decimalMark: chosen.decimalMark ?? defaultDecimalMark(delimiter) };
  return { headers, sourceHeaders, format, ...(assumed ? { encodingAssumed: true } : {}), rows: { async *[Symbol.asyncIterator]() {
    for await (const { cells, row } of csvCells(source)) {
      if (row <= header!.row) continue;
      if (cells.length !== headersByColumn.length) {
        if (spreadsheet) throw new SpreadsheetParseError({
          code: 'ROW_WIDTH', params: { row, expected: headersByColumn.length, actual: cells.length },
        });
        throw new SpreadsheetReadError(
          'column_count', path,
          `CSV row ${row} has ${cells.length} columns; expected ${headersByColumn.length}. Check for missing or extra delimiters.`,
          { row, found: cells.length, expected: headersByColumn.length },
        );
      }
      yield csvRecord(cells, headersByColumn, row);
    }
  } } };
}

/**
 * The first record with content is the header. A lone cell of other separators above a record of several columns,
 * such as `,,` above a semicolon header, is passed over too.
 */
async function headerRecord(records: Iterable<CsvRecord> | AsyncIterable<CsvRecord>): Promise<CsvRecord | undefined> {
  let first: CsvRecord | undefined;
  for await (const record of records) {
    first ??= record;
    if (record.cells.length === 1 && /^[\s,;|]+$/.test(record.cells[0])) continue;
    return record.cells.length > 1 ? record : first;
  }
  return first;
}

function withoutHeaderBom(headers: string[]): string[] {
  return headers.map((header) => header.replace(/^\uFEFF/, ''));
}

function uniqueHeaders(headerRow: string[]): string[] {
  const seenHeaders = new Set<string>();
  return headerRow.map(normalized => {
    if (!normalized.trim()) return '';
    let header = normalized, suffix = 0;
    while (seenHeaders.has(header)) header = `${normalized}_${++suffix}`;
    seenHeaders.add(header);
    return header;
  });
}

function csvRecord(cells: string[], headers: string[], row: number): Record<string, string> {
  const record: Record<string, string> = Object.create(null);
  headers.forEach((header, column) => { if (header) record[header] = String(cells[column] ?? ''); });
  return withFileRow(record, row);
}

interface CsvSource {
  path: string;
  encoding: CsvEncoding;
  spreadsheet: boolean;
  delimiter: CsvDelimiter;
  newline?: '\n' | '\r' | '\r\n';
}

interface CsvRecord {
  cells: string[];
  /** Position in the file. The header row is 1, and blank rows count. */
  row: number;
}

async function* decodedChunks({ path, encoding }: CsvSource): AsyncGenerator<string> {
  const decoder = new CsvDecoder(encoding);
  let trailingCr = '';
  for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) {
    let text = trailingCr + decoder.decode(chunk as Buffer);
    // Papa guesses the line ending from the first chunk. A split CRLF can
    // look like a lone CR and make subsequent LF bytes part of the cells.
    trailingCr = text.endsWith('\r') ? '\r' : '';
    if (trailingCr) text = text.slice(0, -1);
    if (text) yield text;
  }
  const rest = trailingCr + decoder.decode();
  if (rest) yield rest;
}

/**
 * Consume one 64 KiB chunk at a time. Papa's pause stops its parser, not the
 * underlying stream. Pause both until the consumer has drained the chunk.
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
    delimiter: csv.delimiter,
    newline: csv.newline,
    chunk(result, handle) {
      parser = handle;
      handle.pause();
      source.pause();
      if (result.errors.length) {
        const first = result.errors[0];
        const row = first.row === undefined ? undefined : parsedRows + first.row + 1;
        const location = row === undefined ? '' : ` in row ${row}`;
        failure = csv.spreadsheet
          ? new SpreadsheetParseError({ code: 'MALFORMED_QUOTES', params: { row: row ?? parsedRows + 1 } })
          : new SpreadsheetReadError('unclosed_quote', path, `Invalid CSV quoting${location}.`, { row });
      }
      pending = result.data
        .map((cells, index) => ({ cells, row: parsedRows + index + 1 }))
        .filter(({ cells }) => cells.some((cell) => cell.trim()));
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
        source.resume();
        parser?.resume();
      } else if (done) return;
    }
  } finally { parser?.abort(); source.destroy(); }
}

async function parseCsv(path: string): Promise<ParsedSheet> {
  const { text, encoding, assumed } = await readFile(path).then(decodeSpreadsheetBytes).catch((error: unknown) => {
    throw readError(path, error);
  });
  const delimiter = detectCsvDelimiter(text, DELIMITERS);
  const parsed = Papa.parse<string[]>(text, { delimiter, skipEmptyLines: false });
  const quoteError = parsed.errors.find(({ type }) => type === 'Quotes');
  if (quoteError) throw new SpreadsheetParseError({
    code: 'MALFORMED_QUOTES', params: { row: (quoteError.row ?? 0) + 1 },
  });

  const records = parsed.data
    .map((cells, index) => ({ cells, row: index + 1 }))
    .filter(({ cells }) => cells.some((cell) => cell.trim()));
  const header = await headerRecord(records);
  if (!header) throw new SpreadsheetParseError({ code: 'NO_HEADER', params: {} });

  const sourceHeaders = withoutHeaderBom(header.cells);
  const headersByColumn = uniqueHeaders(sourceHeaders);
  const rows = records.slice(records.indexOf(header) + 1).map(({ cells, row }) => {
    if (cells.length !== headersByColumn.length) throw new SpreadsheetParseError({
      code: 'ROW_WIDTH', params: { row, expected: headersByColumn.length, actual: cells.length },
    });
    return csvRecord(cells, headersByColumn, row);
  });
  if (header.cells.length === 1 && unsupportedSeparator(text)) {
    throw new SpreadsheetParseError({ code: 'UNDETECTABLE_DELIMITER', params: {} });
  }
  return {
    headers: headersByColumn.filter(Boolean),
    sourceHeaders,
    rows,
    encoding,
    encodingAssumed: assumed,
    format: { encoding, delimiter, decimalMark: defaultDecimalMark(delimiter) },
  };
}

type WorkbookHeaderMode = 'independent' | 'last-value';

async function parseXlsx(path: string, headerMode: WorkbookHeaderMode = 'independent'): Promise<ParsedSheet> {
  const workbook = new ExcelJS.Workbook();
  // Keep filesystem failures separate from ExcelJS reporting a broken workbook.
  const bytes = await readFile(path);
  try {
    const { buffer, byteOffset, byteLength } = bytes;
    await workbook.xlsx.load(byteOffset === 0 && buffer.byteLength === byteLength
      ? buffer : buffer.slice(byteOffset, byteOffset + byteLength));
  } catch {
    throw new SpreadsheetParseError({ code: 'UNREADABLE_WORKBOOK', params: {} });
  }
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    // ExcelJS can load a ZIP without xl/workbook.xml. It initializes the
    // calculation properties (even when empty) when it parses that part.
    if (!workbook.calcProperties) throw new SpreadsheetParseError({ code: 'UNREADABLE_WORKBOOK', params: {} });
    throw new SpreadsheetParseError({ code: 'NO_WORKSHEET', params: {} });
  }
  const sheet = worksheetToSheet(worksheet, headerMode);
  if (!sheet) {
    throw new SpreadsheetParseError({ code: 'NO_HEADER', params: {} });
  }
  return sheet;
}

/** A worksheet's name plus its parsed contents. */
export interface ParsedWorksheet extends ParsedSheet {
  name: string;
}

/** Every worksheet with a header row, in workbook order; sheets without one are skipped. */
export async function parseXlsxSheets(
  path: string,
  headerMode: WorkbookHeaderMode = 'independent',
): Promise<ParsedWorksheet[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const sheets: ParsedWorksheet[] = [];
  for (const worksheet of workbook.worksheets) {
    const sheet = worksheetToSheet(worksheet, headerMode);
    if (sheet) sheets.push({ name: worksheet.name, ...sheet });
  }
  return sheets;
}

/** Null when the first row has no headers. */
function worksheetToSheet(worksheet: ExcelJS.Worksheet, headerMode: WorkbookHeaderMode): ParsedSheet | null {
  const headerRow = worksheet.getRow(1);
  const sourceHeaders = Array.from({ length: headerRow.cellCount },
    (_, index) => cellString(headerRow.getCell(index + 1)));
  const labels = sourceHeaders.map((header) => header.trim());
  // Fixed-schema consumers historically read the last cell written under an exact
  // name. Keep that view for them and retain every column for spreadsheet mapping.
  const headersByColumn = headerMode === 'last-value' ? labels : uniqueHeaders(labels);
  const headers = [...new Set(headersByColumn.filter(Boolean))];
  if (headers.length === 0) {
    return null;
  }

  const rows: Array<Record<string, string>> = [];
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) {
      return;
    }
    const record: Record<string, string> = Object.create(null) as Record<string, string>;
    headersByColumn.forEach((header, index) => {
      if (header) record[header] = cellString(row.getCell(index + 1));
    });
    rows.push(withFileRow(record, rowNumber));
  });

  return { headers, sourceHeaders, rows };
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
