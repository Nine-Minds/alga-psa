import { NEXT_PROXY_MAX_BODY_BYTES } from '@alga-psa/storage/ingest/bufferedCap';
import { MIGRATION_SPREADSHEET_ENTITY_TYPES } from './types';

export const MAX_SPREADSHEET_MAPPING_HEADER_BYTES = 8 * 1024;

/** Both spreadsheet requests pass through Next's proxy as one body. */
export function spreadsheetUploadLimit(providerLimit: number): number {
  return Math.min(providerLimit, NEXT_PROXY_MAX_BODY_BYTES);
}

/** What the rows of a single spreadsheet can be. */
export type SpreadsheetEntityType = (typeof MIGRATION_SPREADSHEET_ENTITY_TYPES)[number];

export function isSpreadsheetEntityType(value: unknown): value is SpreadsheetEntityType {
  return (MIGRATION_SPREADSHEET_ENTITY_TYPES as readonly unknown[]).includes(value);
}
