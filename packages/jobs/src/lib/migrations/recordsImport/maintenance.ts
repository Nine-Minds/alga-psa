import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { RECORDS_IMPORT_RETENTION_DAYS, RECORDS_IMPORT_ROW_RETENTION_DAYS } from '@alga-psa/shared/lib/recordsImport/types';
import { deleteMigrationSourceObject } from '../migrationSourceObjects';
import { recordsImportNamespace, scheduleRecordsImportPreparation, startRecordsImportApply } from './prepare';

const PURGE_ROWS = 2_000;

/**
 * Seconds an unfinished import may go without a sign of life before it counts as lost. A worker stamps the job with every
 * batch, and a busy one whenever it puts a queued import back, so each limit is many times the usual gap.
 */
const LOST_AFTER_SECONDS: Record<string, number> = {
  uploaded: 120,
  converting: 360, // just past the window in which migration_prepare refuses a second claim
  inspecting: 360,
  ready: 60,
  queued: 600,
  applying: 300,
};
/** An import that cannot get to its end within a day is given up. */
const GIVE_UP_SECONDS = 24 * 60 * 60;

// The database clock decides, so two hosts never disagree.
const olderThan = (column: string, seconds: number) => `${column} < now() - interval '${seconds} seconds'`;
const LOST = `(${Object.entries(LOST_AFTER_SECONDS)
  .map(([state, seconds]) => `(state = '${state}' AND ${olderThan('updated_at', seconds)})`).join(' OR ')})`;
const ROWS_EXPIRED = `(records_import_purged_at IS NULL AND ${olderThan('completed_at', RECORDS_IMPORT_ROW_RETENTION_DAYS * 86_400)})`;
const IMPORT_EXPIRED = olderThan('completed_at', RECORDS_IMPORT_RETENTION_DAYS * 86_400);

const jobs = (knex: Knex, tenant: string) => tenantDb(knex, tenant).table('migration_jobs').whereNotNull('records_import');

/**
 * Puts lost imports back in the queue: never queued, lost with their job, or left by a worker that died. Only the caller
 * that wins the update queues the import, and rows that already have an outcome are never applied again.
 */
export async function recoverRecordsImports(knex: Knex, tenant: string, migrationJobId?: string): Promise<number> {
  const lost = () => {
    const query = jobs(knex, tenant).whereRaw(LOST);
    return migrationJobId ? query.where({ migration_job_id: migrationJobId }) : query;
  };
  let recovered = 0;
  const found: any[] = await lost().select('migration_job_id', 'owner_user_id', 'state', 'cancel_requested_at',
    knex.raw(`${olderThan('created_at', GIVE_UP_SECONDS)} AS given_up`));
  for (const job of found) {
    const unprepared = ['uploaded', 'converting', 'inspecting'].includes(job.state);
    const next = job.cancel_requested_at
      ? { state: 'cancelled', completed_at: knex.fn.now() }
      : job.given_up
        ? { state: 'failed', failure_code: 'interrupted', completed_at: knex.fn.now() }
        : unprepared ? { state: 'uploaded' } : { state: 'ready', job_id: null };
    const won = await lost().where({ migration_job_id: job.migration_job_id, state: job.state })
      .update({ ...next, updated_at: knex.fn.now() });
    if (!won) continue;
    recovered += 1;
    logger.warn('[records_import] found a lost import', { tenant, migrationJobId: job.migration_job_id, from: job.state, to: next.state });
    if (next.state === 'uploaded') await scheduleRecordsImportPreparation(tenant, job.migration_job_id, job.owner_user_id);
    if (next.state === 'ready') await startRecordsImportApply(knex, tenant, job.migration_job_id, job.owner_user_id);
  }
  return recovered;
}

/** Deletes what is past its retention: first the rows and the uploaded file, much later the import itself. */
export async function purgeRecordsImports(knex: Knex, tenant: string): Promise<void> {
  const db = tenantDb(knex, tenant);
  const ended: any[] = await jobs(knex, tenant).whereRaw(`(${ROWS_EXPIRED} OR ${IMPORT_EXPIRED})`)
    .select('migration_job_id', 'owner_user_id', 'source_file_ids', knex.raw(`${IMPORT_EXPIRED} AS expired`));
  for (const { migration_job_id: migrationJobId, ...job } of ended) {
    for (;;) {
      const ids = await db.table('migration_staged_records').where({ migration_job_id: migrationJobId })
        .limit(PURGE_ROWS).pluck('migration_staged_record_id');
      if (ids.length === 0) break;
      await db.table('migration_staged_records').whereIn('migration_staged_record_id', ids).delete(); // outcomes go with them
    }
    const files: string[] = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids ?? [];
    await runWithTenant(tenant, async () => {
      for (const fileId of files) await deleteMigrationSourceObject(knex, fileId, job.owner_user_id);
    });
    const own = jobs(knex, tenant).where({ migration_job_id: migrationJobId });
    if (job.expired) {
      await db.table('migration_identity_mappings').where({ namespace: recordsImportNamespace(migrationJobId) }).delete();
      await own.delete();
    } else {
      await own.update({ source_file_ids: JSON.stringify([]), records_import_purged_at: knex.fn.now() });
    }
  }
}

/** Part of the five-minute storage housekeeping that already visits every tenant. */
export async function maintainRecordsImports(knex: Knex, tenant: string): Promise<void> {
  // During a deploy this code can run before its migration.
  if (!await knex.schema.hasColumn('migration_jobs', 'records_import')) return;
  await recoverRecordsImports(knex, tenant);
  await purgeRecordsImports(knex, tenant);
}
