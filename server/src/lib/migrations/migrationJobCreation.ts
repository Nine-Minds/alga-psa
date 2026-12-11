/**
 * Creating a migration job from files that are already in object storage.
 *
 * The browser uploads each source file through the chunked upload-session API
 * (purpose `migration-source`) and then names the resulting file ids here. This
 * module turns that list into a `migration_jobs` row and nothing else: no bytes
 * are read, no package is built, no connector runs. Preparation is the
 * `migration_prepare` job's work.
 *
 * Two things are checked before a row is written, and both are tenant-scoped:
 * every file id must be a completed migration-source upload in the caller's
 * tenant, and the resulting set of names must satisfy the same file-set rules
 * the single-request routes apply (known basenames, no duplicates, none
 * missing).
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { UPLOAD_SESSION_TABLE } from '@alga-psa/documents/lib/documentUploadSessions';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';
import { initializeJobRunner } from '@/lib/jobs/initializeJobRunner';
import { validateConnectWiseFiles } from '@alga-psa/jobs/lib/migrations/connectWiseUpload';
import { validateSnipeItFiles } from '@alga-psa/jobs/lib/migrations/snipeItUpload';
import { MAX_CONVERTIBLE_SOURCE_BYTES } from '@alga-psa/jobs/lib/migrations/conversionThresholds';
import { MIGRATION_PREPARE_JOB } from '@alga-psa/jobs/lib/migrations/migrationJobNames';
import {
  MspManagerUploadError,
  mspManagerImportNamespace,
  validateMspManagerFiles,
  type FeedUpload,
} from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  MIGRATION_SPREADSHEET_ENTITY_TYPES,
  isMigrationSourceType,
  type MigrationSourceType,
} from './types';

export interface CreateMigrationJobInput {
  /** File ids from completed migration-source uploads. */
  fileIds: unknown;
  sourceType: unknown;
  /** Source-account namespace key; only meaningful for a source export. */
  sourceAccountKey: unknown;
  /** Required for `generic`: what the spreadsheet's rows are. */
  entityType: unknown;
}

export interface CreatedMigrationJob {
  migrationJobId: string;
  state: 'uploaded';
}

/** One uploaded source file, as the database knows it. */
interface SourceFile extends FeedUpload {
  fileId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The display name a job carries before its package exists. */
const SOURCE_DISPLAY_NAMES: Record<MigrationSourceType, string | null> = {
  amp: null,
  generic: null,
  'mspmanager-odata': 'MSP-Manager',
  'connectwise-psa-csv': 'ConnectWise-PSA',
  snipeit: 'Snipe-IT',
};

/**
 * The uploaded files behind these ids, in the order they were given. Throws
 * `AMP_SOURCE_FILES_UNKNOWN` naming the ids that are not a completed
 * migration-source upload in this tenant — which is also the answer for an id
 * that belongs to someone else, since the lookup never leaves the tenant.
 */
export async function resolveMigrationSourceFiles(
  knex: Knex,
  tenant: string,
  fileIds: string[],
): Promise<SourceFile[]> {
  const rows = await tenantDb(knex, tenant)
    .table(UPLOAD_SESSION_TABLE)
    .whereIn('file_id', fileIds)
    .andWhere({ purpose: 'migration-source', status: 'completed' })
    .select('file_id', 'file_name', 'declared_size');
  const byId = new Map<string, SourceFile>(rows.map((row) => [
    row.file_id,
    { fileId: row.file_id, name: row.file_name, size: Number(row.declared_size) },
  ]));
  const unknown = fileIds.filter((fileId) => !byId.has(fileId));
  if (unknown.length > 0) {
    throw new MspManagerUploadError('AMP_SOURCE_FILES_UNKNOWN', unknown.slice(0, 12));
  }
  return fileIds.map((fileId) => byId.get(fileId)!);
}

function requireFileIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 16) {
    throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  }
  const ids = input.map((value) => (typeof value === 'string' && UUID_RE.test(value) ? value : null));
  if (ids.some((value) => value === null)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  if (new Set(ids).size !== ids.length) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  return ids as string[];
}

/**
 * The file-set rules for this source.
 *
 * Each file was already bounded by the storage upload limit when its session
 * was created. What that limit does not bound is conversion, which holds its
 * rows in memory: a selection the converter could not finish is refused here
 * with its own code, so the operator reads a size reason rather than watching
 * the job fail with `memory_limit` a quarter of an hour later. An `.amp`
 * package is not converted and keeps the storage limit alone.
 */
function validateFileSet(sourceType: MigrationSourceType, files: SourceFile[], entityType: unknown): void {
  if (sourceType !== 'amp') {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > MAX_CONVERTIBLE_SOURCE_BYTES) throw new MspManagerUploadError('AMP_CONVERSION_SIZE_EXCEEDED');
  }
  // The connectors' own file-set rules carry no combined cap: each file was
  // bounded on upload, and the conversion bound above is the one that matters.
  const bounds = { maxTotalBytes: null } as const;
  if (sourceType === 'connectwise-psa-csv') {
    validateConnectWiseFiles(files.map(({ name, size }) => ({ name, size })), bounds);
    return;
  }
  if (sourceType === 'mspmanager-odata') {
    validateMspManagerFiles(files.map(({ name, size }) => ({ name, size })), bounds);
    return;
  }
  if (sourceType === 'snipeit') {
    validateSnipeItFiles(files.map(({ name, size }) => ({ name, size })), bounds);
    return;
  }
  if (files.length !== 1) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  const name = files[0].name.toLowerCase();
  if (sourceType === 'amp') {
    if (!name.endsWith('.amp')) throw new MspManagerUploadError('AMP_NOT_SQLITE');
    return;
  }
  if (!/\.(csv|xlsx)$/.test(name)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  if (!(MIGRATION_SPREADSHEET_ENTITY_TYPES as readonly unknown[]).includes(entityType)) {
    throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  }
}

export async function createMigrationJob(
  knex: Knex,
  tenant: string,
  userId: string,
  input: CreateMigrationJobInput,
): Promise<CreatedMigrationJob> {
  if (!isMigrationSourceType(input.sourceType)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  const sourceType = input.sourceType;
  const fileIds = requireFileIds(input.fileIds);
  const files = await resolveMigrationSourceFiles(knex, tenant, fileIds);
  validateFileSet(sourceType, files, input.entityType);

  const sourceExport =
    sourceType === 'mspmanager-odata' ||
    sourceType === 'connectwise-psa-csv' ||
    sourceType === 'snipeit';
  // Validated here rather than at conversion time, so an unusable account key is
  // refused while the operator is still looking at the dialog. Throws
  // AMP_MSP_ACCOUNT_INVALID.
  const accountKey = sourceExport
    ? (typeof input.sourceAccountKey === 'string' && input.sourceAccountKey.trim().length > 0
        ? input.sourceAccountKey.trim()
        : 'default')
    : null;
  if (accountKey !== null) mspManagerImportNamespace(tenant, accountKey);

  // The runner must be the edition-aware one that also registers the handler:
  // a job scheduled through the legacy pg-boss service in an Enterprise
  // deployment is consumed by nothing.
  await initializeJobRunner();
  const runner = await getJobRunner();

  const [inserted] = await tenantDb(knex, tenant).table('migration_jobs').insert({
    tenant,
    owner_user_id: userId,
    source_file_ids: JSON.stringify(files.map((file) => file.fileId)),
    // An .amp package is its own source artifact; everything else gets one once
    // the connector has produced it.
    source_file_id: sourceType === 'amp' ? files[0].fileId : null,
    source_file_name: SOURCE_DISPLAY_NAMES[sourceType] ?? files[0].name,
    source_type: sourceType,
    source_account_key: accountKey,
    entity_type: sourceType === 'generic' ? (input.entityType as string) : null,
    state: 'uploaded',
  }).returning('migration_job_id');
  const migrationJobId = inserted.migration_job_id ?? inserted;

  // Preparation is the background job's work (FR8). A scheduling failure is
  // reported rather than swallowed: the row exists, so the operator would
  // otherwise watch an `uploaded` job that nothing will ever convert.
  try {
    await runner.scheduleJob(MIGRATION_PREPARE_JOB, {
      tenantId: tenant,
      userId,
      migrationJobId,
      metadata: { user_id: userId, migrationJobId },
    });
  } catch (error) {
    logger.error('[migrations] could not schedule preparation', { tenant, migrationJobId, error });
    await tenantDb(knex, tenant).table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'uploaded' })
      .update({ state: 'failed', failure_code: 'scheduling_failed', error: 'Preparation could not be scheduled', updated_at: knex.fn.now() });
    throw error;
  }

  return { migrationJobId, state: 'uploaded' };
}
