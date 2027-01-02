import { isActiveInternalMspPrincipal } from '@alga-psa/authorization/ticketRecordAuthorization';
/**
 * What a screen can ask of a records import, for any record type. Every function works only on imports the user
 * started, and only while they still hold the permission; anyone else gets the answer for an import that does not
 * exist. The server actions are thin wrappers around these.
 */
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  RECORDS_IMPORT_FAILURE_CODES,
  RECORDS_IMPORT_MAX_PAGE_SIZE,
  type RecordsImportFailureCode,
  type RecordsImportMessage,
  type RecordsImportProfile,
  type RecordsImportRowOutcome,
  type RecordsImportState,
  type RecordsImportStatus,
} from '@alga-psa/shared/lib/recordsImport/types';
import type { IUserWithRoles } from '@alga-psa/types';
import { isHeldForTenantImport } from '../tenantHold';
import { recoverRecordsImports } from './maintenance';
import { scheduleRecordsImportPreparation } from './prepare';
import { parseRecordsImportProfile, recordsImportDefinition } from './registry';

export { RECORDS_IMPORT_FILE_METADATA } from '@alga-psa/shared/lib/recordsImport/types';

const ACTIVE_STATES = ['uploaded', 'converting', 'inspecting', 'ready', 'queued', 'applying'];
/** Active states in which no worker can be writing rows. */
const IDLE_STATES = ['uploaded', 'ready', 'queued'];

export class RecordsImportRequestError extends Error {
  constructor(readonly code: 'permission' | 'not_found' | 'already_running' | 'tenant_import_active', message: string) {
    super(message);
    this.name = 'RecordsImportRequestError';
  }
}

const notFound = () => new RecordsImportRequestError('not_found', 'This import no longer exists.');

async function assertMayImport(knex: Knex, tenant: string, user: IUserWithRoles, profile: RecordsImportProfile): Promise<void> {
  const definition = recordsImportDefinition(profile.recordType);
  const allowed = definition && isActiveInternalMspPrincipal(user)
    && await hasPermission({ ...user, tenant }, definition.resource, definition.importAction ?? 'create', knex)
    && (profile.existing !== 'update' || await hasPermission({ ...user, tenant }, definition.resource, 'update', knex));
  if (!allowed) throw new RecordsImportRequestError('permission', 'Permission denied: Cannot import these records');
}

/** Starts an import of an uploaded file and returns at once. */
export async function createRecordsImport(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  input: RecordsImportProfile & { fileId: string; fileName: string },
): Promise<{ migrationJobId: string }> {
  const profile: RecordsImportProfile = { recordType: input.recordType, existing: input.existing === 'update' ? 'update' : 'skip' };
  await assertMayImport(knex, tenant, user, profile);
  const parseOptions = recordsImportDefinition(profile.recordType)!.parseOptions;
  if (parseOptions) profile.options = parseOptions(input.options);

  const migrationJobId = await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`records-import:${tenant}:${user.user_id}:${profile.recordType}`]);
    if (await isHeldForTenantImport(trx, tenant)) {
      throw new RecordsImportRequestError('tenant_import_active', 'A full import into this workspace is not finished.');
    }
    const file = await db.table('external_files')
      .where({ file_id: input.fileId, uploaded_by_id: user.user_id, is_deleted: false })
      .whereRaw("metadata ->> 'recordsImport' = 'true'")
      .first('file_id');
    if (!file) throw notFound();
    const running = await ownJobs(trx, tenant, user, profile.recordType).whereIn('state', ACTIVE_STATES).first('migration_job_id');
    if (running) throw new RecordsImportRequestError('already_running', 'You already have an import of this kind running.');
    const [job] = await db.table('migration_jobs').insert({
      tenant,
      owner_user_id: user.user_id,
      source_file_ids: JSON.stringify([input.fileId]),
      source_file_name: input.fileName,
      source_type: 'generic',
      entity_type: profile.recordType,
      records_import: JSON.stringify(profile),
      state: 'uploaded',
    }).returning('migration_job_id');
    return job.migration_job_id as string;
  });
  await scheduleRecordsImportPreparation(tenant, migrationJobId, user.user_id);
  return { migrationJobId };
}

function ownJobs(conn: Knex | Knex.Transaction, tenant: string, user: IUserWithRoles, recordType?: string): Knex.QueryBuilder {
  const jobs = tenantDb(conn, tenant).table('migration_jobs').where({ owner_user_id: user.user_id }).whereNotNull('records_import');
  if (recordType !== undefined) jobs.where({ entity_type: recordType });
  return jobs;
}

async function ownJob(knex: Knex, tenant: string, user: IUserWithRoles, migrationJobId: string): Promise<any> {
  const job = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(migrationJobId))
    ? await ownJobs(knex, tenant, user).where({ migration_job_id: migrationJobId }).first()
    : undefined;
  if (!job) throw notFound();
  await assertMayImport(knex, tenant, user, parseRecordsImportProfile(job)!);
  return job;
}

const STATES: Record<string, RecordsImportState> = {
  uploaded: 'preparing', converting: 'preparing', inspecting: 'preparing', ready: 'queued', queued: 'queued', applying: 'running',
  completed: 'completed', completed_with_errors: 'completed', cancelled: 'cancelled',
};

async function toStatus(knex: Knex, tenant: string, job: any): Promise<RecordsImportStatus> {
  const progress = await tenantDb(knex, tenant).table('migration_job_entities').where({ migration_job_id: job.migration_job_id }).first();
  const [created, updated, skipped, failed] = ['applied_count', 'updated_count', 'skipped_count', 'failed_count']
    .map((column) => Number(progress?.[column] ?? 0));
  const processed = created + updated + skipped + failed;
  const state = STATES[job.state] ?? 'failed';
  const known = (RECORDS_IMPORT_FAILURE_CODES as readonly unknown[]).includes(job.failure_code);
  return {
    ...parseRecordsImportProfile(job)!,
    migrationJobId: job.migration_job_id,
    state,
    fileName: job.source_file_name,
    total: progress ? Number(progress.planned_count) : null,
    processed, created, updated, skipped, failed,
    notProcessed: job.completed_at && progress ? Math.max(0, Number(progress.planned_count) - processed) : 0,
    cancelRequested: Boolean(job.cancel_requested_at),
    dismissed: Boolean(job.records_import_dismissed_at),
    resultsAvailable: Boolean(job.completed_at && progress && !job.records_import_purged_at),
    failureCode: state !== 'failed' ? null : known ? job.failure_code as RecordsImportFailureCode : 'interrupted',
    createdAt: new Date(job.created_at).toISOString(),
    finishedAt: job.completed_at ? new Date(job.completed_at).toISOString() : null,
  };
}

/** Also puts an import whose worker died back in the queue, so looking at it is enough to get it moving. */
export async function getRecordsImportStatus(
  knex: Knex, tenant: string, user: IUserWithRoles, migrationJobId: string,
): Promise<RecordsImportStatus> {
  let job = await ownJob(knex, tenant, user, migrationJobId);
  if (ACTIVE_STATES.includes(job.state) && await recoverRecordsImports(knex, tenant, migrationJobId)) {
    job = await ownJob(knex, tenant, user, migrationJobId);
  }
  return toStatus(knex, tenant, job);
}

/** The user's newest import of this kind, running or ended. Null without one, or without the permission. */
export async function getLatestRecordsImport(
  knex: Knex, tenant: string, user: IUserWithRoles, recordType: string,
): Promise<RecordsImportStatus | null> {
  const job = await ownJobs(knex, tenant, user, recordType).orderBy('created_at', 'desc').first();
  if (!job) return null;
  try {
    return await getRecordsImportStatus(knex, tenant, user, job.migration_job_id);
  } catch (error) {
    if (error instanceof RecordsImportRequestError) return null;
    throw error;
  }
}

/** A worker that is busy with the import stops after its current batch; an import nobody works on ends here and now. */
export async function cancelRecordsImport(
  knex: Knex, tenant: string, user: IUserWithRoles, migrationJobId: string,
): Promise<RecordsImportStatus> {
  await ownJob(knex, tenant, user, migrationJobId);
  const job = () => ownJobs(knex, tenant, user).where({ migration_job_id: migrationJobId });
  const stamp = { cancel_requested_at: knex.fn.now(), updated_at: knex.fn.now() };
  const ended = await job().whereIn('state', IDLE_STATES).update({ ...stamp, state: 'cancelled', completed_at: knex.fn.now() });
  // `updated_at` stays: it is the worker's sign of life, and a dead worker must still be noticed.
  if (!ended) await job().whereIn('state', ACTIVE_STATES).update({ cancel_requested_at: stamp.cancel_requested_at });
  return toStatus(knex, tenant, await ownJob(knex, tenant, user, migrationJobId));
}

/** The user has seen the result: the screen starts with a new file next time. */
export async function dismissRecordsImport(knex: Knex, tenant: string, user: IUserWithRoles, migrationJobId: string): Promise<void> {
  await ownJob(knex, tenant, user, migrationJobId);
  await ownJobs(knex, tenant, user).where({ migration_job_id: migrationJobId })
    .whereNotIn('state', ACTIVE_STATES).whereNull('records_import_dismissed_at')
    .update({ records_import_dismissed_at: knex.fn.now() });
}

export interface RecordsImportResultRow {
  rowNumber: number;
  /** `pending` only in an import that ended before it got to this row. */
  outcome: RecordsImportRowOutcome | 'pending';
  message: RecordsImportMessage;
  warnings: RecordsImportMessage[];
  recordId: string | null;
  /** How the saved record is called now. Null when the user can no longer see it. */
  name: string | null;
  detail: string | null;
  /** The row as it was sent, for rows that were not imported. */
  values: Record<string, unknown> | null;
}

const NOT_PROCESSED: RecordsImportMessage = {
  text: 'Not imported: the import ended before this row.', key: 'common:recordsImport.rowNotProcessed',
};

/** One page of an ended import's rows, in file order. Messages carry their keys; the caller translates them. */
export async function getRecordsImportResults(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  migrationJobId: string,
  input: { page: number; pageSize: number; onlyProblems: boolean },
): Promise<{ rows: RecordsImportResultRow[]; total: number }> {
  const job = await ownJob(knex, tenant, user, migrationJobId);
  if (!job.completed_at) return { rows: [], total: 0 };
  const { recordType } = parseRecordsImportProfile(job)!;
  const pageSize = Math.min(Math.max(1, Math.trunc(input.pageSize) || 1), RECORDS_IMPORT_MAX_PAGE_SIZE);
  const page = Math.max(1, Math.trunc(input.page) || 1);
  const matching = () => {
    const query = tenantDb(knex, tenant).table('migration_staged_records as staged')
      .leftJoin('migration_record_outcomes as outcome', function () {
        this.on('outcome.tenant', 'staged.tenant').andOn('outcome.migration_staged_record_id', 'staged.migration_staged_record_id');
      })
      .where({ 'staged.migration_job_id': migrationJobId, 'staged.entity_type': recordType });
    if (input.onlyProblems) {
      query.whereRaw("(outcome.action IS NULL OR outcome.action IN ('skipped', 'failed') OR outcome.detail -> 'warnings' IS NOT NULL)");
    }
    return query;
  };
  const [count] = await matching().count({ count: '*' }) as unknown as Array<{ count: string }>;
  const rows: any[] = await matching().orderBy('staged.package_record_id').limit(pageSize).offset((page - 1) * pageSize)
    .select('staged.source_row_number', 'staged.payload', 'outcome.action', 'outcome.detail', 'outcome.target_entity_id');
  const saved = rows.flatMap((row) => (row.target_entity_id ? [row.target_entity_id as string] : []));
  const records = await recordsImportDefinition(recordType)!.describeRecords(knex, tenant, user, saved);
  const parse = (value: any) => (typeof value === 'string' ? JSON.parse(value) : value);
  return {
    total: Number(count?.count ?? 0),
    rows: rows.map((row) => {
      const detail = parse(row.detail) as { message: RecordsImportMessage; warnings?: RecordsImportMessage[] } | null;
      const record = records.get(row.target_entity_id);
      return {
        rowNumber: Number(row.source_row_number),
        outcome: row.action ?? 'pending',
        message: detail?.message ?? NOT_PROCESSED,
        warnings: detail?.warnings ?? [],
        recordId: record ? row.target_entity_id : null,
        name: record?.name ?? null,
        detail: record?.detail ?? null,
        values: row.target_entity_id ? null : parse(row.payload),
      };
    }),
  };
}
