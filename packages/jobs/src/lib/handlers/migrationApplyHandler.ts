import { migrationTargetPolicies } from '../migrations/types';
import { RECORDS_FAILED } from '../migrations/tenantImportAdmission';
import { MigrationApplyInterruptedError, isMigrationConnectionInterruption } from '../migrations/apply/interruption';
import type { Job } from 'pg-boss';
import { tenantDb, runWithTenant, getConnection } from '@alga-psa/db';
import { MigrationDomainApplier } from '../migrations/apply/MigrationDomainApplier';
import { MigrationPlanner } from '../migrations/apply/MigrationPlanner';
import { withMigrationApplyLock } from '../migrations/apply/migrationApplyLock';
import { applyRecordsImport } from '../migrations/recordsImport/apply';
import { parseRecordsImportProfile } from '../migrations/recordsImport/registry';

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
 *
 * A records import (a CSV import started from a screen) has no plan to check: it
 * is matched row by row as it is written, in `recordsImport/apply`.
 */
export async function handleMigrationApplyJob(job: Job<MigrationApplyJobData>, options: { signal?: AbortSignal } = {}): Promise<void> {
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

  try {
    await runWithTenant(tenantId, async () => {
      const pool = await getConnection(tenantId);
      const target = await tenantDb(pool, tenantId).table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
      const profile = parseRecordsImportProfile(target);
      if (profile) {
        if (!job.data.migrationQueuedAt) return;
        await applyRecordsImport({
          knex: pool, tenant: tenantId, migrationJobId, userId: target.owner_user_id, profile,
          runnerJobId: job.data.jobServiceId ?? job.id, queuedAt: job.data.migrationQueuedAt, signal: options.signal,
        });
        return;
      }
      await withMigrationApplyLock(pool, tenantId, migrationJobId, async (knex) => {
        // The lock-owning session performs every domain and state write.
        // Only durable registration of pending file uploads uses the pool.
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
        // newer attempt. The apply lock also allows an abandoned applying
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

          const applier = new MigrationDomainApplier(knex, tenantId, options.signal, pool);
          const result = await applier.applyJob(migrationJobId, userId);

          if (result.failed && !result.cancelled && migrationTargetPolicies(migrationJob)?.transfer) {
            throw new Error(`${RECORDS_FAILED} Review failed record outcomes and resume with the same package.`);
          }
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
          if (options.signal && (options.signal.aborted || isMigrationConnectionInterruption(error))) {
            // Keep applying: Temporal will resume the committed identity ledger.
            throw new MigrationApplyInterruptedError('Migration activity interrupted', { cause: error });
          }
          await attempt().update({
            state: 'failed',
            completed_at: knex.fn.now(),
            error: (error as Error).message,
            updated_at: knex.fn.now(),
          });
          throw error;
        }
      }, { signal: options.signal, requireAcquired: Boolean(options.signal) });
    });
  } catch (error) {
    if (options.signal && (options.signal.aborted || isMigrationConnectionInterruption(error))) {
      throw new MigrationApplyInterruptedError('Migration activity interrupted', { cause: error });
    }
    throw error;
  }
}
