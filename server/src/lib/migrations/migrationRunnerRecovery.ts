import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Reconcile only dispatches which never acquired the migration handler claim. */
export async function reconcileMigrationRunnerFailure(knex: Knex, tenant: string, migrationJobId: string): Promise<void> {
  await knex.transaction(async trx => {
    const db = tenantDb(trx, tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).forUpdate().first();
    if (!job || job.state !== 'queued' || !job.job_id) return;
    const runner = await db.table('jobs').where({ job_id: job.job_id }).first();
    if (!runner || !['failed', 'cancelled'].includes(runner.status)) return;
    const metadata = typeof runner.metadata === 'string' ? JSON.parse(runner.metadata) : runner.metadata ?? {};
    // A failed workflow can coexist with a handler still running after a
    // forwarding timeout. Never release that handler's claim for a retry.
    if (['processing', 'running'].includes(metadata.serverExecution?.status)) return;
    await db.table('migration_jobs').where({
      migration_job_id: migrationJobId, state: 'queued', job_id: job.job_id, queued_at: job.queued_at,
    }).update({
      state: 'failed', preflighted_at: null, completed_at: trx.fn.now(), updated_at: trx.fn.now(),
      // The results panel supplies the localized failure label; retain the
      // runner's diagnostic as the detail rather than inventing a new UI message.
      error: String(metadata.error ?? metadata.serverExecution?.error ?? runner.status),
    });
  });
}
