import type { AmpDiagnostic } from '@alga-psa/migration-sdk';
import type { ConversionNote } from './conversionWorker';

/**
 * Closed set of error codes the migration upload path may return — the
 * job-creation endpoint, and the chunked upload session the dialog drives
 * before it. The dialog maps each to localized copy. Keeping the set in one
 * module stops a raw storage or engine string from leaking into the browser.
 */
export const MIGRATION_UPLOAD_ERROR_CODES = [
  'IMPORT_EXPORT_PERMISSION_DENIED',
  /** The tenant is held for a full import; no other import can run beside it. */
  'TENANT_IMPORT_ACTIVE',
  'AMP_SPREADSHEET_INVALID',
  /** A column goes to a field this record type does not have, or a required field has no column. */
  'AMP_SPREADSHEET_MAPPING_INVALID',
  'PRICE_BOOK_INVALID',
  'PRICE_BOOK_PERMISSION_DENIED',
  'AMP_MSP_FILES_INVALID',
  'AMP_CW_FILES_INVALID',
  'AMP_CW_FEED_MISSING',
  'AMP_CW_FEED_DUPLICATE',
  'AMP_CW_FEED_UNKNOWN',
  'AMP_HALO_FILES_INVALID',
  'AMP_HALO_FEED_MISSING',
  'AMP_HALO_FEED_DUPLICATE',
  'AMP_HALO_FEED_UNKNOWN',
  'AMP_MSP_ACCOUNT_INVALID',
  'AMP_MSP_FEED_MISSING',
  'AMP_MSP_FEED_DUPLICATE',
  'AMP_MSP_FEED_UNKNOWN',
  'AMP_SNIPEIT_FILES_INVALID',
  'AMP_SNIPEIT_FEED_MISSING',
  'AMP_SNIPEIT_FEED_DUPLICATE',
  'AMP_SNIPEIT_FEED_UNKNOWN',
  'AMP_SNIPEIT_URL_INVALID',
  'AMP_SNIPEIT_URL_UNSAFE',
  'AMP_SNIPEIT_TOKEN_MISSING',
  'AMP_SNIPEIT_AUTH_FAILED',
  'AMP_SNIPEIT_RATE_LIMITED',
  'AMP_SNIPEIT_PULL_FAILED',
  'AMP_SOURCE_FILES_UNKNOWN',
  'AMP_NOT_SQLITE',
  'AMP_UNSUPPORTED_FORMAT',
  'AMP_LIMIT_EXCEEDED',
  'AMP_UPLOAD_SIZE_MISMATCH',
  'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS',
  'AMP_SPREADSHEET_ROW_WIDTH',
  'AMP_SPREADSHEET_MALFORMED_QUOTES',
  'AMP_SPREADSHEET_NO_HEADER',
  'AMP_SPREADSHEET_UNDETECTABLE_DELIMITER',
  'AMP_SPREADSHEET_UNREADABLE_WORKBOOK',
  'AMP_SPREADSHEET_NO_WORKSHEET',
  // What is wrong with a CSV file; the same five are failure codes of a job.
  'AMP_CSV_EMPTY',
  'AMP_CSV_NO_HEADER',
  'AMP_CSV_COLUMN_COUNT',
  'AMP_CSV_UNCLOSED_QUOTE',
  'AMP_CSV_ENCODING',
  'AMP_PACKAGE_NO_IMPORTABLE_RECORDS',
  'AMP_PACKAGE_REJECTED',
  'AMP_STORAGE_REJECTED',
  'AMP_SPREADSHEET_FAILED',
  'AMP_UPLOAD_FAILED',

  // Chunked upload-session outcomes the dialog has to explain.
  'AMP_SOURCE_TYPE_NOT_ALLOWED',
  'AMP_UPLOAD_INTERRUPTED',

  // Starting a job from a saved connection instead of files.
  /** The chosen source has no puller, so there is nothing to connect with. */
  'AMP_PULL_SOURCE_UNSUPPORTED',
  /** A field is missing, the wrong type, or not one the source declares. */
  'AMP_PULL_CONNECTION_INVALID',
  /** Files and a connection in one request; a job starts from one or the other. */
  'AMP_PULL_CONNECTION_WITH_FILES',
  /** The named connection is not this tenant's. */
  'AMP_PULL_CONNECTION_UNKNOWN',
  /** A job is connecting, reviewing or pulling with it, so it cannot be removed. */
  'AMP_PULL_CONNECTION_IN_USE',
  /** This tenant already keeps as many saved connections as it may. */
  'AMP_PULL_CONNECTION_LIMIT',
  /** A since date or an excluded board the source cannot apply. */
  'AMP_PULL_OPTION_UNSUPPORTED',
  'AMP_PULL_RECORD_TYPE_INVALID',
  'AMP_PULL_RECORD_TYPE_REQUIRED',
  /** The job is not in a state this pull action applies to. */
  'AMP_PULL_STATE_INVALID',
  /** The selection is larger than conversion can currently take (FR26). */
  'AMP_PULL_OVER_LIMIT',
  /** This tenant is already pulling; one pull at a time (NFR5). */
  'AMP_PULL_ALREADY_RUNNING',
] as const;

export type MigrationUploadErrorCode = (typeof MIGRATION_UPLOAD_ERROR_CODES)[number];

const MIGRATION_UPLOAD_ERROR_CODE_SET: ReadonlySet<string> = new Set(MIGRATION_UPLOAD_ERROR_CODES);

/** True when a thrown error's message is one of the route-thrown codes. */
export function isMigrationUploadErrorCode(value: string): value is MigrationUploadErrorCode {
  return MIGRATION_UPLOAD_ERROR_CODE_SET.has(value);
}

/**
 * Storage-layer rejections get their own code so a genuinely misconfigured
 * deployment is diagnosable from the response without reading pod logs. The
 * message text is the storage layer's own wording; it never reaches the client.
 */
export function isStorageRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes('File type not allowed') || message.includes('File size exceeds limit of ');
}

/**
 * Map a thrown error to a code from the closed set. A route-thrown code passes
 * through, a storage rejection becomes `AMP_STORAGE_REJECTED`, and anything
 * else becomes the route's generic code.
 */
export function migrationUploadErrorCode(
  error: unknown,
  genericCode: Extract<MigrationUploadErrorCode, 'AMP_SPREADSHEET_FAILED' | 'AMP_UPLOAD_FAILED'>
): MigrationUploadErrorCode {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (isMigrationUploadErrorCode(message)) {
    return message;
  }
  if (isStorageRejection(error)) {
    return 'AMP_STORAGE_REJECTED';
  }
  return genericCode;
}

/** The code, and the place in the file, for a CSV file that could not be read. Null for any other error. */
export function csvReadFailure(
  error: unknown,
): { error: MigrationUploadErrorCode; row?: number; found?: number; expected?: number } | null {
  const { code, detail } = (error ?? {}) as { code?: unknown; detail?: { row?: number; found?: number; expected?: number } };
  const uploadCode = typeof code === 'string' && code.startsWith('csv_') ? `AMP_${code.toUpperCase()}` : '';
  return isMigrationUploadErrorCode(uploadCode) ? { error: uploadCode, ...detail } : null;
}

const SPREADSHEET_PARSE_PARAMS = {
  ROW_WIDTH: ['row', 'expected', 'actual'],
  MALFORMED_QUOTES: ['row'],
  NO_HEADER: [],
  UNDETECTABLE_DELIMITER: [],
  UNREADABLE_WORKBOOK: [],
  NO_WORKSHEET: [],
} as const;

/** Accept only the integer fields that belong to the inspection error code. */
export function spreadsheetParseFailure(failure: { code: string; params?: unknown }) {
  if (!Object.hasOwn(SPREADSHEET_PARSE_PARAMS, failure.code)) return null;
  const code = failure.code as keyof typeof SPREADSHEET_PARSE_PARAMS;
  const fields = failure.params as Record<string, unknown> | undefined;
  const params: Record<string, number> = {};
  for (const field of SPREADSHEET_PARSE_PARAMS[code]) {
    const value = fields?.[field];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) params[field] = value;
  }
  return { error: `AMP_SPREADSHEET_${code}` as const, params };
}

/** The only preparation finding currently interpolated into the spreadsheet failure message. */
export function spreadsheetFailureFindings(code: unknown, diagnostics: readonly AmpDiagnostic[]): AmpDiagnostic[] {
  if (code !== 'csv_column_count' && code !== 'csv_unclosed_quote') return [];
  const finding = diagnostics.find((item: { code?: unknown }) => item?.code === code);
  if (!finding) return [];

  const { row, found, expected } = finding as AmpDiagnostic & { row?: number; found?: number; expected?: number };
  return [{
    code: finding.code,
    message: '',
    ...(typeof row === 'number' && Number.isSafeInteger(row) && row > 0 ? { row } : {}),
    ...(code === 'csv_column_count' && typeof found === 'number' && Number.isSafeInteger(found) && found >= 0 ? { found } : {}),
    ...(code === 'csv_column_count' && typeof expected === 'number' && Number.isSafeInteger(expected) && expected > 0 ? { expected } : {}),
  }];
}

/** Keep one example of each skip reason, even when it occurred on many rows. */
export function spreadsheetSkipReasons(notes: readonly ConversionNote[]): ConversionNote[] {
  const seen = new Set<string>();
  const reasons: ConversionNote[] = [];
  for (const note of notes) {
    if (note.severity !== 'warning') continue;
    const message = note.sourceRow === undefined ? note.message
      : note.message.replace(new RegExp(`^.*? row ${note.sourceRow}: `), '');
    const key = JSON.stringify([note.code, message]);
    if (seen.has(key)) continue;
    seen.add(key);
    const { feed: _feed, ...params } = note.params ?? {};
    reasons.push({ code: note.code, severity: 'warning', message, params });
    if (reasons.length === 5) break;
  }
  return reasons;
}

/** Log an unrecognized (or storage-layer) throw with tenant and route context. */
export function logMigrationUploadFailure(route: string, tenant: string | undefined, error: unknown): void {
  console.error(`[migrations] ${route} failed for tenant ${tenant ?? 'unknown'}`, error);
}
