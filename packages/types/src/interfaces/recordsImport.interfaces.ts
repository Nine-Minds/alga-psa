/**
 * What a screen knows about a records import: a CSV import started from the screen of the records themselves and
 * run as a background job. It names no record type. See docs/architecture/records-imports.md.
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

/** Why a whole import stopped. A problem with one row is that row's outcome, never one of these. */
export type RecordsImportFailureCode =
  | 'requester_unavailable'
  | 'permission_denied'
  | 'interrupted'
  | 'unsupported'
  | 'file_unreadable'
  | 'too_many_rows'
  | 'row_too_large';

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

/** One row of an ended import, with its messages in the reader's language. */
export interface RecordsImportRowView {
  rowNumber: number;
  /** `pending` only in an import that ended before it got to this row. */
  outcome: RecordsImportRowOutcome | 'pending';
  message: string;
  warnings: string[];
  recordId: string | null;
  /** How the saved record is called now. Null when nothing was saved or the user can no longer see it. */
  name: string | null;
  detail: string | null;
  /** The row as it was sent, for rows that were not imported. */
  values: Record<string, unknown> | null;
}

export function isRecordsImportActive(state: RecordsImportState): boolean {
  return state === 'preparing' || state === 'queued' || state === 'running';
}
