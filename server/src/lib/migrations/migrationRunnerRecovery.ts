import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { withMigrationApplyLock } from './migrationApplyLock';
import type { MigrationFailureCode } from '@alga-psa/jobs/lib/migrations/migrationFailure';
import { PREPARE_ABANDONED_MS } from '@alga-psa/jobs/lib/migrations/preparationClaim';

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
 * `converting`, and `inspecting` — the hand-off to staging, where a lost
 * delivery can never be re-staged because the trusted validation result
 * travelled in the job payload. Both stamp `updated_at` while an attempt is
 * alive, so an unstamped row older than {@link PREPARE_ABANDONED_MS} belongs to
 * nobody and becomes a failed job with a reason.
 *
 * Nothing else is touched: the sources stay (`cleanupMigrationSources` keeps
 * them for a failed job), so a later delivery or a re-upload can still convert
 * them, and a slow attempt that wakes up and finishes still writes its own
 * outcome over this one.
 */
export async function reclaimAbandonedPreparations(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasColumn('migration_jobs', 'failure_code')) return 0;
  // One code for both, because it is one step to the operator ("upload the
  // files again"); the stored detail says which half stopped reporting.
  const converting = await failAbandoned(knex, tenant, 'converting', 'Preparation stopped reporting before it finished');
  const inspecting = await failAbandoned(knex, tenant, 'inspecting', 'Staging stopped reporting before it finished');
  return converting + inspecting;
}

async function failAbandoned(knex: Knex, tenant: string, state: string, detail: string): Promise<number> {
  return tenantDb(knex, tenant)
    .table('migration_jobs')
    .where({ state })
    .where('updated_at', '<=', new Date(Date.now() - PREPARE_ABANDONED_MS))
    .update({
      state: 'failed',
      failure_code: 'preparation_abandoned' satisfies MigrationFailureCode,
      error: detail,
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
