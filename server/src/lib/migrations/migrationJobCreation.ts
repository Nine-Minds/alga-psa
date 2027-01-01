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
import { validateHaloPsaFiles } from '@alga-psa/jobs/lib/migrations/haloPsaUpload';
import { SNIPEIT_EXPORT_FILES, validateSnipeItFiles } from '@alga-psa/jobs/lib/migrations/snipeItUpload';
import { isHeldForTenantImport, TenantImportActiveError, unlessHeld } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { MIGRATION_PREPARE_JOB, MIGRATION_PULL_JOB } from '@alga-psa/jobs/lib/migrations/migrationJobNames';
import { loadPullConnectionRow } from '@alga-psa/jobs/lib/migrations/pullConnections';
import { getPuller } from '@alga-psa/migration-sources';
import { requestedPullOptions } from './pullJobControl';
import { prepareSourceConnection, saveSourceConnection } from './sourceConnections';
import {
  MspManagerUploadError,
  mspManagerImportNamespace,
  validateMspManagerFiles,
  type FeedUpload,
} from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import { validateSpreadsheetMapping } from '@alga-psa/migration-connectors/spreadsheetMapping';
import { isSpreadsheetEntityType, type SpreadsheetEntityType } from './spreadsheetInspection';
import { saveMigrationMappingProfile } from './migrationActions';
import {
  AUTOMATIC_SPREADSHEET_PROFILE_NAME,
  mappingForSpreadsheetProfile,
  spreadsheetHeaderSignature,
  type SpreadsheetProfileHeaders,
} from './spreadsheetMappingProfiles';
import { isMigrationSourceType, type MigrationSourceType } from './types';

export interface CreateMigrationJobInput {
  /** File ids from completed migration-source uploads. */
  fileIds: unknown;
  sourceType: unknown;
  /** Source-account namespace key; only meaningful for a source export. */
  sourceAccountKey: unknown;
  /** Required for `generic`: what the spreadsheet's rows are. */
  entityType: unknown;
  /** Only for `generic`: source column -> field, as the user confirmed it. Without one the column names decide. */
  columnMapping?: unknown;
  /** Complete ordered headers from inspection, including columns the user did not map. */
  spreadsheetHeaders?: unknown;
  /** Physical labels from inspection, before suffixing, including blank positions. */
  spreadsheetSourceHeaders?: unknown;
  /** A new connection to save and pull from (FR20). Never with `fileIds`. */
  connection?: unknown;
  /** A connection already saved for this tenant. Never with `fileIds`. */
  connectionId?: unknown;
  /** Name for a new connection, shown in the saved-connections list. */
  connectionName?: unknown;
  /** The pull options the operator chose up front; the review step can change them. */
  pullOptions?: unknown;
  excludeRecordTypes?: unknown;
}

export interface CreatedMigrationJob {
  migrationJobId: string;
  state: 'uploaded' | 'connecting';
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
  'halopsa-rest': 'HaloPSA',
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

/**
 * The most source files one job accepts: the largest feed set any connector produces
 * (a full Snipe-IT pull is 18 JSON feeds). Each source type then checks its own set.
 */
const MAX_SOURCE_FILES = Math.max(16, SNIPEIT_EXPORT_FILES.length);

function requireFileIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_SOURCE_FILES) {
    throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  }
  const ids = input.map((value) => (typeof value === 'string' && UUID_RE.test(value) ? value : null));
  if (ids.some((value) => value === null)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  if (new Set(ids).size !== ids.length) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  return ids as string[];
}

/** File-set rules; storage policy already bounded each uploaded source. */
function validateFileSet(sourceType: MigrationSourceType, files: SourceFile[], entityType: unknown, excludeRecordTypes: string[]): void {
  const bounds = { maxTotalBytes: null, excludeRecordTypes } as const;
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
  if (sourceType === 'halopsa-rest') {
    validateHaloPsaFiles(files.map(({ name, size }) => ({ name, size })), bounds);
    return;
  }
  if (files.length !== 1) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  const name = files[0].name.toLowerCase();
  if (sourceType === 'amp') {
    if (!name.endsWith('.amp')) throw new MspManagerUploadError('AMP_NOT_SQLITE');
    return;
  }
  if (!/\.(csv|xlsx)$/.test(name)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  if (!isSpreadsheetEntityType(entityType)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
}

/** Far above the columns any record type has fields for, and the length of any real column name. */
const MAX_MAPPED_COLUMNS = 500;
const MAX_COLUMN_NAME_LENGTH = 2000;

/** The confirmed mapping, checked against the fields of the record type; null when the request has none. */
function requireColumnMapping(sourceType: MigrationSourceType, input: CreateMigrationJobInput): Record<string, string> | null {
  const mapping = input.columnMapping;
  if (mapping === undefined) return null;
  const invalid = () => new MspManagerUploadError('AMP_SPREADSHEET_MAPPING_INVALID');
  if (sourceType !== 'generic' || !mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw invalid();
  const entries = Object.entries(mapping);
  if (entries.length > MAX_MAPPED_COLUMNS
    || !entries.every(([header, target]) => header && header.length <= MAX_COLUMN_NAME_LENGTH && typeof target === 'string')) {
    throw invalid();
  }
  const { invalidTargets, missingRequired } = validateSpreadsheetMapping(input.entityType as SpreadsheetEntityType, mapping as Record<string, string>);
  if (invalidTargets.length > 0 || missingRequired.allOf.length > 0 || missingRequired.anyOf.length > 0) throw invalid();
  return mapping as Record<string, string>;
}

function confirmedSpreadsheetHeaders(
  headers: unknown,
  sourceHeaders: unknown,
  mapping: Record<string, string> | null,
): SpreadsheetProfileHeaders | undefined {
  if (!mapping || (headers === undefined && sourceHeaders === undefined)) return undefined;
  const invalid = () => new MspManagerUploadError('AMP_SPREADSHEET_MAPPING_INVALID');
  if (!Array.isArray(headers) || headers.length === 0
    || !headers.every((header) => typeof header === 'string' && header.trim())) throw invalid();

  const displayHeaders = new Set(headers);
  if (displayHeaders.size !== headers.length || !Object.keys(mapping).every((header) => displayHeaders.has(header))) {
    throw invalid();
  }
  // Older clients can confirm an import without the original labels, but
  // display keys alone do not provide a safe identity for a saved profile.
  if (sourceHeaders === undefined) return undefined;
  if (!Array.isArray(sourceHeaders)
    || !sourceHeaders.every((header) => typeof header === 'string')
    || sourceHeaders.filter((header) => header.trim()).length !== headers.length) throw invalid();
  return { headers, sourceHeaders };
}

export async function createMigrationJob(
  knex: Knex,
  tenant: string,
  userId: string,
  input: CreateMigrationJobInput,
): Promise<CreatedMigrationJob> {
  if (!isMigrationSourceType(input.sourceType)) throw new MspManagerUploadError('AMP_SPREADSHEET_INVALID');
  const sourceType = input.sourceType;
  // Every other background job of the tenant waits until that import is confirmed.
  if (await isHeldForTenantImport(knex, tenant)) throw new TenantImportActiveError();
  // A job starts from files or from a connection, never both (FR20): the two
  // answer the same question — where the records come from — and a request
  // carrying both has no defensible interpretation.
  if (input.connection !== undefined || input.connectionId !== undefined) {
    if (input.columnMapping !== undefined) throw new MspManagerUploadError('AMP_SPREADSHEET_MAPPING_INVALID');
    if (input.fileIds !== undefined && input.fileIds !== null) {
      throw new MspManagerUploadError('AMP_PULL_CONNECTION_WITH_FILES');
    }
    return createPullJob(knex, tenant, userId, sourceType, input);
  }
  const fileIds = requireFileIds(input.fileIds);
  const files = await resolveMigrationSourceFiles(knex, tenant, fileIds);
  const rawTypes = input.excludeRecordTypes === undefined
    ? (input.pullOptions as { excludeRecordTypes?: unknown } | null)?.excludeRecordTypes
    : input.excludeRecordTypes;
  if (rawTypes !== undefined && !getPuller(sourceType)) throw new MspManagerUploadError('AMP_PULL_OPTION_UNSUPPORTED');
  const excludeRecordTypes = rawTypes === undefined ? []
    : requestedPullOptions(sourceType, { excludeRecordTypes: rawTypes }).excludeRecordTypes;
  validateFileSet(sourceType, files, input.entityType, excludeRecordTypes);
  const columnMapping = requireColumnMapping(sourceType, input);
  const headers = confirmedSpreadsheetHeaders(input.spreadsheetHeaders, input.spreadsheetSourceHeaders, columnMapping);

  const sourceExport =
    sourceType === 'mspmanager-odata' ||
    sourceType === 'connectwise-psa-csv' ||
    sourceType === 'snipeit' ||
    sourceType === 'halopsa-rest';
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

  const [inserted] = await unlessHeld(knex, tenant, async (trx) => tenantDb(trx, tenant).table('migration_jobs').insert({
    tenant,
    owner_user_id: userId,
    source_file_ids: JSON.stringify(files.map((file) => file.fileId)),
    // An .amp package is its own source artifact; everything else gets one once
    // the connector has produced it.
    source_file_id: sourceType === 'amp' ? files[0].fileId : null,
    source_file_name: SOURCE_DISPLAY_NAMES[sourceType] ?? files[0].name,
    source_type: sourceType,
    source_account_key: accountKey,
    ...(excludeRecordTypes.length ? { pull_options: JSON.stringify({ excludeRecordTypes }) } : {}),
    entity_type: sourceType === 'generic' ? (input.entityType as string) : null,
    ...(columnMapping ? { column_mapping: JSON.stringify(columnMapping) } : {}),
    state: 'uploaded',
  }).returning('migration_job_id'));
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

  if (headers && columnMapping) {
    try {
      await saveMigrationMappingProfile({
        entityType: input.entityType as SpreadsheetEntityType,
        sourceSignature: spreadsheetHeaderSignature(headers.sourceHeaders),
        name: AUTOMATIC_SPREADSHEET_PROFILE_NAME,
        mapping: mappingForSpreadsheetProfile(headers, columnMapping),
      });
    } catch (error) {
      // The job is already scheduled. Reporting a failed start here would invite a duplicate import.
      logger.error('[migrations] could not remember spreadsheet mapping', { tenant, migrationJobId, error });
    }
  }
  return { migrationJobId, state: 'uploaded' };
}

/**
 * A job that will fetch its own source files.
 *
 * The web server's whole part in a pull is here: validate the connection
 * against the puller's descriptors, save it if it is new, write a row in
 * `connecting`, and schedule `migration_pull`. It opens no connection to the
 * source — that happens in the pull runner, which in Enterprise is the Temporal
 * worker (NFR2) — and it writes no credential anywhere but the secret provider.
 */
async function createPullJob(
  knex: Knex,
  tenant: string,
  userId: string,
  sourceType: MigrationSourceType,
  input: CreateMigrationJobInput,
): Promise<CreatedMigrationJob> {
  const puller = getPuller(sourceType);
  if (!puller) throw new MspManagerUploadError('AMP_PULL_SOURCE_UNSUPPORTED');

  // Checked before the row exists, so an option this source cannot apply is
  // refused while the operator is still looking at the dialog.
  const raw = input.pullOptions ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw) || ('excludeBoards' in raw && raw.excludeBoards === null)) {
    throw new MspManagerUploadError('AMP_PULL_OPTION_UNSUPPORTED');
  }
  const pullOptions = requestedPullOptions(sourceType, {
    ...raw,
    ...(input.excludeRecordTypes !== undefined ? { excludeRecordTypes: input.excludeRecordTypes } : {}),
  });

  let connectionId: string;
  if (typeof input.connectionId === 'string' && input.connectionId.length > 0) {
    if (!UUID_RE.test(input.connectionId)) throw new MspManagerUploadError('AMP_PULL_CONNECTION_UNKNOWN');
    const row = await loadPullConnectionRow(knex, tenant, input.connectionId);
    // A connection from another source would authenticate against the wrong
    // API with the wrong fields, so the mismatch is refused rather than coerced.
    if (!row || row.source_type !== sourceType) throw new MspManagerUploadError('AMP_PULL_CONNECTION_UNKNOWN');
    connectionId = input.connectionId;
  } else {
    const prepared = prepareSourceConnection({
      sourceType,
      name: input.connectionName,
      connection: input.connection,
    });
    ({ connectionId } = await saveSourceConnection(knex, tenant, userId, prepared));
  }

  const accountKey = typeof input.sourceAccountKey === 'string' && input.sourceAccountKey.trim().length > 0
    ? input.sourceAccountKey.trim()
    : 'default';
  // Throws AMP_MSP_ACCOUNT_INVALID; **Pull again** reuses the previous key so
  // the import ledger recognises what it already brought across (FR30).
  mspManagerImportNamespace(tenant, accountKey);

  await initializeJobRunner();
  const runner = await getJobRunner();

  const [inserted] = await unlessHeld(knex, tenant, async (trx) => tenantDb(trx, tenant).table('migration_jobs').insert({
    tenant,
    owner_user_id: userId,
    source_file_ids: JSON.stringify([]),
    source_file_id: null,
    source_file_name: SOURCE_DISPLAY_NAMES[sourceType] ?? sourceType,
    source_type: sourceType,
    source_account_key: accountKey,
    entity_type: null,
    source_origin: 'pull',
    source_connection_id: connectionId,
    pull_options: JSON.stringify(pullOptions),
    state: 'connecting',
  }).returning('migration_job_id'));
  const migrationJobId = inserted.migration_job_id ?? inserted;

  try {
    // Ids only: the payload is Temporal workflow input, which is retained in
    // history and readable by whoever operates the cluster (FR15/FR18).
    await runner.scheduleJob(MIGRATION_PULL_JOB, {
      tenantId: tenant,
      userId,
      migrationJobId,
      metadata: { user_id: userId, migrationJobId },
    });
  } catch (error) {
    logger.error('[migrations] could not schedule a pull', { tenant, migrationJobId, error });
    await tenantDb(knex, tenant).table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'connecting' })
      .update({ state: 'failed', failure_code: 'scheduling_failed', error: 'The pull could not be scheduled', updated_at: knex.fn.now() });
    throw error;
  }

  return { migrationJobId, state: 'connecting' };
}
