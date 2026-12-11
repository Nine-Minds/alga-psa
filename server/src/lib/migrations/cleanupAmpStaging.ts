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
 *
 * A pull's part objects are the same bytes under a different name. A pull only
 * writes `source_file_ids` when it succeeds, so a pull that failed and was
 * never retried or cancelled holds its parts in `pull_progress.storedParts`
 * alone — invisible to the list below and to the abandoned-upload sweep, which
 * walks upload sessions a pull never opens. That is tens of megabytes a feed,
 * so both lists are read and both are cleared.
 */
export async function cleanupMigrationSources(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasColumn('migration_jobs', 'source_file_ids')) return 0;
  const pulls = await knex.schema.hasColumn('migration_jobs', 'pull_progress');
  const expiry = new Date(Date.now() - AMP_RETENTION.sourcePackageDays * 24 * 60 * 60 * 1000);
  const storedParts = `jsonb_array_length(coalesce(pull_progress -> 'storedParts', '[]'::jsonb)) > 0`;
  const jobs = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where((builder) => {
      builder.whereRaw(`jsonb_array_length(coalesce(source_file_ids, '[]'::jsonb)) > 0`);
      if (pulls) builder.orWhereRaw(storedParts);
    })
    .where((builder) => builder
      .whereIn('state', PREPARED_STATES)
      .orWhere((expired) => expired.whereIn('state', RETRY_FROM_SOURCE_STATES).where('updated_at', '<=', expiry)))
    .select('migration_job_id', 'owner_user_id', 'source_file_id', 'source_file_ids',
      ...(pulls ? ['pull_progress'] : []));

  let removed = 0;
  // The file store resolves its tenant from the ambient context, as every
  // storage caller does; the maintenance sweep provides it explicitly.
  await runWithTenant(tenant, async () => {
    for (const job of jobs) {
      const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
      const parts = pullPartFileIds(job.pull_progress);
      const fileIds = [...new Set([...(Array.isArray(raw) ? raw : []), ...parts])].filter(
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
        .update({
          source_file_ids: JSON.stringify([]),
          // Emptied rather than removed: the feed table, the counts and the
          // options the operator reads stay, and only the list of objects that
          // no longer exist goes — which is also what stops a Try again from
          // resuming into parts whose bytes are gone.
          ...(parts.length > 0
            ? { pull_progress: knex.raw(`jsonb_set(pull_progress, '{storedParts}', '[]'::jsonb)`) }
            : {}),
        });
    }
  });
  return removed;
}

/** The part objects a pull stored, whichever way the driver hands jsonb back. */
function pullPartFileIds(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  let progress: unknown = raw;
  if (typeof raw === 'string') {
    try {
      progress = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const stored = (progress as { storedParts?: unknown } | null)?.storedParts;
  if (!Array.isArray(stored)) return [];
  return stored
    .map((part) => (part as { fileId?: unknown })?.fileId)
    .filter((fileId): fileId is string => typeof fileId === 'string');
}

/** Candidate sessions per sweep: an operator abandons a handful, never thousands. */
const ORPHANED_UPLOAD_BATCH = 100;

/**
 * Remove migration source bytes that no migration job ever claimed (FR14).
 *
 * The dialog uploads every selected file first and only then asks for a job, so
 * a refusal from job creation — a ConnectWise set missing a feed, a duplicate
 * MSP Manager export, a permission revoked between the two calls — or a browser
 * closed in between leaves committed bytes nothing refers to. They are not
 * documents, so no document sweep sees them; `cleanupMigrationSources` walks
 * `migration_jobs`, so it cannot see them either; and the completed session is
 * past `expireUploadSessions`, which only touches `active` and `completing`.
 * Six abandoned ConnectWise files are up to 3 GiB of invisible tenant storage.
 *
 * A grace window (`AMP_RETENTION.abandonedPackageHours`) keeps the sweep away
 * from an upload whose job is still being created: the first of six files
 * completes well before the sixth, and the job row appears after that.
 * Clearing `file_id` is both the deletion's marker and the truth afterwards —
 * a repeated complete then reports the file as no longer available instead of
 * handing back an id whose bytes are gone.
 */
export async function cleanupOrphanedMigrationUploads(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasColumn('document_upload_sessions', 'purpose')) return 0;
  const expiry = new Date(Date.now() - AMP_RETENTION.abandonedPackageHours * 60 * 60 * 1000);
  const candidates = await tenantDb(knex, tenant)
    .table('document_upload_sessions')
    .where({ purpose: 'migration-source', status: 'completed' })
    .whereNotNull('file_id')
    .where('updated_at', '<=', expiry)
    .orderBy('updated_at')
    .limit(ORPHANED_UPLOAD_BATCH)
    .select('session_id', 'file_id', 'uploaded_by');
  if (candidates.length === 0) return 0;

  // Which of those files a job speaks for. Read in one query over this tenant's
  // own jobs rather than as a correlated subquery: both tables are distributed,
  // and the set of jobs that still name sources is small.
  const fileIds = candidates.map((session) => String(session.file_id));
  const jobs = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where((builder) => builder
      .whereIn('source_file_id', fileIds)
      .orWhereRaw(`jsonb_array_length(coalesce(source_file_ids, '[]'::jsonb)) > 0`))
    .select('source_file_id', 'source_file_ids');
  const claimed = new Set<string>();
  for (const job of jobs) {
    if (job.source_file_id) claimed.add(String(job.source_file_id));
    const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
    for (const fileId of Array.isArray(raw) ? raw : []) {
      if (typeof fileId === 'string') claimed.add(fileId);
    }
  }

  let removed = 0;
  await runWithTenant(tenant, async () => {
    for (const session of candidates) {
      const fileId = String(session.file_id);
      if (claimed.has(fileId)) continue;
      try {
        const file = await FileStoreModel.findById(knex, fileId);
        if (file) {
          const provider = await StorageProviderFactory.createProvider();
          await provider.delete(file.storage_path);
          await FileStoreModel.softDelete(knex, fileId, String(session.uploaded_by));
          removed += 1;
        }
        await tenantDb(knex, tenant)
          .table('document_upload_sessions')
          .where({ session_id: session.session_id })
          .update({ file_id: null, updated_at: new Date() });
      } catch (error) {
        // Retried on the next sweep: the session keeps its file id until the
        // bytes are actually gone.
        console.error('[migrations] could not remove an abandoned migration upload', { tenant, fileId, error });
      }
    }
  });
  return removed;
}
