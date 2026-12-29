import { createHash } from 'node:crypto';

export function normalizeSpreadsheetHeader(header: string): string {
  return header.trim().toLowerCase();
}

/** Hash the ordered header array so delimiters inside names cannot cause collisions. */
export function spreadsheetSourceSignature(headers: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(headers.map(normalizeSpreadsheetHeader))).digest('hex');
}
