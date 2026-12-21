/**
 * Records imports: the CSV imports of the Clients and Contacts screens, run as jobs of the migration engine.
 * This is the vocabulary shared by the screens, the server actions and the worker. It names no record type,
 * and it is free of server imports, so a browser bundle can use it.
 *
 * How to add a record type: docs/architecture/records-imports.md.
 */

export type RecordsImportExisting = 'skip' | 'update';

/** `migration_jobs.records_import`: set when the job is created, by the server, and never changed. */
export interface RecordsImportProfile {
  recordType: string;
  /** What happens to a row whose record already exists. */
  existing: RecordsImportExisting;
  /** Choices for the whole file, in the shape the record type defines. Absent when it has none. */
  options?: Record<string, unknown>;
}

export type RecordsImportState = 'preparing' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type RecordsImportRowOutcome = 'created' | 'updated' | 'skipped' | 'failed';

export const RECORDS_IMPORT_MAX_ROWS = 100_000;
export const RECORDS_IMPORT_MAX_ROW_BYTES = 64 * 1024;
export const RECORDS_IMPORT_MAX_PAGE_SIZE = 500;
/** Row contents are kept this long after the import ends; the import itself, with its counts, longer. */
export const RECORDS_IMPORT_ROW_RETENTION_DAYS = 7;
export const RECORDS_IMPORT_RETENTION_DAYS = 90;

/** Why a whole import stopped. A problem with one row is that row's outcome, never one of these. */
export const RECORDS_IMPORT_FAILURE_CODES = [
  'requester_unavailable', 'permission_denied', 'interrupted', 'unsupported', 'file_unreadable', 'too_many_rows', 'row_too_large',
] as const;
export type RecordsImportFailureCode = (typeof RECORDS_IMPORT_FAILURE_CODES)[number];

/**
 * A message as stored by the worker, which has no reader and so no language. `text` is the English wording;
 * `key` and `params`, when present, let the reader's screen translate it.
 */
export interface RecordsImportMessage {
  text: string;
  key?: string;
  params?: Record<string, string | number>;
}

export interface RecordsImportRowResult {
  outcome: RecordsImportRowOutcome;
  message: RecordsImportMessage;
  warnings?: RecordsImportMessage[];
  recordId?: string | null;
}

/** What a screen shows about an import. */
export interface RecordsImportStatus extends RecordsImportProfile {
  migrationJobId: string;
  state: RecordsImportState;
  fileName: string;
  /** Null until the file has been read. */
  total: number | null;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  /** Rows an ended import never reached. They are listed with the problems. */
  notProcessed: number;
  cancelRequested: boolean;
  dismissed: boolean;
  resultsAvailable: boolean;
  failureCode: RecordsImportFailureCode | null;
  createdAt: string;
  finishedAt: string | null;
}

export function isRecordsImportActive(state: RecordsImportState): boolean {
  return state === 'preparing' || state === 'queued' || state === 'running';
}

/** The refusal thrown by a row importer: it fails this row and nothing else. */
export class RecordsImportRowError extends Error {
  constructor(readonly detail: RecordsImportMessage) {
    super(detail.text);
    this.name = 'RecordsImportRowError';
  }
}
