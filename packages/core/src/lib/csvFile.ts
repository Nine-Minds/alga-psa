import { splitCsvRecords } from './csvParser';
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
  private marked: CsvEncoding | null = null;
  private validator: TextDecoder | null = null;
  private valid = true;
  private undefinedByte = false;
  private zeroBytes = 0;
  private length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (!this.validator) {
      // The mark can be split over the first pieces, so wait for three bytes.
      const missing = 3 - this.head.length;
      this.head.push(...chunk.subarray(0, missing));
      chunk = chunk.subarray(missing);
      if (this.head.length < 3) return;
      this.start();
    }
    this.check(chunk);
  }

  finish(): CsvEncoding {
    if (!this.validator) this.start();
    if (this.valid) {
      try {
        this.validator!.decode();
      } catch {
        this.valid = false;
      }
    }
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
    const [first, second, third] = this.head;
    if (first === 0xef && second === 0xbb && third === 0xbf) this.marked = 'utf-8';
    else if (first === 0xff && second === 0xfe) this.marked = 'utf-16le';
    else if (first === 0xfe && second === 0xff) this.marked = 'utf-16be';
    this.validator = new TextDecoder(this.marked ?? 'utf-8', { fatal: true });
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
    if (this.marked) return;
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

const SAMPLED_RECORDS = 50;

/**
 * The separator that splits the header row, and splits most of the first rows into as many cells as the header has.
 * Separators inside quotes do not count. A file with one column, or one that leaves the choice open, reads as commas.
 */
export function detectCsvDelimiter(
  text: string,
  candidates: readonly CsvDelimiter[] = CSV_DELIMITERS,
): CsvDelimiter {
  const lineEnd = text.includes('\n') ? '\n' : '\r'; // Excel for Mac can end its rows with a lone carriage return
  const records: number[][] = [];
  let counts = candidates.map(() => 0);
  let hasContent = false;
  let insideQuotes = false;
  let atCellStart = true;
  const finishRecord = () => {
    if (hasContent) records.push(counts);
    counts = candidates.map(() => 0);
    hasContent = false;
    atCellStart = true;
  };
  for (let i = 0; i < text.length && records.length < SAMPLED_RECORDS; i++) {
    const char = text[i];
    if (insideQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') i++;
        else insideQuotes = false;
      }
      continue;
    }
    if (char === lineEnd) {
      finishRecord();
      continue;
    }
    const candidate = candidates.indexOf(char as CsvDelimiter);
    if (candidate >= 0) {
      counts[candidate]++;
      atCellStart = true;
    } else if (char === '"' && atCellStart) {
      insideQuotes = true;
      hasContent = true;
      atCellStart = false;
    } else if (char.trim()) {
      hasContent = true;
      atCellStart = false;
    }
  }
  // The text may stop in the middle of a record, which then says nothing. A header row alone still does.
  if (records.length === 0) finishRecord();

  const [header] = records;
  let best = { delimiter: ',' as CsvDelimiter, share: 0, columns: 0 };
  for (const [index, delimiter] of candidates.entries()) {
    const columns = header?.[index] ?? 0;
    if (columns === 0) continue;
    const share = records.filter((record) => record[index] === columns).length / records.length;
    if (share > best.share || (share === best.share && columns > best.columns)) best = { delimiter, share, columns };
  }
  return best.delimiter;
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
}

/** Reads a whole file. Throws a `CsvReadError` when there is nothing to read rows from. */
export function readCsvFile(source: ArrayBuffer | Uint8Array, options: ReadCsvFileOptions = {}): CsvFileContents {
  const chosen = options.format ?? {};
  const decoded = decodeCsvBytes(source, chosen.encoding);
  const { encoding } = decoded;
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
    detected: { encoding: chosen.encoding ? detectedEncoding(source, encoding) : encoding, delimiter: detectedDelimiter },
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

function detectedEncoding(source: ArrayBuffer | Uint8Array, fallback: CsvEncoding): CsvEncoding {
  try {
    return decodeCsvBytes(source).encoding;
  } catch {
    return fallback;
  }
}
