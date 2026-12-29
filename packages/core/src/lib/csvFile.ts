import { detectDelimitedColumns, splitCsvRecords } from './csvParser';
import type { CsvDecimalMark } from './csvValues';

/**
 * Reads a CSV file a user uploaded: finds out how its text is encoded and which character separates its columns, and
 * says exactly what is wrong when it cannot be read. Excel in much of Europe saves semicolons and Windows-1252.
 *
 * Runs in the browser and in Node. The streaming spreadsheet import uses the parts, `readCsvFile` does it all.
 */

export const CSV_ENCODINGS = ['utf-8', 'windows-1252', 'utf-16le', 'utf-16be'] as const;
export type CsvEncoding = (typeof CSV_ENCODINGS)[number];

/** The separators a user can choose. A pipe is only recognized where the import always accepted one. */
export const CSV_DELIMITERS = [',', ';', '\t'] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number] | '|';

export interface CsvFormat {
  encoding: CsvEncoding;
  delimiter: CsvDelimiter;
  decimalMark: CsvDecimalMark;
}

export type CsvReadErrorCode = 'empty' | 'no_header' | 'column_count' | 'unclosed_quote' | 'encoding';

export interface CsvReadErrorDetail {
  /** Position in the file as a spreadsheet counts it: the header row is usually 1. */
  row?: number;
  found?: number;
  expected?: number;
}

const COPY: Record<CsvReadErrorCode, { key: string; defaultValue: string }> = {
  empty: { key: 'csvFile.errors.empty', defaultValue: 'This file is empty or has no rows below its header row.' },
  no_header: { key: 'csvFile.errors.noHeader', defaultValue: 'This file has no header row. The first row must hold the column names.' },
  column_count: { key: 'csvFile.errors.columnCount', defaultValue: 'Row {{row}} has the wrong number of columns: {{found}} instead of {{expected}}.' },
  unclosed_quote: { key: 'csvFile.errors.unclosedQuote', defaultValue: 'A quotation mark in row {{row}} is not closed correctly.' },
  encoding: { key: 'csvFile.errors.encoding', defaultValue: 'The text encoding of this file could not be read. Save it as "CSV UTF-8" and try again.' },
};

export class CsvReadError extends Error {
  readonly code: CsvReadErrorCode;
  readonly detail: CsvReadErrorDetail;

  constructor(code: CsvReadErrorCode, detail: CsvReadErrorDetail = {}) {
    super(COPY[code].defaultValue.replace(/{{(\w+)}}/g, (_match, name) => String(detail[name as keyof CsvReadErrorDetail] ?? '')));
    this.name = 'CsvReadError';
    this.code = code;
    this.detail = detail;
  }
}

/** The translated message for an error, in the `common` namespace. */
export function csvReadErrorCopy(code: CsvReadErrorCode, detail: CsvReadErrorDetail = {}): { key: string; defaultValue: string; params: CsvReadErrorDetail } {
  return { ...COPY[code], params: detail };
}

function byteOrderMark([first, second, third]: ArrayLike<number> & Iterable<number>): CsvEncoding | undefined {
  if (first === 0xef && second === 0xbb && third === 0xbf) return 'utf-8';
  if (first === 0xff && second === 0xfe) return 'utf-16le';
  if (first === 0xfe && second === 0xff) return 'utf-16be';
}

const ENCODING_SAMPLE_BYTES = 4096;

function alternatingNullEncoding(bytes: ArrayLike<number>): CsvEncoding | undefined {
  const pairs = Math.floor(Math.min(bytes.length, ENCODING_SAMPLE_BYTES) / 2);
  if (pairs < 2) return;
  let even = 0;
  let odd = 0;
  for (let index = 0; index < pairs * 2; index += 2) {
    if (bytes[index] === 0) even++;
    if (bytes[index + 1] === 0) odd++;
  }
  if (odd >= pairs * 0.6 && even <= pairs * 0.1) return 'utf-16le';
  if (even >= pairs * 0.6 && odd <= pairs * 0.1) return 'utf-16be';
}

/** Decode a spreadsheet upload and report whether its encoding was inferred. */
export function decodeSpreadsheetBytes(bytes: Uint8Array): { text: string; encoding: CsvEncoding; assumed: boolean } {
  const marked = byteOrderMark(bytes);
  const guessed = marked ? undefined : alternatingNullEncoding(bytes);
  const encoding = marked ?? guessed;
  if (encoding) return { ...decodeCsvBytes(bytes, encoding), assumed: !marked };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8', assumed: false };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'windows-1252', assumed: true };
  }
}

/** Bytes that stand for nothing in Windows-1252. `TextDecoder` turns them into invisible control characters. */
const UNDEFINED_IN_WINDOWS_1252 = [0x81, 0x8d, 0x8f, 0x90, 0x9d];
/** UTF-16 text without a byte order mark is about half zero bytes; a stray one in UTF-8 is harmless. */
const MAX_ZERO_BYTE_SHARE = 0.1;

/**
 * Decides the encoding from every byte of the file, taken in pieces of any size: the first umlaut can be far down.
 * A byte order mark decides; otherwise the text is UTF-8 if it is valid as such, and Windows-1252 if not.
 */
export class CsvEncodingSniffer {
  private head: number[] = [];
  private marked?: CsvEncoding;
  private guessed?: CsvEncoding;
  private validator: TextDecoder | null = null;
  private valid = true;
  private undefinedByte = false;
  private zeroBytes = 0;
  private length = 0;

  constructor(private readonly spreadsheet = false) {}

  get hasLeadingSample(): boolean {
    return this.validator !== null;
  }

  get identifiedUnicodeEncoding(): CsvEncoding | undefined {
    return this.marked ?? this.guessed;
  }

  get assumed(): boolean {
    return this.spreadsheet && !this.marked && (this.guessed !== undefined || !this.valid);
  }

  /** Once known, later bytes cannot change the spreadsheet encoding. */
  get settledSpreadsheetEncoding(): CsvEncoding | undefined {
    if (this.spreadsheet) return this.identifiedUnicodeEncoding ?? (this.valid ? undefined : 'windows-1252');
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (!this.validator) {
      // Collect enough bytes for a split BOM or the spreadsheet encoding sample.
      const sampleSize = this.spreadsheet ? ENCODING_SAMPLE_BYTES : 3;
      const missing = sampleSize - this.head.length;
      this.head.push(...chunk.subarray(0, missing));
      chunk = chunk.subarray(missing);
      if (this.head.length < sampleSize) return;
      this.start();
    }
    this.check(chunk);
  }

  finish(): CsvEncoding {
    if (!this.validator) this.start();
    const settled = this.settledSpreadsheetEncoding;
    if (settled) return settled;
    if (this.valid) {
      try {
        this.validator!.decode();
      } catch {
        this.valid = false;
      }
    }
    if (this.spreadsheet) return this.settledSpreadsheetEncoding ?? 'utf-8';
    if (this.marked) {
      if (!this.valid) throw new CsvReadError('encoding');
      return this.marked;
    }
    if (this.valid) {
      if (this.zeroBytes > this.length * MAX_ZERO_BYTE_SHARE) throw new CsvReadError('encoding');
      return 'utf-8';
    }
    if (this.undefinedByte || this.zeroBytes > 0) throw new CsvReadError('encoding');
    return 'windows-1252';
  }

  private start(): void {
    this.marked = byteOrderMark(this.head);
    if (this.spreadsheet && !this.marked) this.guessed = alternatingNullEncoding(this.head);
    this.validator = new TextDecoder(this.marked ?? this.guessed ?? 'utf-8', { fatal: true });
    this.check(Uint8Array.from(this.head));
  }

  private check(chunk: Uint8Array): void {
    if (this.valid) {
      try {
        this.validator!.decode(chunk, { stream: true });
      } catch {
        this.valid = false;
      }
    }
    if (this.marked || this.spreadsheet) return;
    this.length += chunk.length;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (byte === 0) this.zeroBytes++;
      else if (byte >= 0x81 && UNDEFINED_IN_WINDOWS_1252.includes(byte)) this.undefinedByte = true;
    }
  }
}

/** Decodes a file in pieces and drops its byte order mark. A byte the encoding does not allow throws. */
export class CsvDecoder {
  private readonly decoder: TextDecoder;

  constructor(encoding: CsvEncoding) {
    this.decoder = new TextDecoder(encoding, { fatal: true });
  }

  /** Without a chunk: the end of the file. */
  decode(chunk?: Uint8Array): string {
    try {
      return chunk ? this.decoder.decode(chunk, { stream: true }) : this.decoder.decode();
    } catch {
      throw new CsvReadError('encoding');
    }
  }
}

export function decodeCsvBytes(source: ArrayBuffer | Uint8Array, encoding?: CsvEncoding): { text: string; encoding: CsvEncoding } {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  let used = encoding;
  if (!used) {
    const sniffer = new CsvEncodingSniffer();
    sniffer.push(bytes);
    used = sniffer.finish();
  }
  const decoder = new CsvDecoder(used);
  return { text: decoder.decode(bytes) + decoder.decode(), encoding: used };
}

export function detectCsvDelimiter(text: string, candidates: readonly CsvDelimiter[] = CSV_DELIMITERS): CsvDelimiter {
  return detectDelimitedColumns(text, candidates, true);
}

/** Excel saves semicolons where the comma is the decimal mark. */
export const defaultDecimalMark = (delimiter: CsvDelimiter): CsvDecimalMark => (delimiter === ';' ? 'comma' : 'point');

export interface CsvUnevenRow {
  row: number;
  found: number;
  expected: number;
}

export interface CsvFileContents {
  headers: string[];
  /** The rows with as many cells as the header row. */
  rows: string[][];
  /** Position of each of `rows` in the file, as a spreadsheet counts it. */
  rowNumbers: number[];
  /** Rows with more or fewer cells than the header row. Their cells cannot be assigned to columns. */
  unevenRows: CsvUnevenRow[];
  format: CsvFormat;
  /** What the file itself says, whatever the user chose. */
  detected: Pick<CsvFormat, 'encoding' | 'delimiter'>;
}

export interface ReadCsvFileOptions {
  /** What the user chose instead of the detected format. */
  format?: Partial<CsvFormat>;
  literalInnerQuotes?: boolean;
  decode?: typeof decodeSpreadsheetBytes;
}

/** Reads a whole file. Throws a `CsvReadError` when there is nothing to read rows from. */
export function readCsvFile(source: ArrayBuffer | Uint8Array, options: ReadCsvFileOptions = {}): CsvFileContents {
  const chosen = options.format ?? {};
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  const decoded = options.decode && !chosen.encoding ? options.decode(bytes) : decodeCsvBytes(bytes, chosen.encoding);
  const { encoding } = decoded;
  // These bytes have no printable Windows-1252 character. Keep the list
  // importer's existing error for malformed input even with the new decoder.
  if (options.decode && encoding === 'windows-1252' && /[\u0081\u008D\u008F\u0090\u009D]/.test(decoded.text)) {
    throw new CsvReadError('encoding');
  }
  // Excel for Mac can end its rows with a lone carriage return.
  const text = decoded.text.includes('\n') ? decoded.text : decoded.text.replaceAll('\r', '\n');
  if (!text.trim()) throw new CsvReadError('empty');
  if (!/[^\s,;|"]/.test(text)) throw new CsvReadError('no_header'); // blank cells only

  const detectedDelimiter = detectCsvDelimiter(text);
  const delimiter = chosen.delimiter ?? detectedDelimiter;
  const { rows: records, rowNumbers, openQuoteRow } = splitCsvRecords(text, { delimiter, literalInnerQuotes: options.literalInnerQuotes });
  if (openQuoteRow !== undefined) throw new CsvReadError('unclosed_quote', { row: openQuoteRow });
  const [headers] = records;
  if (records.length < 2) throw new CsvReadError('empty');

  const contents: CsvFileContents = {
    headers,
    rows: [],
    rowNumbers: [],
    unevenRows: [],
    format: { encoding, delimiter, decimalMark: chosen.decimalMark ?? defaultDecimalMark(delimiter) },
    detected: { encoding: chosen.encoding ? detectedEncoding(bytes, encoding, options.decode) : encoding, delimiter: detectedDelimiter },
  };
  for (let index = 1; index < records.length; index++) {
    const cells = records[index];
    if (cells.length === headers.length) {
      contents.rows.push(cells);
      contents.rowNumbers.push(rowNumbers[index]);
    } else {
      contents.unevenRows.push({ row: rowNumbers[index], found: cells.length, expected: headers.length });
    }
  }
  return contents;
}

function detectedEncoding(
  source: Uint8Array,
  fallback: CsvEncoding,
  decode: (bytes: Uint8Array) => { encoding: CsvEncoding } = decodeCsvBytes,
): CsvEncoding {
  try {
    return decode(source).encoding;
  } catch {
    return fallback;
  }
}
