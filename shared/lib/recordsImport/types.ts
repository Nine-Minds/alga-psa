/**
 * Records imports: the CSV imports of the Clients and Contacts screens, run as jobs of the migration engine.
 * This is the vocabulary shared by the screens, the server actions and the worker. It names no record type,
 * and it is free of server imports, so a browser bundle can use it.
 *
 * How to add a record type: docs/architecture/records-imports.md.
 */

import type { RecordsImportFailureCode, RecordsImportRowOutcome } from '@alga-psa/types';

export { isRecordsImportActive } from '@alga-psa/types';
export type {
  RecordsImportExisting,
  RecordsImportFailureCode,
  RecordsImportProfile,
  RecordsImportRowOutcome,
  RecordsImportState,
  RecordsImportStatus,
} from '@alga-psa/types';

/** Stored with the uploaded file. Only a file uploaded for this purpose can be imported, and deleted afterwards. */
export const RECORDS_IMPORT_FILE_METADATA = { recordsImport: true } as const;

export const RECORDS_IMPORT_MAX_ROWS = 100_000;
export const RECORDS_IMPORT_MAX_ROW_BYTES = 64 * 1024;
export const RECORDS_IMPORT_MAX_PAGE_SIZE = 500;
/** Row contents are kept this long after the import ends; the import itself, with its counts, longer. */
export const RECORDS_IMPORT_ROW_RETENTION_DAYS = 7;
export const RECORDS_IMPORT_RETENTION_DAYS = 90;

export const RECORDS_IMPORT_FAILURE_CODES = [
  'requester_unavailable', 'permission_denied', 'interrupted', 'unsupported', 'file_unreadable', 'too_many_rows', 'row_too_large',
] as const satisfies readonly RecordsImportFailureCode[];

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

/** The refusal thrown by a row importer: it fails this row and nothing else. */
export class RecordsImportRowError extends Error {
  constructor(readonly detail: RecordsImportMessage) {
    super(detail.text);
    this.name = 'RecordsImportRowError';
  }
}
