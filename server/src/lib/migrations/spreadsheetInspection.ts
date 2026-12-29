import { MIGRATION_SPREADSHEET_ENTITY_TYPES } from './types';

/**
 * The largest spreadsheet whose columns are shown before its import. The request that reads them holds a workbook in
 * memory while the user waits, as the price book preview does. Larger files start without the step.
 */
export const MAX_SPREADSHEET_INSPECT_BYTES = 64 * 1024 * 1024;

/** What the rows of a single spreadsheet can be. */
export type SpreadsheetEntityType = (typeof MIGRATION_SPREADSHEET_ENTITY_TYPES)[number];

export function isSpreadsheetEntityType(value: unknown): value is SpreadsheetEntityType {
  return (MIGRATION_SPREADSHEET_ENTITY_TYPES as readonly unknown[]).includes(value);
}
