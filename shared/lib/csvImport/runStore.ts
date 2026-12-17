import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { enqueueImmediateJob } from '@alga-psa/core';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import {
  CSV_IMPORT_ABANDONED_UPLOAD_HOURS,
  CSV_IMPORT_JOB,
  CSV_IMPORT_MAX_PAGE_SIZE,
  CSV_IMPORT_MAX_ROW_BYTES,
  CSV_IMPORT_MAX_ROWS,
  CSV_IMPORT_ROW_RETENTION_DAYS,
  CSV_IMPORT_RUN_RETENTION_DAYS,
  CSV_IMPORT_UPLOAD_CHUNK_ROWS,
  isCsvImportActive,
  type CsvImportEntityType,
  type CsvImportFailureCode,
  type CsvImportMessage,
  type CsvImportOptions,
  type CsvImportRowOutcome,
  type CsvImportRowResult,
  type CsvImportState,
  type CsvImportStatus,
} from './types';

/**
 * Storage for background CSV imports (csv_import_runs, csv_import_rows). Nothing here checks permissions:
 * the server actions and the job handler do, and both always pass the requester they act for.
 *
 * A run is held by one worker at a time through a lease. Expiry times come from the database clock, so two
 * hosts never disagree about whether a lease is still live.
 */

/** Long enough to survive a missed renewal or two. */
const LEASE = "interval '90 seconds'";
export const CSV_IMPORT_LEASE_RENEW_MS = 30_000;
/** A run that keeps killing its worker without finishing a single further line is given up. */
export const CSV_IMPORT_MAX_STALLED_ATTEMPTS = 5;
const PURGE_CHUNK = 5_000;

export interface CsvImportRunRow {
  import_run_id: string;
  entity_type: CsvImportEntityType;
  requested_by: string;
  state: CsvImportState;
  options: CsvImportOptions;
  total_rows: number;
  processed_rows: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  failed_count: number;
  failure_code: CsvImportFailureCode | null;
  job_id: string | null;
  attempts: number;
  lease_token: string | null;
  lease_expires_at: Date | null;
  cancel_requested_at: Date | null;
  enqueued_at: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  acknowledged_at: Date | null;
  rows_purged_at: Date | null;
}

export interface CsvImportCounts {
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

export interface CsvImportStoredRow {
  row_index: number;
  payload: Record<string, unknown> | null;
  outcome: CsvImportRowOutcome | null;
  message: string | null;
  message_key: string | null;
  message_params: Record<string, string | number> | null;
  warnings: CsvImportMessage[] | null;
  record_id: string | null;
}

/** The input breaks a limit, or the run is no longer in a state that allows the request. */
export class CsvImportRequestError extends Error {
  constructor(
    readonly code: 'empty' | 'too_many_rows' | 'row_too_large' | 'not_found' | 'incomplete' | 'already_running',
    message: string,
  ) {
    super(message);
    this.name = 'CsvImportRequestError';
  }
}

type Conn = Knex | Knex.Transaction;
const runs = (conn: Conn, tenant: string) => tenantDb(conn, tenant).table('csv_import_runs');
const rows = (conn: Conn, tenant: string) => tenantDb(conn, tenant).table('csv_import_rows');

export async function createCsvImportRun(
  knex: Knex,
  tenant: string,
  input: { entityType: CsvImportEntityType; requestedBy: string; totalRows: number; options: CsvImportOptions },
): Promise<string> {
  if (!Number.isInteger(input.totalRows) || input.totalRows < 1) {
    throw new CsvImportRequestError('empty', 'There are no rows to import.');
  }
  if (input.totalRows > CSV_IMPORT_MAX_ROWS) {
    throw new CsvImportRequestError('too_many_rows', `A file can hold at most ${CSV_IMPORT_MAX_ROWS} rows.`);
  }
  const importRunId = randomUUID();
  await runs(knex, tenant).insert({
    tenant,
    import_run_id: importRunId,
    entity_type: input.entityType,
    requested_by: input.requestedBy,
    total_rows: input.totalRows,
    options: JSON.stringify({ updateExisting: input.options.updateExisting === true }),
  });
  return importRunId;
}

/** Stores one upload request. Sending the same lines again (a retried request) changes nothing. */
export async function addCsvImportRows(
  knex: Knex,
  tenant: string,
  input: { importRunId: string; requestedBy: string; startIndex: number; rows: ReadonlyArray<Record<string, unknown>> },
): Promise<void> {
  const { importRunId, startIndex } = input;
  if (!Array.isArray(input.rows) || input.rows.length === 0 || input.rows.length > CSV_IMPORT_UPLOAD_CHUNK_ROWS) {
    throw new CsvImportRequestError('empty', `Send between 1 and ${CSV_IMPORT_UPLOAD_CHUNK_ROWS} rows at a time.`);
  }
  const payloads = input.rows.map((row, offset) => {
    const payload = JSON.stringify(row ?? {});
    if (Buffer.byteLength(payload) > CSV_IMPORT_MAX_ROW_BYTES) {
      throw new CsvImportRequestError('row_too_large', `Row ${startIndex + offset + 1} is too large to import.`);
    }
    // PostgreSQL cannot store U+0000 in jsonb, and one such character must not refuse the whole file.
    return payload.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1');
  });

  await knex.transaction(async (trx) => {
    const run = await runs(trx, tenant)
      .where({ import_run_id: importRunId, requested_by: input.requestedBy, state: 'uploading' })
      .forUpdate()
      .first<Pick<CsvImportRunRow, 'total_rows'> | undefined>('total_rows');
    if (!run) throw new CsvImportRequestError('not_found', 'This import is no longer accepting rows.');
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex + payloads.length > run.total_rows) {
      throw new CsvImportRequestError('incomplete', 'These rows are outside the file that was announced.');
    }
    await rows(trx, tenant)
      .insert(payloads.map((payload, offset) => ({
        tenant,
        import_run_id: importRunId,
        row_index: startIndex + offset,
        payload,
      })))
      .onConflict(['tenant', 'import_run_id', 'row_index'])
      .ignore();
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

/** Queues a fully uploaded run and hands it to the job runner. The run is safe in the database first. */
export async function startCsvImportRun(
  knex: Knex,
  tenant: string,
  input: { importRunId: string; requestedBy: string },
): Promise<void> {
  const owned = { import_run_id: input.importRunId, requested_by: input.requestedBy };
  const run = await runs(knex, tenant).where(owned).first<CsvImportRunRow | undefined>();
  if (!run) throw new CsvImportRequestError('not_found', 'This import no longer exists.');
  if (run.state !== 'uploading') return; // a repeated click

  const stored = await rows(knex, tenant).where({ import_run_id: input.importRunId }).count<{ count: string }[]>('* as count');
  if (Number(stored[0]?.count ?? 0) !== run.total_rows) {
    throw new CsvImportRequestError('incomplete', 'Some rows did not arrive. Please try again.');
  }
  try {
    const queued = await runs(knex, tenant)
      .where({ ...owned, state: 'uploading' })
      .update({ state: 'queued', enqueued_at: knex.fn.now(), updated_at: knex.fn.now() });
    if (!queued) return;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new CsvImportRequestError('already_running', 'Another import of this kind is still running.');
    }
    throw error;
  }
  await enqueueCsvImportRun(knex, tenant, { import_run_id: input.importRunId, requested_by: input.requestedBy });
}

/** A failure to enqueue leaves the run queued without a job id, which recovery picks up within minutes. */
async function enqueueCsvImportRun(
  knex: Knex,
  tenant: string,
  run: Pick<CsvImportRunRow, 'import_run_id' | 'requested_by'>,
): Promise<void> {
  try {
    const { jobId } = await enqueueImmediateJob(CSV_IMPORT_JOB, {
      tenantId: tenant,
      userId: run.requested_by,
      importRunId: run.import_run_id,
    });
    await runs(knex, tenant).where({ import_run_id: run.import_run_id }).update({ job_id: jobId });
  } catch (error) {
    logger.error('[csvImport] could not enqueue; the run stays queued for recovery', {
      tenant, importRunId: run.import_run_id, error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function getCsvImportRun(conn: Conn, tenant: string, importRunId: string): Promise<CsvImportRunRow | undefined> {
  return runs(conn, tenant).where({ import_run_id: importRunId }).first();
}

/** The requester's newest started import of this kind. */
export async function getLatestCsvImportRun(
  conn: Conn,
  tenant: string,
  input: { entityType: CsvImportEntityType; requestedBy: string },
): Promise<CsvImportRunRow | undefined> {
  return runs(conn, tenant)
    .where({ entity_type: input.entityType, requested_by: input.requestedBy })
    .whereNot({ state: 'uploading' })
    .orderBy('created_at', 'desc')
    .first();
}

export function toCsvImportStatus(run: CsvImportRunRow): CsvImportStatus {
  const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);
  return {
    importRunId: run.import_run_id,
    entityType: run.entity_type,
    state: run.state,
    updateExisting: run.options?.updateExisting === true,
    total: run.total_rows,
    processed: run.processed_rows,
    created: run.created_count,
    updated: run.updated_count,
    skipped: run.skipped_count,
    failed: run.failed_count,
    notProcessed: isCsvImportActive(run.state) ? 0 : run.total_rows - run.processed_rows,
    cancelRequested: Boolean(run.cancel_requested_at),
    acknowledged: Boolean(run.acknowledged_at),
    resultsAvailable: !run.rows_purged_at,
    failureCode: run.failure_code,
    startedAt: iso(run.started_at),
    finishedAt: iso(run.finished_at),
  };
}

// ── Worker side ─────────────────────────────────────────────────────────────

/** Takes the run for this worker, or returns null when it has ended or another worker holds it. */
export async function claimCsvImportRun(knex: Knex, tenant: string, importRunId: string): Promise<CsvImportRunRow | null> {
  const token = randomUUID();
  const claimed = await runs(knex, tenant)
    .where({ import_run_id: importRunId })
    .whereIn('state', ['queued', 'running'])
    .whereRaw('(lease_expires_at IS NULL OR lease_expires_at < now())')
    .update({
      state: 'running',
      lease_token: token,
      lease_expires_at: knex.raw(`now() + ${LEASE}`),
      attempts: knex.raw('attempts + 1'),
      updated_at: knex.fn.now(),
    });
  if (!claimed) return null;
  await runs(knex, tenant).where({ import_run_id: importRunId, lease_token: token }).whereNull('started_at')
    .update({ started_at: knex.fn.now() });
  return (await runs(knex, tenant).where({ import_run_id: importRunId, lease_token: token }).first()) ?? null;
}

/** False when the lease now belongs to someone else, or the run has ended: stop working on it. */
export async function renewCsvImportLease(knex: Knex, tenant: string, run: CsvImportRunRow): Promise<boolean> {
  const renewed = await runs(knex, tenant)
    .where({ import_run_id: run.import_run_id, lease_token: run.lease_token, state: 'running' })
    .update({ lease_expires_at: knex.raw(`now() + ${LEASE}`) });
  return renewed > 0;
}

/** Lets the next delivery start at once instead of waiting for the lease to run out. */
export async function releaseCsvImportLease(knex: Knex, tenant: string, run: CsvImportRunRow): Promise<void> {
  await runs(knex, tenant)
    .where({ import_run_id: run.import_run_id, lease_token: run.lease_token, state: 'running' })
    .update({ lease_expires_at: knex.fn.now() });
}

export async function countCsvImportOutcomes(conn: Conn, tenant: string, importRunId: string): Promise<CsvImportCounts> {
  const groups = await rows(conn, tenant)
    .where({ import_run_id: importRunId })
    .whereNotNull('outcome')
    .groupBy('outcome')
    .select('outcome')
    .count<Array<{ outcome: CsvImportRowOutcome; count: string }>>('* as count');
  const counts: CsvImportCounts = { processed: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
  for (const { outcome, count } of groups) {
    counts[outcome] = Number(count);
    counts.processed += Number(count);
  }
  return counts;
}

const countColumns = (counts: CsvImportCounts) => ({
  processed_rows: counts.processed,
  created_count: counts.created,
  updated_count: counts.updated,
  skipped_count: counts.skipped,
  failed_count: counts.failed,
});

/** Publishes progress and renews the lease. Returns the run as it stands, or null once the lease is lost. */
export async function saveCsvImportProgress(
  knex: Knex,
  tenant: string,
  run: CsvImportRunRow,
  counts: CsvImportCounts,
  movedForward: boolean,
): Promise<{ cancelRequested: boolean } | null> {
  const [saved] = await runs(knex, tenant)
    .where({ import_run_id: run.import_run_id, lease_token: run.lease_token, state: 'running' })
    .update({
      ...countColumns(counts),
      ...(movedForward ? { attempts: 0 } : {}), // see CSV_IMPORT_MAX_STALLED_ATTEMPTS
      lease_expires_at: knex.raw(`now() + ${LEASE}`),
      updated_at: knex.fn.now(),
    })
    .returning(['cancel_requested_at']);
  return saved ? { cancelRequested: Boolean(saved.cancel_requested_at) } : null;
}

export async function finishCsvImportRun(
  knex: Knex,
  tenant: string,
  run: CsvImportRunRow,
  state: Extract<CsvImportState, 'completed' | 'failed' | 'cancelled'>,
  failureCode: CsvImportFailureCode | null = null,
): Promise<CsvImportCounts> {
  const counts = await countCsvImportOutcomes(knex, tenant, run.import_run_id);
  await runs(knex, tenant)
    .where({ import_run_id: run.import_run_id, lease_token: run.lease_token, state: 'running' })
    .update({
      ...countColumns(counts),
      state,
      failure_code: failureCode,
      lease_token: null,
      lease_expires_at: null,
      finished_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    });
  return counts;
}

/** The next lines without an outcome, in file order. */
export async function nextCsvImportRows(
  knex: Knex,
  tenant: string,
  input: { importRunId: string; afterIndex: number; limit: number },
): Promise<number[]> {
  return rows(knex, tenant)
    .where({ import_run_id: input.importRunId })
    .where('row_index', '>', input.afterIndex)
    .whereNull('outcome')
    .orderBy('row_index')
    .limit(input.limit)
    .pluck('row_index');
}

/** Locks one line for the transaction that imports it. Null when another delivery already settled it. */
export async function lockCsvImportRow(
  trx: Knex.Transaction,
  tenant: string,
  importRunId: string,
  rowIndex: number,
): Promise<Record<string, unknown> | null> {
  const row = await rows(trx, tenant)
    .where({ import_run_id: importRunId, row_index: rowIndex })
    .whereNull('outcome')
    .forUpdate()
    .first<Pick<CsvImportStoredRow, 'payload'> | undefined>('payload');
  return row ? row.payload ?? {} : null;
}

/** Records a line's outcome once. A line that succeeded drops its text: the saved record is the truth now. */
export async function settleCsvImportRow(
  conn: Conn,
  tenant: string,
  importRunId: string,
  rowIndex: number,
  result: CsvImportRowResult,
): Promise<boolean> {
  const succeeded = result.outcome === 'created' || result.outcome === 'updated';
  const settled = await rows(conn, tenant)
    .where({ import_run_id: importRunId, row_index: rowIndex })
    .whereNull('outcome')
    .update({
      outcome: result.outcome,
      message: result.message.text,
      message_key: result.message.key ?? null,
      message_params: result.message.params ? JSON.stringify(result.message.params) : null,
      warnings: result.warnings?.length ? JSON.stringify(result.warnings) : null,
      record_id: result.recordId ?? null,
      processed_at: conn.fn.now(),
      ...(succeeded ? { payload: null } : {}),
    });
  return settled > 0;
}

/** Moves a deferred run's clock forward, so recovery does not mistake waiting for being lost. */
export async function touchQueuedCsvImportRun(knex: Knex, tenant: string, importRunId: string, jobId: string | null): Promise<void> {
  await runs(knex, tenant).where({ import_run_id: importRunId, state: 'queued' })
    .update({ enqueued_at: knex.fn.now(), ...(jobId ? { job_id: jobId } : {}) });
}

// ── Requester side ──────────────────────────────────────────────────────────

/** A live worker stops after its current batch; a run nobody holds ends here and now. */
export async function cancelCsvImportRun(
  knex: Knex,
  tenant: string,
  input: { importRunId: string; requestedBy: string },
): Promise<void> {
  const owned = { import_run_id: input.importRunId, requested_by: input.requestedBy };
  const ended = await runs(knex, tenant).where(owned)
    .whereRaw("(state IN ('uploading', 'queued') OR (state = 'running' AND lease_expires_at < now()))")
    .update({
      state: 'cancelled',
      lease_token: null,
      lease_expires_at: null,
      cancel_requested_at: knex.fn.now(),
      finished_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    });
  if (ended) return;
  await runs(knex, tenant).where({ ...owned, state: 'running' }).update({ cancel_requested_at: knex.fn.now() });
}

export async function acknowledgeCsvImportRun(
  knex: Knex,
  tenant: string,
  input: { importRunId: string; requestedBy: string },
): Promise<void> {
  await runs(knex, tenant)
    .where({ import_run_id: input.importRunId, requested_by: input.requestedBy })
    .whereIn('state', ['completed', 'failed', 'cancelled'])
    .whereNull('acknowledged_at')
    .update({ acknowledged_at: knex.fn.now() });
}

export async function listCsvImportRows(
  knex: Knex,
  tenant: string,
  input: { importRunId: string; page: number; pageSize: number; onlyProblems: boolean },
): Promise<{ rows: CsvImportStoredRow[]; total: number }> {
  const pageSize = Math.min(Math.max(1, Math.trunc(input.pageSize) || 1), CSV_IMPORT_MAX_PAGE_SIZE);
  const page = Math.max(1, Math.trunc(input.page) || 1);
  const matching = () => {
    const query = rows(knex, tenant).where({ import_run_id: input.importRunId });
    if (input.onlyProblems) query.whereRaw("(outcome IS NULL OR outcome IN ('skipped', 'failed') OR warnings IS NOT NULL)");
    return query;
  };
  const [count] = await matching().count<{ count: string }[]>('* as count');
  const page_ = await matching().orderBy('row_index').limit(pageSize).offset((page - 1) * pageSize)
    .select('row_index', 'payload', 'outcome', 'message', 'message_key', 'message_params', 'warnings', 'record_id');
  return { rows: page_ as CsvImportStoredRow[], total: Number(count?.count ?? 0) };
}

// ── Recovery and cleanup ────────────────────────────────────────────────────

/** Runs nobody is working on: never enqueued, lost with their job, or held by a worker that died. */
const LOST_RUN = `(
  (state = 'running' AND lease_expires_at < now())
  OR (state = 'queued' AND job_id IS NULL AND enqueued_at < now() - interval '1 minute')
  OR (state = 'queued' AND enqueued_at < now() - interval '10 minutes')
)`;

/**
 * Enqueues lost runs again. Called by the hourly job, at server start, and whenever the requester looks at a
 * run. Only the caller that wins the update enqueues, and an extra delivery would find the lease taken.
 */
export async function recoverCsvImportRuns(knex: Knex, tenant: string, importRunId?: string): Promise<number> {
  const lost = runs(knex, tenant).whereRaw(LOST_RUN);
  if (importRunId) lost.where({ import_run_id: importRunId });
  const candidates = await lost.select<Array<Pick<CsvImportRunRow, 'import_run_id' | 'requested_by'>>>('import_run_id', 'requested_by');
  let recovered = 0;
  for (const run of candidates) {
    const won = await runs(knex, tenant)
      .where({ import_run_id: run.import_run_id })
      .whereRaw(LOST_RUN)
      .update({
        state: 'queued',
        job_id: null,
        lease_token: null,
        lease_expires_at: null,
        enqueued_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      });
    if (!won) continue;
    recovered += 1;
    logger.warn('[csvImport] enqueueing a lost import again', { tenant, importRunId: run.import_run_id });
    await enqueueCsvImportRun(knex, tenant, run);
  }
  return recovered;
}

/** Deletes uploads nobody started, the lines of old runs, and then the runs themselves. */
export async function purgeCsvImportRuns(knex: Knex, tenant: string): Promise<void> {
  await runs(knex, tenant)
    .where({ state: 'uploading' })
    .whereRaw(`created_at < now() - interval '${CSV_IMPORT_ABANDONED_UPLOAD_HOURS} hours'`)
    .delete();

  const expired = await runs(knex, tenant)
    .whereNull('rows_purged_at')
    .whereRaw(`finished_at < now() - interval '${CSV_IMPORT_ROW_RETENTION_DAYS} days'`)
    .select<Array<Pick<CsvImportRunRow, 'import_run_id' | 'total_rows'>>>('import_run_id', 'total_rows');
  for (const run of expired) {
    for (let from = 0; from < run.total_rows; from += PURGE_CHUNK) {
      await rows(knex, tenant).where({ import_run_id: run.import_run_id })
        .where('row_index', '>=', from).where('row_index', '<', from + PURGE_CHUNK).delete();
    }
    await runs(knex, tenant).where({ import_run_id: run.import_run_id }).update({ rows_purged_at: knex.fn.now() });
  }

  await runs(knex, tenant)
    .whereRaw(`finished_at < now() - interval '${CSV_IMPORT_RUN_RETENTION_DAYS} days'`)
    .delete();
}

/** Tenants the hourly job has something to do for. */
export const CSV_IMPORT_MAINTENANCE_FILTER = `(
  state IN ('uploading', 'queued', 'running')
  OR (rows_purged_at IS NULL AND finished_at < now() - interval '${CSV_IMPORT_ROW_RETENTION_DAYS} days')
  OR finished_at < now() - interval '${CSV_IMPORT_RUN_RETENTION_DAYS} days'
)`;

export async function maintainCsvImportRuns(knex: Knex, tenant: string): Promise<void> {
  await recoverCsvImportRuns(knex, tenant);
  await purgeCsvImportRuns(knex, tenant);
}
