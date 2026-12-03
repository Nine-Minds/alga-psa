import type { Job } from 'pg-boss';
import { tenantDb } from '@alga-psa/db';
import { runWithTenant } from '@/lib/db';
import { getConnection } from '@/lib/db/db';
import { MigrationDomainApplier } from '@/lib/migrations/appliers/MigrationDomainApplier';
import { MigrationPlanner } from '@/lib/migrations/MigrationPlanner';
import { withMigrationApplyLock } from '@/lib/migrations/migrationApplyLock';

export interface MigrationApplyJobData extends Record<string, unknown> {
  tenantId: string;
  userId: string;
  migrationJobId: string;
  jobServiceId?: string;
  migrationQueuedAt?: string;
}

/**
 * Background application of a staged migration job.
 *
 * Order of operations: claim this attempt, re-preflight (a stale plan never
 * applies against a moved target), run the dependency-ordered appliers with
 * per-batch transactions and cancellation checkpoints, then record the
 * truthful terminal state. Every mutation-outcome-identity write happens
 * inside MigrationDomainApplier's batch transactions; this handler only
 * transitions job state.
 */
export async function handleMigrationApplyJob(job: Job<MigrationApplyJobData>): Promise<void> {
  const { tenantId, userId, migrationJobId } = job.data;
  if (!tenantId) {
    throw new Error('tenantId is required in job payload');
  }
  if (!migrationJobId) {
    throw new Error('migrationJobId is required in job payload');
  }
  if (!userId) {
    throw new Error('userId is required in job payload');
  }

  await runWithTenant(tenantId, async () => {
    const knex = await getConnection(tenantId);
    await withMigrationApplyLock(knex, tenantId, migrationJobId, async () => {
      // Job workers do not have request middleware to seed RLS context. Set
      // both GUCs on the tenant connection before any migration query; domain
      // applier transactions remain bounded per record/batch.
      await knex.raw('select set_config(?, ?, false)', ['app.current_tenant', tenantId]);
      await knex.raw('select set_config(?, ?, false)', ['app.current_user', userId]);
      const db = tenantDb(knex, tenantId);

      const migrationJob = await db
        .table('migration_jobs')
        .where({ migration_job_id: migrationJobId })
        .first();
      if (!migrationJob) {
        throw new Error(`Migration job ${migrationJobId} was not found for tenant ${tenantId}`);
      }
      const runnerJobId = job.data.jobServiceId ?? job.id;
      const queuedAt = job.data.migrationQueuedAt ?? migrationJob.queued_at;
      // Claim before preflight so duplicate or late deliveries cannot apply a
      // newer attempt. The session lock also allows an abandoned applying
      // attempt to resume safely. Legacy payloads require a linked runner ID.
      if (!job.data.migrationQueuedAt && migrationJob.job_id !== runnerJobId) return;
      const claim = await db.table('migration_jobs').where({
        migration_job_id: migrationJobId, queued_at: queuedAt,
      }).whereIn('state', ['queued', 'applying'])
        .where(builder => builder.whereNull('job_id').orWhere('job_id', runnerJobId)).update({
        state: 'applying', job_id: runnerJobId, started_at: migrationJob.started_at ?? knex.fn.now(), updated_at: knex.fn.now(),
      });
      if (!claim) return;
      const attempt = () => db.table('migration_jobs').where({
        migration_job_id: migrationJobId, job_id: runnerJobId, queued_at: queuedAt, state: 'applying',
      });

      try {
        // A stale plan never applies: preflight re-runs immediately before apply.
        const planner = new MigrationPlanner(knex, tenantId);
        const preflight = await planner.preflight(migrationJobId, { applying: true });
        if (preflight.state === 'blocked') {
          await attempt().update({
            state: 'blocked',
            error: 'Preflight re-check before apply found blocking issues; nothing was applied.',
            updated_at: knex.fn.now(),
          });
          return;
        }

        const stillOwned = await attempt().update({ updated_at: knex.fn.now() });
        if (!stillOwned) return;
        // Progress counters describe the current run; reset before applying.
        await db
          .table('migration_job_entities')
          .where({ migration_job_id: migrationJobId })
          .update({ state: 'pending', applied_count: 0, skipped_count: 0, failed_count: 0 });

        const applier = new MigrationDomainApplier(knex, tenantId);
        const result = await applier.applyJob(migrationJobId, userId);

        const terminalState = result.cancelled
          ? 'cancelled'
          : result.failed > 0
            ? 'completed_with_errors'
            : 'completed';

        await attempt().update({
          state: terminalState,
          completed_at: knex.fn.now(),
          error: null,
          updated_at: knex.fn.now(),
        });
      } catch (error) {
        await attempt().update({
          state: 'failed',
          completed_at: knex.fn.now(),
          error: (error as Error).message,
          updated_at: knex.fn.now(),
        });
        throw error;
      }
    });
  });
}
