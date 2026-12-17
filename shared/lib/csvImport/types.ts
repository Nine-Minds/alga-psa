/**
 * Background CSV imports: the vocabulary shared by the screens, the server actions and the worker.
 * Free of server imports, so a browser bundle can use it.
 */

/** Job name in both editions (Temporal and pg-boss). */
export const CSV_IMPORT_JOB = 'csv-import';

/** Each importer adds its own name here and registers a row importer with the job handler. */
export type CsvImportEntityType = 'clients' | 'contacts';

export type CsvImportState = 'uploading' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type CsvImportRowOutcome = 'created' | 'updated' | 'skipped' | 'failed';

export const CSV_IMPORT_MAX_ROWS = 100_000;
export const CSV_IMPORT_MAX_ROW_BYTES = 64 * 1024;
/** One upload request: at most this many lines and, well under the 26 MB action limit, this many bytes. */
export const CSV_IMPORT_UPLOAD_CHUNK_ROWS = 500;
export const CSV_IMPORT_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
export const CSV_IMPORT_MAX_PAGE_SIZE = 500;

/** Lines, with the text they hold, are kept this long after the run ends. */
export const CSV_IMPORT_ROW_RETENTION_DAYS = 7;
export const CSV_IMPORT_RUN_RETENTION_DAYS = 90;
export const CSV_IMPORT_ABANDONED_UPLOAD_HOURS = 24;

/** Why a whole run stopped. A problem with one line is that line's outcome, never one of these. */
export type CsvImportFailureCode = 'requester_unavailable' | 'permission_denied' | 'interrupted' | 'unsupported';

/**
 * A message as stored by the worker, which has no reader and so no language. `text` is the English wording;
 * `key` and `params`, when present, let the reader's screen translate it.
 */
export interface CsvImportMessage {
  text: string;
  key?: string;
  params?: Record<string, string | number>;
}

export interface CsvImportRowResult {
  outcome: CsvImportRowOutcome;
  message: CsvImportMessage;
  warnings?: CsvImportMessage[];
  recordId?: string | null;
}

export interface CsvImportOptions {
  updateExisting: boolean;
}

/** What a screen shows about a run. */
export interface CsvImportStatus {
  importRunId: string;
  entityType: CsvImportEntityType;
  state: CsvImportState;
  updateExisting: boolean;
  total: number;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  /** Lines an ended run never reached. They are listed with the failures. */
  notProcessed: number;
  cancelRequested: boolean;
  acknowledged: boolean;
  resultsAvailable: boolean;
  failureCode: CsvImportFailureCode | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export function isCsvImportActive(state: CsvImportState): boolean {
  return state === 'queued' || state === 'running';
}

/** The refusal thrown by a row importer: it fails this line and nothing else. */
export class CsvImportRowError extends Error {
  constructor(readonly detail: CsvImportMessage) {
    super(detail.text);
    this.name = 'CsvImportRowError';
  }
}

/** Splits lines into upload requests that respect both the line and the byte limit. */
export function chunkCsvImportRows<T>(rows: readonly T[]): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length * 3; // the most UTF-8 bytes a UTF-16 unit can need
    if (chunk.length > 0 && (chunk.length >= CSV_IMPORT_UPLOAD_CHUNK_ROWS || bytes + size > CSV_IMPORT_UPLOAD_CHUNK_BYTES)) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(row);
    bytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}
