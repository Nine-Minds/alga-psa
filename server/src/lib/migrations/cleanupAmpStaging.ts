import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { FileStoreModel } from '@alga-psa/storage/models/storage';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { AMP_RETENTION } from '@alga-psa/migration-spec';

/** Failed imports retain verified source bytes for 30 days; a retry after expiry restages the
 * original AMP package. Never touches committed native files or another tenant's staging. */
export async function cleanupAmpStaging(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasTable('migration_staged_attachments')) return 0;
  return tenantDb(knex, tenant).table('migration_staged_attachments').where('expires_at', '<=', knex.fn.now()).delete();
}

/**
 * States in which a job's raw source files have served their purpose: the
 * package exists and is staged, so a retry would restage the package, never
 * re-run the connector.
 */
const PREPARED_STATES = [
  'needs_configuration', 'preflighting', 'ready', 'blocked', 'queued', 'applying',
  'completed', 'completed_with_errors', 'cancelled',
];

/** States where the sources are still the only way to try again. */
const RETRY_FROM_SOURCE_STATES = ['rejected', 'failed'];

/**
 * Remove the uploaded source files of migration jobs that no longer need them
 * (FR14, retention defaults).
 *
 * Two cases, and the difference matters: a job that reached staging keeps only
 * its package, because that is what every later step reads; a job that was
 * refused or failed keeps its sources for `AMP_RETENTION.sourcePackageDays`, so
 * a retry inside that window can start from them rather than asking the
 * operator to upload a six-file export again.
 *
 * The package itself is never deleted here, and the bytes go through the
 * provider and the file store directly rather than `StorageService.deleteFile`:
 * these files were never documents, so they must not publish a document event
 * on the way out either.
 */
export async function cleanupMigrationSources(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasColumn('migration_jobs', 'source_file_ids')) return 0;
  const expiry = new Date(Date.now() - AMP_RETENTION.sourcePackageDays * 24 * 60 * 60 * 1000);
  const jobs = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .whereRaw(`jsonb_array_length(coalesce(source_file_ids, '[]'::jsonb)) > 0`)
    .where((builder) => builder
      .whereIn('state', PREPARED_STATES)
      .orWhere((expired) => expired.whereIn('state', RETRY_FROM_SOURCE_STATES).where('updated_at', '<=', expiry)))
    .select('migration_job_id', 'owner_user_id', 'source_file_id', 'source_file_ids');

  let removed = 0;
  // The file store resolves its tenant from the ambient context, as every
  // storage caller does; the maintenance sweep provides it explicitly.
  await runWithTenant(tenant, async () => {
    for (const job of jobs) {
      const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
      const fileIds = (Array.isArray(raw) ? raw : []).filter(
        (fileId): fileId is string => typeof fileId === 'string' && fileId !== job.source_file_id,
      );
      let allGone = true;
      for (const fileId of fileIds) {
        try {
          const file = await FileStoreModel.findById(knex, fileId);
          if (!file) continue;
          const provider = await StorageProviderFactory.createProvider();
          await provider.delete(file.storage_path);
          await FileStoreModel.softDelete(knex, fileId, job.owner_user_id);
          removed += 1;
        } catch (error) {
          // A file that resists deletion is retried on the next sweep, so the
          // job keeps its list until nothing is left to delete.
          allGone = false;
          console.error('[migrations] could not remove a migration source file', { tenant, fileId, error });
        }
      }
      if (!allGone) continue;
      await tenantDb(knex, tenant)
        .table('migration_jobs')
        .where({ migration_job_id: job.migration_job_id })
        .update({ source_file_ids: JSON.stringify([]) });
    }
  });
  return removed;
}
