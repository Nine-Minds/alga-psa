import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSpreadsheet, type ParsedSheet } from '../csv/index';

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

export interface FeedFile extends ParsedSheet {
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
      return { label: candidate, ...parseODataJson(await readFile(path, 'utf8'), path, expectedColumns) };
    }
    const sheet = await parseSpreadsheet(path);
    return { label: candidate, ...canonicalizeSheet(sheet, expectedColumns) };
  }
  return null;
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
): ParsedSheet {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`MSP Manager feed ${path} is not valid JSON: ${(error as Error).message}`);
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
function canonicalizeSheet(sheet: ParsedSheet, expectedColumns: readonly string[]): ParsedSheet {
  const canonical = canonicalColumnLookup(expectedColumns);
  const renamed = new Map<string, string>();
  for (const header of sheet.headers) {
    renamed.set(header, canonical.get(normalizeKey(header)) ?? header);
  }
  return {
    headers: sheet.headers.map((header) => renamed.get(header) as string),
    rows: sheet.rows.map((row) => {
      const copy: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [header, value] of Object.entries(row)) {
        copy[renamed.get(header) ?? header] = value;
      }
      return copy;
    }),
  };
}

function canonicalColumnLookup(expectedColumns: readonly string[]): Map<string, string> {
  return new Map(expectedColumns.map((column) => [normalizeKey(column), column]));
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return JSON.stringify(value);
}
