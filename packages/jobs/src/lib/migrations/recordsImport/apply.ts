import { isActiveInternalMspPrincipal } from '@alga-psa/authorization/ticketRecordAuthorization';
/**
 * Applies a staged records import: the part of `migration_apply` for jobs with a `records_import` profile.
 *
 * Each row is matched, checked and written in one short transaction that also saves its outcome and identity. A row
 * has one outcome for good (the unique key on staged record and attempt holds it to that), so a later delivery
 * starts at the first row without one and nothing is imported twice, whoever delivers it and however often.
 *
 * Community runs this inside the web server, so it stays polite: one import at a time per process, small batches, and
 * a turn for the event loop between them.
 */
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import logger from '@alga-psa/core/logger';
import { getUserWithRoles, tenantDb, withTransaction } from '@alga-psa/db';
import { isPermissionDenied } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import type { RecordsImportDefinition, RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import type {
  RecordsImportFailureCode,
  RecordsImportProfile,
  RecordsImportRowOutcome,
  RecordsImportRowResult,
} from '@alga-psa/shared/lib/recordsImport/types';
import type { IUserWithRoles } from '@alga-psa/types';
import { getJobRunner } from '../../jobRunnerAccessor';
import { isMigrationConnectionInterruption, MigrationApplyInterruptedError } from '../apply/interruption';
import { withMigrationApplyLock } from '../apply/migrationApplyLock';
import { MigrationLedger } from '../apply/MigrationLedger';
import { MIGRATION_APPLY_JOB } from '../migrationJobNames';
import { recordsImportDefinition } from './registry';

/** Rows between two permission checks, progress updates and turns of the event loop. */
export const RECORDS_IMPORT_BATCH_ROWS = 25;
/** How long a busy worker waits before it looks at a queued import again. */
const BUSY_DEFER_MS = 60 * 1000;
const ROW_ATTEMPTS = 3;
/** The only attempt number used, so the ledger's unique key allows one outcome per row. */
const ATTEMPT = 1;

const ROW_FAILED: RecordsImportRowResult['message'] = {
  text: 'This row could not be imported because of an unexpected error.',
  key: 'common:recordsImport.rowFailed',
};

type Counts = Record<RecordsImportRowOutcome, number>;

export interface RecordsImportApplyRequest {
  knex: Knex;
  tenant: string;
  migrationJobId: string;
  runnerJobId: string;
  /** The dispatch this delivery belongs to; an older one finds nothing to do. */
  queuedAt: string;
  userId: string;
  profile: RecordsImportProfile;
  signal?: AbortSignal;
}

/** Problems of the moment, which say nothing about the row: deadlocks, lock waits, a full server. */
function isTransient(error: unknown): boolean {
  const { code, name } = (error ?? {}) as { code?: string; name?: string };
  return name === 'KnexTimeoutError' || (typeof code === 'string' && /^(53|40001|40P01|55P03|EAI_AGAIN)/.test(code));
}

/** The requester as they are now, or why the import may not go on in their name. */
async function authorize(
  knex: Knex,
  tenant: string,
  { userId, profile }: RecordsImportApplyRequest,
  { resource, importAction = 'create' }: RecordsImportDefinition,
): Promise<{ user: IUserWithRoles } | { refused: RecordsImportFailureCode }> {
  const user = await getUserWithRoles(userId, tenant) as IUserWithRoles | null;
  if (!user || !isActiveInternalMspPrincipal(user)) return { refused: 'requester_unavailable' };
  const subject = { ...user, tenant };
  for (const action of new Set([importAction, ...(profile.existing === 'update' ? ['update'] : [])])) {
    if (!await hasPermission(subject, resource, action, knex)) return { refused: 'permission_denied' };
  }
  return { user: subject };
}

class RecordsImportRun {
  private readonly ledger: MigrationLedger;
  private readonly counts: Counts = { created: 0, updated: 0, skipped: 0, failed: 0 };

  /** `knex` is the session that holds the apply lock: losing it stops every write. */
  constructor(
    private readonly knex: Knex,
    private readonly request: RecordsImportApplyRequest,
  ) {
    this.ledger = new MigrationLedger(request.tenant);
  }

  private get db() { return tenantDb(this.knex, this.request.tenant); }

  /**
   * Writes the job's state and its counts together, as long as this delivery is still the one that applies the import.
   * The job comes first and locks its row, so a replaced delivery changes nothing, its counts included.
   */
  private async save(job: Record<string, unknown>, entityState: string): Promise<{ cancel_requested_at: Date | null } | null> {
    const { tenant, migrationJobId, runnerJobId, queuedAt, profile } = this.request;
    return withTransaction(this.knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const [held] = await db.table('migration_jobs')
        .where({ migration_job_id: migrationJobId, job_id: runnerJobId, queued_at: queuedAt, state: 'applying' })
        .update({ ...job, updated_at: trx.fn.now() })
        .returning(['cancel_requested_at']);
      if (!held) return null;
      await db.table('migration_job_entities')
        .where({ migration_job_id: migrationJobId, entity_type: profile.recordType })
        .update({
          state: entityState,
          applied_count: this.counts.created,
          updated_count: this.counts.updated,
          skipped_count: this.counts.skipped,
          failed_count: this.counts.failed,
          updated_at: trx.fn.now(),
        });
      return held;
    });
  }

  async run(): Promise<void> {
    const { migrationJobId, runnerJobId, queuedAt } = this.request;
    const claimed = await this.db.table('migration_jobs')
      .where({ migration_job_id: migrationJobId, queued_at: queuedAt })
      .whereIn('state', ['queued', 'applying'])
      .where((job) => job.whereNull('job_id').orWhere('job_id', runnerJobId))
      .update({
        state: 'applying',
        job_id: runnerJobId,
        // Bound, not now(): Citus refuses a volatile default inside COALESCE on a distributed table.
        started_at: this.knex.raw('coalesce(started_at, ?::timestamptz)', [new Date().toISOString()]),
        updated_at: this.knex.fn.now(),
      });
    if (!claimed) return;
    try {
      await this.applyRows();
    } catch (error) {
      // The host's trouble leaves the job `applying`, to be continued. Anything else would only happen again.
      if (isMigrationConnectionInterruption(error)) throw error;
      if (isTransient(error)) throw new MigrationApplyInterruptedError(undefined, { cause: error });
      await this.finish('failed', 'interrupted');
      throw error;
    }
  }

  private async applyRows(): Promise<void> {
    const { migrationJobId, profile, signal } = this.request;
    const definition = recordsImportDefinition(profile.recordType);
    if (!definition) return this.finish('failed', 'unsupported');
    const settled = await this.db.table('migration_record_outcomes').where({ migration_job_id: migrationJobId })
      .groupBy('action').select('action').count({ count: '*' }) as unknown as Array<{ action: RecordsImportRowOutcome; count: string }>;
    for (const { action, count } of settled) this.counts[action] = Number(count);

    let importer: RecordsImportRowImporter | undefined;
    let last = '';
    for (;;) {
      if (signal?.aborted) throw new MigrationApplyInterruptedError();
      const progress = await this.saveProgress();
      if (!progress) return; // a newer dispatch owns the import
      if (progress.cancelRequested) return this.finish('cancelled');
      const batch = await this.nextRows(last);
      if (batch.length === 0) return this.finish(this.counts.failed > 0 ? 'completed_with_errors' : 'completed');
      const access = await authorize(this.knex, this.request.tenant, this.request, definition);
      if ('refused' in access) return this.finish('failed', access.refused);

      importer ??= await definition.createImporter(this.knex, this.request.tenant, profile.options ?? {});
      for (const staged of batch) {
        if (signal?.aborted) throw new MigrationApplyInterruptedError();
        const result = await this.applyRow(definition, importer, access.user, staged);
        if ('refused' in result) return this.finish('failed', result.refused);
        this.counts[result.outcome] += 1;
        last = staged.package_record_id;
      }
      await nextTurn();
    }
  }

  /** Publishes progress and proves this delivery alive. Null once another one took over. */
  private async saveProgress(): Promise<{ cancelRequested: boolean } | null> {
    const job = await this.save({}, 'applying');
    return job && { cancelRequested: Boolean(job.cancel_requested_at) };
  }

  private async finish(
    state: 'completed' | 'completed_with_errors' | 'failed' | 'cancelled',
    failureCode: RecordsImportFailureCode | null = null,
  ): Promise<void> {
    const { tenant, migrationJobId } = this.request;
    const ended = { state, failure_code: failureCode, completed_at: this.knex.fn.now() };
    if (!await this.save(ended, state === 'completed_with_errors' ? 'completed' : state)) return;
    logger.info('[records_import] ended', { tenant, migrationJobId, state, failureCode, ...this.counts });
  }

  /** The next rows without an outcome, in file order. */
  private async nextRows(after: string): Promise<any[]> {
    return this.db.table('migration_staged_records as staged')
      .leftJoin('migration_record_outcomes as outcome', function () {
        this.on('outcome.tenant', 'staged.tenant').andOn('outcome.migration_staged_record_id', 'staged.migration_staged_record_id');
      })
      .where({ 'staged.migration_job_id': this.request.migrationJobId, 'staged.entity_type': this.request.profile.recordType })
      .where('staged.package_record_id', '>', after)
      .whereNull('outcome.migration_record_outcome_id')
      .orderBy('staged.package_record_id')
      .limit(RECORDS_IMPORT_BATCH_ROWS)
      .select('staged.migration_staged_record_id', 'staged.package_record_id', 'staged.source_record_id', 'staged.namespace', 'staged.payload');
  }

  private async applyRow(
    definition: RecordsImportDefinition,
    importer: RecordsImportRowImporter,
    user: IUserWithRoles,
    staged: any,
  ): Promise<RecordsImportRowResult | { refused: RecordsImportFailureCode }> {
    const { tenant, migrationJobId, profile } = this.request;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await withTransaction(this.knex, async (trx) => {
          // Historical audit tables still derive tenant from a transaction-local GUC.
          await trx.raw("SELECT set_config('app.current_tenant', ?, true)", [tenant]);
          const values = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const result = await importer.importRow({ trx, tenant, user, existing: profile.existing }, values);
          await this.settle(trx, definition, staged, result);
          return result;
        });
      } catch (error) {
        if (this.request.signal?.aborted || isMigrationConnectionInterruption(error)) {
          throw new MigrationApplyInterruptedError(undefined, { cause: error });
        }
        if (isPermissionDenied(error)) {
          // A row can observe a revocation before the next batch check. Stop without settling
          // that row if the requester no longer has permission to run the import.
          const access = await authorize(this.knex, tenant, this.request, definition);
          if ('refused' in access) return access;
        }
        const message = importer.describeError(error);
        if (!message && isTransient(error) && attempt < ROW_ATTEMPTS) {
          await sleep(100 * attempt);
          continue;
        }
        if (!message) {
          // The text may quote SQL and other rows' data, so it is logged here and never stored.
          logger.error('[records_import] row failed', {
            tenant, migrationJobId, row: staged.package_record_id, error: error instanceof Error ? error.message : String(error),
          });
        }
        const result: RecordsImportRowResult = { outcome: 'failed', message: message ?? ROW_FAILED };
        // Everything the row wrote is gone; only its outcome is saved.
        await withTransaction(this.knex, (trx) => this.settle(trx, definition, staged, result));
        return result;
      }
    }
  }

  private async settle(
    trx: Knex.Transaction,
    definition: RecordsImportDefinition,
    staged: any,
    { outcome, message, warnings, recordId }: RecordsImportRowResult,
  ): Promise<void> {
    const entry = {
      migrationJobId: this.request.migrationJobId,
      migrationStagedRecordId: staged.migration_staged_record_id,
      attempt: ATTEMPT,
      action: outcome,
      detail: { message, ...(warnings?.length ? { warnings } : {}) },
    };
    if ((outcome === 'created' || outcome === 'updated') && recordId) {
      await this.ledger.recordCreation(trx, {
        namespace: staged.namespace, entityType: definition.recordType, sourceRecordId: staged.source_record_id,
      }, { ...entry, targetEntityType: definition.targetEntityType, targetEntityId: recordId });
    } else {
      await this.ledger.recordOutcome(trx, entry);
    }
  }
}

let busy = false;

/** Hands the import back for later. Waiting here would hold one of the host's few job slots. */
async function defer({ knex, tenant, migrationJobId, queuedAt, userId }: RecordsImportApplyRequest): Promise<void> {
  const queued = () => tenantDb(knex, tenant).table('migration_jobs')
    .where({ migration_job_id: migrationJobId, queued_at: queuedAt, state: 'queued' });
  if (!await queued().update({ updated_at: knex.fn.now() })) return;
  const runner = await getJobRunner();
  const { jobId } = await runner.scheduleJobAt(MIGRATION_APPLY_JOB, {
    tenantId: tenant, userId, migrationJobId, migrationQueuedAt: queuedAt, metadata: { user_id: userId, migrationJobId },
  }, new Date(Date.now() + BUSY_DEFER_MS));
  await queued().update({ job_id: jobId });
}

export async function applyRecordsImport(request: RecordsImportApplyRequest): Promise<void> {
  if (busy) return defer(request);
  busy = true;
  try {
    const { knex, tenant, migrationJobId, signal } = request;
    await withMigrationApplyLock(knex, tenant, migrationJobId, (session) => new RecordsImportRun(session, request).run(), {
      signal, requireAcquired: Boolean(signal),
    });
  } catch (error) {
    // The job stays `applying`: the runner's retry or the sweep continues it at the first unfinished row.
    if (request.signal?.aborted || isMigrationConnectionInterruption(error)) {
      throw new MigrationApplyInterruptedError('Records import interrupted; it continues at the first unfinished row', { cause: error });
    }
    throw error;
  } finally {
    busy = false;
  }
}
