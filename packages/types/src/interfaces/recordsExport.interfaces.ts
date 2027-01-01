/**
 * What a screen knows about a records export: a list exported as a background job. It names no kind of record.
 * See docs/architecture/records-exports.md.
 */

export type RecordsExportState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';

/** Why an export ended without a file. `unknown` covers every reason the user cannot act on. */
export type RecordsExportFailureCode =
  | 'limit'
  | 'too_large'
  | 'requester_unavailable'
  | 'permission_denied'
  | 'session_ended'
  | 'interrupted'
  | 'unknown';

export interface RecordsExportStatus {
  exportJobId: string;
  /** The list it came from, such as `tickets`. */
  source: string;
  /** The project or client whose list it is. Null for a list there is only one of. */
  subjectId: string | null;
  state: RecordsExportState;
  /** Rows written so far, and all of them once the export is completed. */
  rows: number;
  /** Null until the file is written. */
  fileName: string | null;
  /** Size of the finished file in bytes. */
  size: number | null;
  cancelRequested: boolean;
  dismissed: boolean;
  failureCode: RecordsExportFailureCode | null;
  /** The number a failure is about: the row limit, or the largest file size in bytes. */
  failureValue: number | null;
  createdAt: string;
  expiresAt: string | null;
}

export function isRecordsExportActive(state: RecordsExportState): boolean {
  return state === 'queued' || state === 'running';
}
