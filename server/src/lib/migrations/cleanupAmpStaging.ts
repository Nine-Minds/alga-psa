import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import {
  deleteMigrationSourceObject,
  listMigrationPullPartObjects,
} from '@alga-psa/jobs/lib/migrations/migrationSourceObjects';
import { WHOLE_TENANT_ENTITY, isTenantImportJob } from '@alga-psa/jobs/lib/migrations/types';
import { AMP_RETENTION } from '@alga-psa/migration-spec';

/** Failed imports retain verified source bytes for 30 days; a retry after expiry restages the
 * original AMP package. Never touches committed native files or another tenant's staging. */
export async function cleanupAmpStaging(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasTable('migration_staged_attachments')) return 0;
  // A tenant admin's import that stopped holds the tenant until it is resumed, and it
  // resumes from these bytes: they stay for as long as it does.
  if (await tenantDb(knex, tenant).table('tenants').where({ suspended_reason: 'amp_tenant_import' }).first('tenant')) return 0;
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

/** The refusal a whole-tenant AMP upload is answered with: it is handed to an
 * authorized installation instead of imported into the receiving tenant. */
const TRANSFER_HANDOFF_FAILURE = 'transfer_handoff';

/**
 * A pull parked at its review step, with nobody coming back to it.
 *
 * Nothing is running there and nothing downstream reads what it holds: a review
 * is reached either before a part was ever stored, or after a Try again that
 * could not resume dropped the parts it could not use — and that is the leak,
 * because the row then names no object while the objects are still in storage.
 * Given the same window a failure gets, so an operator who returns inside it
 * still finds the counts and can start the copy.
 */
const ABANDONED_PULL_STATES = ['pull_review'];

/**
 * A whole-tenant archive goes once its import is over or was given up on. `completed`
 * needs it no longer, and one that stopped halfway resumes from its staged records.
 */
const FINISHED_ARCHIVE_STATES = ['transfer_review', 'blocked', 'rejected', 'failed', 'cancelled', 'completed'];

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
 * The package itself is never deleted here, and the bytes go out through
 * `deleteMigrationSourceObject` — the provider and the file store, never
 * `StorageService.deleteFile`: these files were never documents, so they must
 * not publish a document event on the way out either. A cancelled pull removes
 * its parts through that same function, so the two cannot drift.
 *
 * A pull's part objects are the same bytes under a different name. A pull only
 * writes `source_file_ids` when it succeeds, so a pull that failed and was
 * never retried or cancelled holds its parts in `pull_progress.storedParts`
 * alone — invisible to the list below and to the abandoned-upload sweep, which
 * walks upload sessions a pull never opens. That is tens of megabytes a feed,
 * so both lists are read and both are cleared.
 *
 * And a row can stop naming objects that are still there: a cancel that landed
 * before the attempt had a sink to discard, a Try again that dropped a resume
 * it could not trust. The attempt that follows either of those removes those
 * objects itself, by the file-store metadata that ties them to the job, so this
 * is only the backstop for the pull that never got another attempt — and it
 * reads that same metadata, because the row no longer says anything.
 */
export async function cleanupMigrationSources(knex: Knex, tenant: string): Promise<number> {
  if (!await knex.schema.hasColumn('migration_jobs', 'source_file_ids')) return 0;
  const pulls = await knex.schema.hasColumn('migration_jobs', 'pull_progress');
  const recordsImports = await knex.schema.hasColumn('migration_jobs', 'records_import');
  const handoffs = await knex.schema.hasColumn('migration_jobs', 'failure_code');
  const expiry = new Date(Date.now() - AMP_RETENTION.sourcePackageDays * 24 * 60 * 60 * 1000);
  const storedParts = `jsonb_array_length(coalesce(pull_progress -> 'storedParts', '[]'::jsonb)) > 0`;
  const ordinary = tenantDb(knex, tenant).table('migration_jobs');
  // A records import keeps its file for 7 days after it ended; purgeRecordsImports deletes it.
  if (recordsImports) ordinary.whereNull('records_import');
  const jobs = await ordinary
    .where((builder) => {
      builder.whereRaw(`jsonb_array_length(coalesce(source_file_ids, '[]'::jsonb)) > 0`);
      // A handoff row may already have had its upload parts swept and still
      // hold the archive itself, so it is reached by the package alone.
      if (handoffs) {
        builder.orWhere((handoff) => handoff
          .where((archive) => archive.where('failure_code', TRANSFER_HANDOFF_FAILURE)
            .orWhere({ source_type: 'amp', entity_type: WHOLE_TENANT_ENTITY }))
          .whereNotNull('source_file_id'));
      }
      if (pulls) builder.orWhereRaw(storedParts);
      // A pull whose row names nothing at all, left alone for the whole
      // retention window: either it has nothing (the ordinary case, and asking
      // storage costs one tenant-local read) or it is one of the rows that
      // stopped naming objects it still holds, which nothing else will ever
      // look at again. The window is what keeps this off every pull on every
      // sweep — a row somebody is still working on is not stale.
      if (pulls) {
        builder.orWhere((stale) => stale
          .whereRaw(`pull_progress is not null and not (${storedParts})`)
          .where('updated_at', '<=', expiry));
      }
    })
    .where((builder) => builder
      .whereIn('state', PREPARED_STATES)
      .orWhere((expired) => expired
        .whereIn('state', pulls ? [...RETRY_FROM_SOURCE_STATES, ...ABANDONED_PULL_STATES] : RETRY_FROM_SOURCE_STATES)
        .where('updated_at', '<=', expiry))
      .orWhere((archive) => archive
        .where({ source_type: 'amp', entity_type: WHOLE_TENANT_ENTITY })
        .whereIn('state', FINISHED_ARCHIVE_STATES)
        .where('updated_at', '<=', expiry)))
    .select('migration_job_id', 'owner_user_id', 'source_file_id', 'source_file_ids',
      ...(handoffs ? ['failure_code', 'state', 'source_type', 'entity_type', 'updated_at'] : []), ...(pulls ? ['pull_progress'] : []));

  let removed = 0;
  // The file store resolves its tenant from the ambient context, as every
  // storage caller does; the maintenance sweep provides it explicitly.
  await runWithTenant(tenant, async () => {
    for (const job of jobs) {
      const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
      const parts = pullPartFileIds(job.pull_progress);
      // Part objects an interrupted attempt stored without recording them are
      // reachable only through their metadata; swept here so the bytes of a
      // pull that was killed mid-part are not kept for ever.
      const orphans = parts.length > 0 || job.pull_progress
        ? (await listMigrationPullPartObjects(knex, tenant, job.migration_job_id).catch(() => []))
          .map((object) => object.fileId)
        : [];
      // The package of an ordinary job is what every later step reads, so it
      // survives this sweep. A refused whole-tenant handoff is the exception:
      // its package is an archive of somebody's entire book of business that no
      // retry can ever use — the authorized installation path reads an operator
      // -supplied package, never this row — so once the window closes the
      // archive goes out with the rest of the sources.
      const expiredArchive = isTenantImportJob(job) && FINISHED_ARCHIVE_STATES.includes(job.state) && new Date(job.updated_at) <= expiry;
      // Until then the archive is what the review, the start of the import and a recheck read.
      if (isTenantImportJob(job) && !expiredArchive) continue;
      const handoff = (expiredArchive || job.failure_code === TRANSFER_HANDOFF_FAILURE) && typeof job.source_file_id === 'string'
        ? job.source_file_id as string
        : null;
      const fileIds = [...new Set([...(Array.isArray(raw) ? raw : []), ...parts, ...orphans, ...(handoff ? [handoff] : [])])].filter(
        (fileId): fileId is string => typeof fileId === 'string' && (fileId === handoff || fileId !== job.source_file_id),
      );
      // A sweep that deletes nothing rewrites nothing: the row's lists are
      // already true, and the stale pulls this reaches on every sweep from now
      // on must not each be a write of their own.
      if (fileIds.length === 0) continue;
      let allGone = true;
      for (const fileId of fileIds) {
        try {
          if (await deleteMigrationSourceObject(knex, fileId, job.owner_user_id)) removed += 1;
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
          // The handoff archive is gone, so the row must stop naming it: the
          // audited download route reads this column to decide what it serves.
          ...(handoff ? { source_file_id: null } : {}),
          // Emptied rather than removed: the feed table, the counts and the
          // options the operator reads stay, and only the list of objects that
          // no longer exist goes.
          //
          // The checkpoint goes with it, in the same update. The two are one
          // fact — a position past part four is a claim to hold parts one to
          // four — so clearing the parts and leaving the checkpoint would state
          // a resume into bytes this sweep has just deleted, and the Try again
          // that followed would import a fraction of the source and call it
          // done.
          ...(parts.length > 0
            ? {
              pull_progress: knex.raw(
                `jsonb_set(jsonb_set(pull_progress, '{storedParts}', '[]'::jsonb), '{checkpoint}', 'null'::jsonb)`,
              ),
            }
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
 * The CSV of a records import is left behind the same way, when its import was
 * refused or never started, and is swept by the same rule.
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
    .whereIn('purpose', ['migration-source', 'records-import'])
    .where({ status: 'completed' })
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
        // The same delete as every other migration-owned object: no document
        // event for bytes no document ever referred to.
        if (await deleteMigrationSourceObject(knex, fileId, String(session.uploaded_by))) removed += 1;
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
