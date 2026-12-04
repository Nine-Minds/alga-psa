import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { withMigrationApplyLock } from './migrationApplyLock';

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
