/**
 * `csv-import`: writes the rows of an uploaded CSV, one short transaction each.
 *
 * Enterprise runs it natively in the Temporal worker; Community runs the same code under pg-boss inside the
 * web server. Because of the second host it stays polite: one import at a time per process, small batches,
 * and a turn for the event loop between them.
 *
 * Safe to deliver any number of times. A lease keeps two live deliveries off the same run, and each row's
 * outcome commits together with the record it wrote, so a retry starts at the first row without one.
 */
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import logger from '@alga-psa/core/logger';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createClientRowImporter } from '@alga-psa/clients/lib/csvImport/clientRowImporter';
import { createContactRowImporter } from '@alga-psa/clients/lib/csvImport/contactRowImporter';
import type { CsvRowImporter } from '@alga-psa/clients/lib/csvImport/rowAccess';
import { createTenantKnex, getUserWithRoles, runWithTenant, withTransaction } from '@alga-psa/db';
import {
  CSV_IMPORT_LEASE_RENEW_MS,
  CSV_IMPORT_MAX_STALLED_ATTEMPTS,
  claimCsvImportRun,
  countCsvImportOutcomes,
  finishCsvImportRun,
  getCsvImportRun,
  lockCsvImportRow,
  nextCsvImportRows,
  releaseCsvImportLease,
  renewCsvImportLease,
  saveCsvImportProgress,
  settleCsvImportRow,
  touchQueuedCsvImportRun,
  type CsvImportRunRow,
} from '@alga-psa/shared/lib/csvImport/runStore';
import {
  CSV_IMPORT_JOB,
  isCsvImportActive,
  type CsvImportEntityType,
  type CsvImportFailureCode,
  type CsvImportRowResult,
} from '@alga-psa/shared/lib/csvImport/types';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { BaseJobData } from '../jobs/interfaces';
import { getJobRunner } from '../jobRunnerAccessor';

export { CSV_IMPORT_JOB };

/** Rows between two permission checks, progress updates and turns of the event loop. */
export const CSV_IMPORT_BATCH_ROWS = 50;
/** How long a busy worker waits before it looks at a queued run again. */
const BUSY_DEFER_MS = 2 * 60 * 1000;
const TRANSIENT_ATTEMPTS = 3;
/** How often a delivery that finds the run held looks whether its holder is still alive. */
const HELD_POLL_MS = 2_000;

export interface CsvImportJobData extends BaseJobData {
  tenantId: string;
  importRunId: string;
}

interface CsvImporterDefinition {
  /** RBAC resource whose `create` (and `update`) the requester needs. */
  resource: string;
  create(knex: Knex, tenant: string): Promise<CsvRowImporter>;
}

const IMPORTERS: Record<CsvImportEntityType, CsvImporterDefinition> = {
  clients: { resource: 'client', create: createClientRowImporter },
  contacts: { resource: 'contact', create: async () => createContactRowImporter() },
};

const ROW_FAILED: CsvImportRowResult['message'] = {
  text: 'This row could not be imported because of an unexpected error.',
  key: 'common:csvImport.rowFailed',
};

/** The worker is going away (or lost the run). Nothing is wrong with the import; another delivery continues it. */
export class CsvImportInterruptedError extends Error {
  constructor() {
    super('CSV import interrupted; it resumes from the first unfinished row');
    this.name = 'CsvImportInterruptedError';
  }
}

/** Problems of the moment, which say nothing about the row: lost connections, restarts, locks, full servers. */
function isTransient(error: unknown): boolean {
  const { code, name, message } = (error ?? {}) as { code?: string; name?: string; message?: string };
  if (typeof code === 'string' && /^(08|53|57P|40001|40P01|55P03|ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/.test(code)) return true;
  return name === 'KnexTimeoutError' || /Connection terminated|connection.*(closed|ended)/i.test(message ?? '');
}

/** The requester as they are now, or why the run may not go on in their name. */
async function authorize(
  knex: Knex,
  tenant: string,
  run: CsvImportRunRow,
  resource: string,
): Promise<{ user: IUserWithRoles } | { refused: CsvImportFailureCode }> {
  const user = await getUserWithRoles(run.requested_by, tenant) as IUserWithRoles | null;
  if (!user || user.is_inactive || user.user_type !== 'internal') return { refused: 'requester_unavailable' };
  const subject = { ...user, tenant };
  const actions = run.options.updateExisting ? ['create', 'update'] : ['create'];
  for (const action of actions) {
    if (!await hasPermission(subject, resource, action, knex)) return { refused: 'permission_denied' };
  }
  return { user: subject };
}

async function processRow(
  knex: Knex,
  tenant: string,
  run: CsvImportRunRow,
  user: IUserWithRoles,
  importer: CsvRowImporter,
  rowIndex: number,
): Promise<CsvImportRowResult | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const payload = await lockCsvImportRow(trx, tenant, run.import_run_id, rowIndex);
        if (!payload) return null;
        const result = await importer.importRow(
          { trx, tenant, user, updateExisting: run.options.updateExisting }, payload,
        );
        await settleCsvImportRow(trx, tenant, run.import_run_id, rowIndex, result);
        return result;
      });
    } catch (error) {
      const message = importer.describeError(error);
      // Some models report a lost connection as a general failure, so an unexplained error gets a second go.
      if (!message && attempt < (isTransient(error) ? TRANSIENT_ATTEMPTS : 2)) {
        await sleep(100 * attempt);
        continue;
      }
      if (!message && isTransient(error)) throw error; // the host's trouble, not this row's
      if (!message) {
        logger.error('[csvImport] row failed', {
          tenant, importRunId: run.import_run_id, rowIndex, error: error instanceof Error ? error.message : String(error),
        });
      }
      const result: CsvImportRowResult = { outcome: 'failed', message: message ?? ROW_FAILED };
      // Everything the row wrote is gone. Its outcome is recorded on its own, unless another delivery settled it.
      return await settleCsvImportRow(knex, tenant, run.import_run_id, rowIndex, result) ? result : null;
    }
  }
}

async function runImport(knex: Knex, tenant: string, run: CsvImportRunRow, signal: AbortSignal): Promise<void> {
  const finish = async (state: 'completed' | 'failed' | 'cancelled', failureCode: CsvImportFailureCode | null = null) => {
    const counts = await finishCsvImportRun(knex, tenant, run, state, failureCode);
    logger.info('[csvImport] run ended', { tenant, importRunId: run.import_run_id, state, failureCode, ...counts });
  };
  const definition = IMPORTERS[run.entity_type];
  if (!definition) return finish('failed', 'unsupported');
  if (run.attempts > CSV_IMPORT_MAX_STALLED_ATTEMPTS) return finish('failed', 'interrupted');

  const counts = await countCsvImportOutcomes(knex, tenant, run.import_run_id);
  let importer: CsvRowImporter | undefined;
  let afterIndex = -1;
  for (;;) {
    if (signal.aborted) throw new CsvImportInterruptedError();
    const progress = await saveCsvImportProgress(knex, tenant, run, counts, afterIndex >= 0);
    if (!progress) throw new CsvImportInterruptedError();
    if (progress.cancelRequested) return finish('cancelled');

    const batch = await nextCsvImportRows(knex, tenant, { importRunId: run.import_run_id, afterIndex, limit: CSV_IMPORT_BATCH_ROWS });
    if (batch.length === 0) return finish('completed');
    const access = await authorize(knex, tenant, run, definition.resource);
    if ('refused' in access) return finish('failed', access.refused);

    importer ??= await definition.create(knex, tenant);
    for (const rowIndex of batch) {
      if (signal.aborted) throw new CsvImportInterruptedError();
      const result = await processRow(knex, tenant, run, access.user, importer, rowIndex);
      afterIndex = rowIndex;
      if (!result) continue;
      counts[result.outcome] += 1;
      counts.processed += 1;
    }
    await nextTurn();
  }
}

let busy = false;

/** Hands the run back for later. Waiting here would hold one of the host's few job slots. */
async function deferRun(knex: Knex, tenant: string, data: CsvImportJobData): Promise<void> {
  const runner = await getJobRunner();
  const { jobId } = await runner.scheduleJobAt(CSV_IMPORT_JOB, {
    tenantId: tenant, userId: data.userId, importRunId: data.importRunId,
  }, new Date(Date.now() + BUSY_DEFER_MS));
  await touchQueuedCsvImportRun(knex, tenant, data.importRunId, jobId);
}

/**
 * Takes the run, or returns null when it has ended or a live worker has it. A retry after a worker died can
 * arrive before that worker's lease ran out, and leaving then would strand the import. So a held run is
 * watched: a lease that gets renewed has a live holder, and one that does not is taken over.
 */
async function claimRun(knex: Knex, tenant: string, importRunId: string, signal: AbortSignal): Promise<CsvImportRunRow | null> {
  let seen: number | undefined;
  for (;;) {
    const run = await claimCsvImportRun(knex, tenant, importRunId);
    if (run) return run;
    const held = await getCsvImportRun(knex, tenant, importRunId);
    if (!held || !isCsvImportActive(held.state)) return null;
    const lease = held.lease_expires_at ? new Date(held.lease_expires_at).getTime() : 0;
    if (seen !== undefined && lease !== seen) return null;
    seen = lease;
    if (signal.aborted) throw new CsvImportInterruptedError();
    await sleep(HELD_POLL_MS);
  }
}

export async function csvImportHandler(
  _jobId: string,
  data: CsvImportJobData,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  if (!data?.tenantId) throw new Error('Tenant ID is required');
  if (!data.importRunId) throw new Error('Import run ID is required');

  await runWithTenant(data.tenantId, async () => {
    const tenant = data.tenantId;
    const { knex } = await createTenantKnex(tenant);
    const current = await getCsvImportRun(knex, tenant, data.importRunId);
    if (!current || !isCsvImportActive(current.state)) return;
    if (busy) {
      if (current.state === 'queued') await deferRun(knex, tenant, data);
      return;
    }

    busy = true;
    const lost = new AbortController();
    const interrupt = () => lost.abort();
    options.signal?.addEventListener('abort', interrupt, { once: true });
    if (options.signal?.aborted) interrupt();
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const run = await claimRun(knex, tenant, data.importRunId, lost.signal);
      if (!run) return;
      logger.info('[csvImport] run claimed', {
        tenant, importRunId: run.import_run_id, entityType: run.entity_type, rows: run.total_rows, attempt: run.attempts, pid: process.pid,
      });
      heartbeat = setInterval(() => {
        // A failed renewal is not a lost lease: only the database's answer that it moved on is.
        renewCsvImportLease(knex, tenant, run).then((held) => { if (!held) interrupt(); }, () => undefined);
      }, CSV_IMPORT_LEASE_RENEW_MS);
      heartbeat.unref?.();
      try {
        await runImport(knex, tenant, run, lost.signal);
      } catch (error) {
        await releaseCsvImportLease(knex, tenant, run).catch(() => undefined);
        throw error;
      }
    } finally {
      clearInterval(heartbeat);
      options.signal?.removeEventListener('abort', interrupt);
      busy = false;
    }
  });
}
