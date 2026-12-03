import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { withMigrationApplyLock } from './migrationApplyLock';

/** Recover terminal runners only when no migration handler owns the apply lock. */
export async function reconcileMigrationRunnerFailure(knex: Knex, tenant: string, migrationJobId: string): Promise<void> {
  await withMigrationApplyLock(knex, tenant, migrationJobId, async (knex) => {
    await knex.transaction(async trx => {
      const db = tenantDb(trx, tenant);
      const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).forUpdate().first();
      if (!job || !['queued', 'applying'].includes(job.state) || !job.job_id) return;
      const runner = await db.table('jobs').where({ job_id: job.job_id }).first();
      if (!runner || !['failed', 'cancelled'].includes(runner.status)) return;
      const metadata = typeof runner.metadata === 'string' ? JSON.parse(runner.metadata) : runner.metadata ?? {};
      // Before admission, the forwarding subscriber may still be dispatching.
      // For an applying job the lock, not stale runner metadata, proves liveness.
      if (job.state === 'queued' && ['processing', 'running'].includes(metadata.serverExecution?.status)) return;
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
