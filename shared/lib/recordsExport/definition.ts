/**
 * A records export: a list or a REST collection written to one file by the tenant export job. A definition is all
 * the engine knows about one kind of export. How to add one: docs/architecture/records-exports.md.
 */
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';

export type RecordsExportFormat = 'csv' | 'json';

/** `list` starts from a screen under a session, `api` from a REST request under an API key. */
export type RecordsExportOrigin = 'list' | 'api';

/** Rows the job writes between two looks at cancellation, and the most a definition should hold at once. */
export const RECORDS_EXPORT_BATCH_ROWS = 500;

/** Ids one request may name. A list with more selected rows sends its filters instead. */
export const RECORDS_EXPORT_MAX_IDS = 100_000;

export interface RecordsExportContext {
  /** Read-only, on one snapshot from the first row to the last. */
  trx: Knex.Transaction;
  /** Only for a reader that takes locks and therefore opens a transaction of its own. */
  knex: Knex;
  tenant: string;
  /** The person the export runs for, as they are now. */
  user: IUserWithRoles;
  params: Record<string, unknown>;
  format: RecordsExportFormat;
  /** Set for `api`: access is narrowed exactly as for a direct read with this key. */
  apiKeyId?: string;
  /** Set for definitions with `needsSession`. */
  sessionId?: string;
}

export interface RecordsExportColumn {
  key: string;
  header: string;
}

export interface RecordsExportContent {
  /** CSV columns in file order. A JSON export writes each row whole. */
  columns: readonly RecordsExportColumn[];
  rows: AsyncIterable<ReadonlyArray<Record<string, unknown>>>;
  /** Text around the rows, so that the file equals what the list or the API has always sent. Around JSON rows it includes the brackets. */
  envelope?: { head: string; tail: string };
}

/** The record a list belongs to. Without a name when the reader may not see it. */
export interface RecordsExportSubject {
  id: string;
  name: string | null;
}

export interface RecordsExportDefinition {
  /** Unique name, stored as `tenant_export_jobs.export_kind`. */
  source: string;
  origin: RecordsExportOrigin;
  /** Reading this resource is required to start, watch and download the export. */
  resource: string;
  formats: readonly RecordsExportFormat[];
  /** The export only runs while the session that started it is alive. */
  needsSession?: boolean;
  /** For an export that cannot read its rows in batches: it reads one row more than this, and the job refuses the file. */
  maxRows?: number;
  /** Checks and normalises what the caller asked for. Throws `RecordsExportRefusedError` for a request it cannot run. */
  parseParams(raw: unknown): Record<string, unknown>;
  /** Without extension. */
  fileName(params: Record<string, unknown>): string;
  /** For a list that every project or client has for itself: whose list this is. Its page shows no other export. */
  subject?(params: Record<string, unknown>): RecordsExportSubject | null;
  /**
   * Runs once, when the export is started: checks beyond `resource` (which `open` has to make again), and settles in
   * the params what only the process with the caller's session can answer.
   */
  prepare?(knex: Knex, tenant: string, user: IUserWithRoles, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  open(context: RecordsExportContext): Promise<RecordsExportContent>;
}

export type RecordsExportRefusalCode = 'INVALID' | 'PERMISSION_DENIED' | 'SESSION_ENDED';

/** The export may not run, or not any more. The message is for logs and API callers. */
export class RecordsExportRefusedError extends Error {
  readonly recordsExportRefusal: RecordsExportRefusalCode;
  constructor(code: RecordsExportRefusalCode, message: string) {
    super(message);
    this.name = 'RecordsExportRefusedError';
    this.recordsExportRefusal = code;
  }
}

/** By code: each built module carries its own copy of the class. */
export function recordsExportRefusal(error: unknown): RecordsExportRefusalCode | null {
  return (error as { recordsExportRefusal?: RecordsExportRefusalCode } | null)?.recordsExportRefusal ?? null;
}

/** A name as part of a file name. */
export function recordsExportFileNamePart(name: string): string {
  return name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60).replace(/^-+|-+$/g, '');
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The ids of a selection, without repeats. */
export function parseRecordsExportIds(raw: unknown): string[] {
  const valid = Array.isArray(raw) && raw.length > 0 && raw.every((id) => typeof id === 'string' && UUID.test(id));
  if (!valid) throw new RecordsExportRefusedError('INVALID', 'Select at least one record to export.');
  const ids = [...new Set((raw as string[]).map((id) => id.toLowerCase()))];
  if (ids.length > RECORDS_EXPORT_MAX_IDS) {
    throw new RecordsExportRefusedError('INVALID', `At most ${RECORDS_EXPORT_MAX_IDS} selected records can be exported at once.`);
  }
  return ids;
}

/** Splits ids that were read up front into the batches their rows are loaded in. */
export async function* recordsExportBatches<T>(
  ids: readonly string[],
  load: (batch: string[]) => Promise<T[]>,
  size = RECORDS_EXPORT_BATCH_ROWS,
): AsyncGenerator<T[]> {
  for (let start = 0; start < ids.length; start += size) yield load(ids.slice(start, start + size));
}
