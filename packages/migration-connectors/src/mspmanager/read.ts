import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { spreadsheetKey as normalizeKey } from '../csv/values';
import { fileRowOf, withFileRow, streamSpreadsheet, parseXlsxSheets, type ParsedSheet, type StreamingSheet, type ParsedWorksheet } from '../csv/index';

/**
 * Reading one saved MSP Manager feed from a dump directory.
 *
 * Two routes land here, because N-able documents both: the OData JSON the API
 * returns (what the CLI's pull step writes) and the same feed saved from Excel
 * or Power BI as CSV/XLSX. Either way the result is headers plus string rows,
 * which is what the conversion engine consumes.
 */

/** Extensions tried per feed, in order. */
const FEED_EXTENSIONS = ['.json', '.csv', '.xlsx'] as const;

export interface FeedFile extends Pick<StreamingSheet, 'headers' | 'rows' | 'format'> {
  /** File name the rows came from, for diagnostics. */
  label: string;
}

/**
 * Locate and parse one feed. Returns null when the directory has no file for
 * it, so the caller can decide whether that feed is required.
 *
 * File names are matched case-insensitively against the feed name
 * (`TicketsView.json`, `ticketsview.json`, `TICKETSVIEW.CSV`), because a
 * hand-saved Excel export rarely matches the OData casing.
 */
export async function readFeedFile(
  inputDir: string,
  feed: string,
  expectedColumns: readonly string[],
): Promise<FeedFile | null> {
  const entries = await readdir(inputDir, { withFileTypes: true });
  const candidates = entries.filter((entry) => entry.isFile() && FEED_EXTENSIONS.some(
    (extension) => entry.name.toLowerCase() === `${feed.toLowerCase()}${extension}`,
  )).map((entry) => entry.name).sort();
  if (candidates.length > 1) {
    throw new Error(`MSP Manager feed ${feed} has duplicate files: ${candidates.join(', ')}. Keep one export per feed.`);
  }
  for (const candidate of candidates) {
    const path = join(inputDir, candidate);
    if (candidate.toLowerCase().endsWith('.json')) {
      const sheet = parseODataJson(await readFile(path, 'utf8'), path, expectedColumns);
      return { label: candidate, headers: sheet.headers, rows: { async *[Symbol.asyncIterator]() { yield* sheet.rows; } } };
    }
    const sheet = await streamSpreadsheet(path, {}, 'named-feed');
    return { label: candidate, format: sheet.format, ...canonicalizeSheet(sheet, expectedColumns) };
  }
  return null;
}

/**
 * Thrown when required feeds are absent; `feeds` names them for the caller's own message.
 *
 * The field is declared and assigned rather than written as a constructor
 * parameter property, because this package is loaded from source by the
 * conversion worker thread, where Node strips types rather than compiling them:
 * a parameter property raises `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` and takes the
 * whole connector graph with it. Same rule for enums and namespaces anywhere
 * under `src/`.
 */
export class MspManagerMissingFeedsError extends Error {
  readonly feeds: string[];

  constructor(message: string, feeds: string[]) {
    super(message);
    this.feeds = feeds;
    this.name = 'MspManagerMissingFeedsError';
  }
}

/** What identifies a feed's worksheet when the sheet is not named after it. */
export interface WorkbookFeedSpec {
  feed: string;
  /** The feed's own id column; a sheet without it is never that feed. */
  keyColumn: string;
  /** Columns the feed is expected to carry, used to rule out unrelated sheets. */
  columns: readonly string[];
}

/**
 * Share of a feed's columns a sheet must carry before its headers can identify
 * it. High on purpose: a plain entity table shares most columns with its view
 * (`Tickets` and `TicketsView`) without being a usable substitute.
 */
const WORKBOOK_HEADER_MATCH = 0.75;

/** The feeds found in a workbook, and the worksheets that matched none. */
export interface WorkbookFeeds {
  /** The workbook's file name; null when the directory holds none. */
  workbook: string | null;
  feeds: Map<string, FeedFile>;
  unmatchedSheets: string[];
}

/**
 * Read the feeds saved together as one Excel workbook, one worksheet per feed.
 *
 * The workbook is the single `.xlsx` in the directory not named after a feed.
 * A sheet named after a feed is that feed; Excel's ` (2)` suffix on a repeated
 * query name is ignored. The rest are identified by headers: the feed's own id
 * must be the first column, since the same id also appears further along in
 * every sheet that references the feed.
 */
export async function readWorkbookFeeds(
  inputDir: string,
  specs: readonly WorkbookFeedSpec[],
  ignored: readonly string[] = [],
): Promise<WorkbookFeeds> {
  const feedNames = new Set(specs.map((spec) => spec.feed.toLowerCase()));
  const entries = await readdir(inputDir, { withFileTypes: true });
  const workbooks = entries.filter((entry) => entry.isFile()
    && entry.name.toLowerCase().endsWith('.xlsx')
    && !feedNames.has(entry.name.slice(0, -'.xlsx'.length).toLowerCase())).map((entry) => entry.name).sort();
  const found = new Map<string, FeedFile>();
  if (workbooks.length === 0) return { workbook: null, feeds: found, unmatchedSheets: [] };
  if (workbooks.length > 1) {
    throw new Error(`MSP Manager dump directory ${inputDir} has more than one workbook: ${workbooks.join(', ')}. Keep one.`);
  }
  const workbook = workbooks[0];
  let unclaimed = await parseXlsxSheets(join(inputDir, workbook), 'last-value');
  specs = specs.filter(spec => !ignored.includes(spec.feed));
  unclaimed = unclaimed.filter(sheet => !ignored.some(feed => sheetFeedKey(sheet.name) === normalizeKey(feed)));
  const claim = (spec: WorkbookFeedSpec, sheet: ParsedWorksheet) => {
    found.set(spec.feed, { label: `${workbook} [${sheet.name}]`, ...canonicalizeSheet(sheet, spec.columns) });
    unclaimed = unclaimed.filter((candidate) => candidate !== sheet);
  };

  for (const spec of specs) {
    const named = unclaimed.filter((sheet) => sheetFeedKey(sheet.name) === normalizeKey(spec.feed));
    if (named.length > 1) {
      throw new Error(`MSP Manager workbook ${workbook} has more than one worksheet named ${spec.feed}.`);
    }
    if (named.length === 1) claim(spec, named[0]);
  }

  let pending = specs.filter((spec) => !found.has(spec.feed));
  while (pending.length > 0) {
    const options = pending.map((spec) => ({ spec, sheets: unclaimed.filter((sheet) => couldBeFeed(sheet, spec)) }));
    const settled = options.find((option) => option.sheets.length === 1);
    if (!settled) {
      const ambiguous = options.find((option) => option.sheets.length > 1);
      if (ambiguous) {
        throw new Error(
          `MSP Manager workbook ${workbook}: worksheets ${ambiguous.sheets.map((sheet) => `"${sheet.name}"`).join(', ')} ` +
            `could each be the ${ambiguous.spec.feed} feed. Name the worksheets after their feeds.`
        );
      }
      break;
    }
    claim(settled.spec, settled.sheets[0]);
    pending = pending.filter((spec) => spec !== settled.spec);
  }
  return { workbook, feeds: found, unmatchedSheets: unclaimed.map((sheet) => sheet.name) };
}

/** A worksheet name as a feed key: `Contacts (2)` and `contacts_2` aside, just `contacts`. */
function sheetFeedKey(name: string): string {
  return normalizeKey(name.replace(/\s*\(\d+\)\s*$/, ''));
}

/**
 * Explain a workbook's missing feeds in terms of what it does contain. A plain
 * entity table supplied in place of its view is called out by name.
 */
export function describeWorkbookGaps(workbook: WorkbookFeeds, missing: readonly string[]): string {
  const parts = [`MSP Manager workbook ${workbook.workbook} is missing feed(s): ${missing.join(', ')}.`];
  for (const feed of missing) {
    if (!/view$/i.test(feed)) continue;
    const plain = workbook.unmatchedSheets.find((sheet) => sheetFeedKey(sheet) === normalizeKey(feed.replace(/view$/i, '')));
    if (plain) {
      parts.push(`Worksheet "${plain}" is the plain ${feed.replace(/view$/i, '')} table, which lacks the customer and name columns; export ${feed} instead.`);
    }
  }
  if (workbook.unmatchedSheets.length > 0) {
    parts.push(`Worksheets not used: ${workbook.unmatchedSheets.map((sheet) => `"${sheet}"`).join(', ')}.`);
  }
  parts.push('Add one worksheet per missing feed, named after the feed.');
  return parts.join(' ');
}

function couldBeFeed(sheet: ParsedSheet, spec: WorkbookFeedSpec): boolean {
  if (normalizeKey(sheet.headers[0] ?? '') !== normalizeKey(spec.keyColumn)) return false;
  const headers = new Set(sheet.headers.map(normalizeKey));
  const present = spec.columns.filter((column) => headers.has(normalizeKey(column))).length;
  return present / spec.columns.length >= WORKBOOK_HEADER_MATCH;
}

/**
 * Parse an OData JSON payload: `{ "value": [ ... ] }` as the service returns
 * it, or a bare array for a hand-concatenated dump. Each row becomes string
 * cells; a nested object or array is serialized so it survives as a custom
 * field value instead of vanishing.
 */
export function parseODataJson(
  text: string,
  path: string,
  expectedColumns: readonly string[],
): Pick<ParsedSheet, 'headers' | 'rows'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // SyntaxError can quote the input, including confidential rates.
    throw new Error(`MSP Manager feed ${basename(path)} is not valid JSON.`);
  }
  const value = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { value?: unknown }).value)
      ? ((parsed as { value: unknown[] }).value)
      : null;
  if (!value) {
    throw new Error(
      `MSP Manager feed ${path} must be an OData payload ({ "value": [...] }) or a JSON array of records.`
    );
  }

  const canonical = canonicalColumnLookup(expectedColumns);
  const headers: string[] = [];
  const seen = new Set<string>();
  const rows = value.map((record, index) => {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error(`MSP Manager feed ${path}: record ${index + 1} is not a JSON object.`);
    }
    const row: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [rawKey, rawValue] of Object.entries(record as Record<string, unknown>)) {
      // OData control properties (@odata.etag, @odata.id) describe the
      // transport, not the business record.
      if (rawKey.startsWith('@')) continue;
      const header = canonical.get(normalizeKey(rawKey)) ?? rawKey;
      if (!seen.has(header)) {
        seen.add(header);
        headers.push(header);
      }
      row[header] = cellText(rawValue);
    }
    return row;
  });

  return { headers, rows };
}

/**
 * Re-spell a spreadsheet's headers to the OData casing this connector maps
 * from, so `customer id`, `CustomerId` and `CUSTOMERID` all resolve. Unknown
 * headers keep their own spelling and become custom field values.
 */
function canonicalizeSheet(sheet: { headers: string[]; rows: Iterable<Record<string, string>> | AsyncIterable<Record<string, string>> }, expectedColumns: readonly string[]): Pick<StreamingSheet, 'headers' | 'rows'> {
  const canonical = canonicalColumnLookup(expectedColumns);
  const renamed = new Map<string, string>();
  for (const header of sheet.headers) {
    renamed.set(header, canonical.get(normalizeKey(header)) ?? header);
  }
  return {
    headers: sheet.headers.map((header) => renamed.get(header) as string),
    rows: { async *[Symbol.asyncIterator]() { for await (const row of sheet.rows) {
      const copy: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [header, value] of Object.entries(row)) {
        copy[renamed.get(header) ?? header] = value;
      }
      yield withFileRow(copy, fileRowOf(row));
    } } },
  };
}

function canonicalColumnLookup(expectedColumns: readonly string[]): Map<string, string> {
  return new Map(expectedColumns.map((column) => [normalizeKey(column), column]));
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return JSON.stringify(value);
}
