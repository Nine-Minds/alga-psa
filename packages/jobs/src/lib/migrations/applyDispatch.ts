import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IJobRunner } from '../jobs/interfaces';
import { getJobRunner } from '../jobRunnerAccessor';
import { MIGRATION_APPLY_JOB } from './migrationJobNames';
import { isTenantImportJob } from './types';

export interface MigrationApplyDispatch {
  migrationJobId: string;
  /** The apply runs as this user. */
  userId: string;
  /** Price books only: the preview the operator approved. */
  reviewedFingerprint?: string;
  /** Throws when no runner is available. */
  getRunner?: () => Promise<Pick<IJobRunner, 'scheduleJob'>>;
}

/** The tenant is held for a full import, and every other job the runner is given is skipped. */
export class TenantImportActiveError extends Error {
  constructor() {
    super('TENANT_IMPORT_ACTIVE');
    this.name = 'TenantImportActiveError';
  }
}

/** The database clock as text, microseconds intact, to write and later compare as a token.
 * Citus refuses a cast in RETURNING on a distributed table, so it is read first. */
export async function databaseTimestampToken(knex: Knex): Promise<string> {
  const result = await knex.raw('select now()::text as token');
  return result.rows[0].token as string;
}

/**
 * Puts a `ready` job in the queue of the edition's own runner. Used by the Migrations screen, where a person
 * starts the apply, and by the worker, which starts it for a records import.
 */
export async function dispatchMigrationApply(
  knex: Knex,
  tenant: string,
  { migrationJobId, userId, reviewedFingerprint, getRunner = getJobRunner }: MigrationApplyDispatch,
): Promise<{ jobId: string }> {
  const db = tenantDb(knex, tenant);

  // Reserve dispatch before enqueueing. A fast worker may begin before
  // scheduleJob resolves, so dispatch completion must never write `queued`
  // over a newer worker or cancellation state. Keep the exact database
  // `queued_at` timestamp (microsecond precision) as this attempt's compare-
  // and-swap token so a slow or failing dispatch cannot overwrite a newer
  // reservation or a concurrent cancellation.
  const reservedQueuedAt = await databaseTimestampToken(knex);
  const reserved = await knex.transaction(async (trx): Promise<unknown[]> => {
    const own = tenantDb(trx, tenant);
    const job = await own.table('migration_jobs').where({ migration_job_id: migrationJobId }).first('source_type', 'entity_type', 'created_target');
    if (job && !isTenantImportJob(job)) {
      // The shared lock orders this against a hold that is starting: either it is seen here, or it finds this job queued and frees it.
      const target = await own.table('tenants').forShare().first('suspended_reason');
      if (target?.suspended_reason === 'amp_tenant_import') throw new TenantImportActiveError();
    }
    const reservation = own.table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'ready' })
      .whereNull('job_id')
      .whereNull('cancel_requested_at');
    if (reviewedFingerprint !== undefined) reservation.where({ reviewed_preview_fingerprint: reviewedFingerprint });
    return reservation
      .update({ state: 'queued', queued_at: reservedQueuedAt, started_at: null, completed_at: null, error: null, updated_at: trx.fn.now() })
      .returning('migration_job_id');
  });
  if (reserved.length === 0) throw new Error('The migration job changed while dispatch was starting. Check its saved status before retrying.');

  const markDispatchFailure = async (errorMessage: string): Promise<void> => {
    const failed = await db.table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'queued', queued_at: reservedQueuedAt })
      .whereNull('job_id')
      .whereNull('cancel_requested_at')
      .update({
        state: 'failed',
        error: errorMessage,
        updated_at: knex.fn.now(),
      });
    if (Number(failed) === 0) {
      // Preserve a concurrent cancellation requested on this exact reservation
      // instead of overwriting it with `failed` or leaving it stuck `queued`.
      await db.table('migration_jobs')
        .where({ migration_job_id: migrationJobId, state: 'queued', queued_at: reservedQueuedAt })
        .whereNull('job_id')
        .whereNotNull('cancel_requested_at')
        .update({
          state: 'cancelled',
          updated_at: knex.fn.now(),
        });
    }
  };

  // AMP apply must use the same edition-aware runner that registers its worker
  // handler. The legacy JobService always enqueues through pg-boss, which can
  // be consumed by an unrelated CE worker in an enterprise deployment.
  let jobId: string | undefined;
  try {
    const runner = await getRunner();
    ({ jobId } = await runner.scheduleJob(MIGRATION_APPLY_JOB, {
      tenantId: tenant,
      metadata: { user_id: userId, migrationJobId },
      migrationJobId,
      migrationQueuedAt: reservedQueuedAt,
      userId,
    }));
  } catch (error) {
    await markDispatchFailure((error as Error).message);
    throw error;
  }
  if (!jobId) {
    await markDispatchFailure('Migration job scheduling completed without returning a job id.');
    throw new Error('Migration job scheduling completed without returning a job id.');
  }

  const recorded = await db.table('migration_jobs')
    .where({ migration_job_id: migrationJobId, queued_at: reservedQueuedAt })
    .whereNull('job_id')
    .update({
      job_id: jobId,
      updated_at: knex.fn.now(),
    });
  if (Number(recorded) === 0) {
    const current = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!current || !current.job_id) throw new Error('The migration job was scheduled but its runner ID could not be recorded. Check its saved status before retrying.');
  }

  return { jobId };
}
