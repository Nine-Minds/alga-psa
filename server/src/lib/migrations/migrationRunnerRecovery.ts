import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { withMigrationApplyLock } from './migrationApplyLock';
import type { MigrationFailureCode } from '@alga-psa/jobs/lib/migrations/migrationFailure';
import { PREPARE_ABANDONED_MS } from '@alga-psa/jobs/lib/migrations/preparationClaim';
import { PULL_ABANDONED_MS } from '@alga-psa/jobs/lib/migrations/pullClaim';

/** Best-effort recovery on read screens; an unavailable apply endpoint must not block reads. */
export async function reconcileMigrationRunnerFailure(knex: Knex, tenant: string, migrationJobId: string): Promise<void> {
  try {
    const db = tenantDb(knex, tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job || !['queued', 'applying'].includes(job.state) || !job.job_id) return;
    const runner = await db.table('jobs').where({ job_id: job.job_id }).first();
    if (!canRecover(job, runner)) return;
    await recoverWithLock(knex, tenant, migrationJobId);
  } catch {
    // Do not leak connection details to the browser or turn optional recovery
    // into a dependency of configuration/results. Apply itself remains strict.
    console.warn('Migration runner reconciliation unavailable; preserving current state.');
  }
}

/**
 * Give up on preparations nothing is coming back for (FR13).
 *
 * A prepare attempt records a reason for every failure it survives, and stamps
 * its claim while it runs. A host killed between the claim and the answer — a
 * deploy, an OOM kill, an evicted pod — records nothing, and nothing re-delivers
 * the job in time to notice: in Enterprise the activity has four hours before
 * its timeout, and once both attempts are spent no delivery comes at all. The
 * row stays where it was, which both migration screens poll indefinitely, so
 * the operator watches a spinner that resolves never.
 *
 * Two states need this, for the same reason and with the same window:
 * `converting` and `inspecting` are both owned by native preparation. A retry
 * can reclaim either stale state and restage under the staging advisory lock. Both stamp `updated_at` while an attempt is
 * alive, so an unstamped row older than {@link PREPARE_ABANDONED_MS} belongs to
 * nobody and becomes a failed job with a reason.
 *
 * A pull needs it for the same reason and gets the same treatment, with its own
 * window: `connecting` and `pulling` are owned by `migration_pull`, which
 * stamps the row every thirty seconds and — unlike preparation — has no stale
 * takeover at all, so a killed runner would otherwise leave the job page
 * spinning on "Copying records…" with no way out but cancelling. A pull that is
 * given up on here keeps its checkpoint and its stored parts, so **Try again**
 * resumes it rather than starting the copy over (FR24).
 *
 * Nothing else is touched: the sources stay (`cleanupMigrationSources` keeps
 * them for a failed job), so a later delivery or a re-upload can still convert
 * them, and a slow attempt that wakes up and finishes still writes its own
 * outcome over this one.
 */
export async function reclaimAbandonedPreparations(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasColumn('migration_jobs', 'failure_code')) return 0;
  const ordinaryOnly = await knex.schema.hasColumn('migration_jobs', 'records_import');
  // One code for both, because it is one step to the operator ("upload the
  // files again"); the stored detail says which half stopped reporting.
  const converting = await failAbandoned(knex, tenant, {
    state: 'converting', detail: 'Preparation stopped reporting before it finished',
  }, ordinaryOnly);
  const inspecting = await failAbandoned(knex, tenant, {
    state: 'inspecting', detail: 'Staging stopped reporting before it finished',
  }, ordinaryOnly);
  // `source_pull_failed` says what the operator needs: try again, and it
  // continues from where it left off.
  const connecting = await failAbandoned(knex, tenant, {
    state: 'connecting',
    detail: 'Connecting to the source stopped reporting before it finished',
    failureCode: 'source_pull_failed',
    abandonedMs: PULL_ABANDONED_MS,
  }, ordinaryOnly);
  const pulling = await failAbandoned(knex, tenant, {
    state: 'pulling',
    detail: 'The pull stopped reporting before it finished',
    failureCode: 'source_pull_failed',
    abandonedMs: PULL_ABANDONED_MS,
  }, ordinaryOnly);
  return converting + inspecting + connecting + pulling;
}

interface AbandonedState {
  state: string;
  detail: string;
  failureCode?: MigrationFailureCode;
  abandonedMs?: number;
}

async function failAbandoned(knex: Knex, tenant: string, abandoned: AbandonedState, ordinaryOnly: boolean): Promise<number> {
  const jobs = tenantDb(knex, tenant).table('migration_jobs').where({ state: abandoned.state });
  // Records imports are put back in the queue instead, by maintainRecordsImports.
  if (ordinaryOnly) jobs.whereNull('records_import');
  return jobs
    .where('updated_at', '<=', new Date(Date.now() - (abandoned.abandonedMs ?? PREPARE_ABANDONED_MS)))
    .update({
      state: 'failed',
      failure_code: (abandoned.failureCode ?? 'preparation_abandoned') satisfies MigrationFailureCode,
      error: abandoned.detail,
      completed_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    });
}

function canRecover(job: { state: string }, runner: { status: string; metadata: any } | undefined): boolean {
  if (!runner || !['failed', 'cancelled'].includes(runner.status)) return false;
  const metadata = typeof runner.metadata === 'string' ? JSON.parse(runner.metadata) : runner.metadata ?? {};
  return job.state !== 'queued' || !['processing', 'running'].includes(metadata.serverExecution?.status);
}

/** Recheck under the direct lock: eligibility may have changed since the pooled read. */
async function recoverWithLock(knex: Knex, tenant: string, migrationJobId: string): Promise<void> {
  await withMigrationApplyLock(knex, tenant, migrationJobId, async (knex) => {
    await knex.transaction(async trx => {
      const db = tenantDb(trx, tenant);
      const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).forUpdate().first();
      if (!job || !['queued', 'applying'].includes(job.state) || !job.job_id) return;
      const runner = await db.table('jobs').where({ job_id: job.job_id }).first();
      if (!canRecover(job, runner)) return;
      const metadata = typeof runner.metadata === 'string' ? JSON.parse(runner.metadata) : runner.metadata ?? {};
      // Before admission, the forwarding subscriber may still be dispatching.
      // For an applying job the lock, not stale runner metadata, proves liveness.
      await db.table('migration_jobs').where({
        migration_job_id: migrationJobId, state: job.state, job_id: job.job_id, queued_at: job.queued_at,
      }).update({
        state: 'failed', preflighted_at: null, completed_at: trx.fn.now(), updated_at: trx.fn.now(),
        // The results panel supplies the localized failure label; retain the
        // runner's diagnostic as the detail rather than inventing a new UI message.
        error: String(metadata.error ?? metadata.serverExecution?.error ?? runner.status),
      });
    });
  });
}
