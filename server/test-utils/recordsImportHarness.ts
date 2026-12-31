import { Readable } from 'node:stream';
import type { Knex } from 'knex';
import { runWithTenant } from '@alga-psa/db';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { recordsImportDefinition } from '@alga-psa/jobs/lib/migrations/recordsImport/registry';
import { RECORDS_IMPORT_FILE_METADATA, createRecordsImport } from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { StorageService } from '@alga-psa/storage/StorageService';
import type { IContact } from '@alga-psa/types';

/** Jobs the engine asked for. A suite delivers them itself, as a job runner would. */
export interface CapturedJob { name: string; id: string; data: any; runAt?: Date }
export const capturedJobs: CapturedJob[] = [];
let sequence = 0;

export function captureJobs(): void {
  capturedJobs.length = 0;
  const capture = (name: string, data: any, runAt?: Date) => {
    sequence += 1;
    const id = `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
    capturedJobs.push({ name, id, data, ...(runAt ? { runAt } : {}) });
    return { jobId: id, externalId: null };
  };
  registerJobRunnerAccessor(async () => ({
    scheduleJob: async (name: string, data: any) => capture(name, data),
    scheduleJobAt: async (name: string, data: any, runAt: Date) => capture(name, data, runAt),
  }) as any);
}

export async function deliver(job: CapturedJob, signal?: AbortSignal): Promise<void> {
  if (job.name === 'migration_prepare') return handleMigrationPrepareJob(job.id, job.data);
  return handleMigrationApplyJob({ id: job.id, data: job.data } as any, { signal });
}

/** The newest job captured for an import. */
export const latestJob = (migrationJobId: string, name = 'migration_apply'): CapturedJob => {
  const job = capturedJobs.filter((entry) => entry.name === name && entry.data.migrationJobId === migrationJobId).at(-1);
  if (!job) throw new Error(`No ${name} job was queued for ${migrationJobId}`);
  return job;
};

export interface RecordsImportRequest {
  tenant: string;
  userId: string;
  recordType: string;
  rows: ReadonlyArray<object>;
  updateExisting?: boolean;
  options?: Record<string, unknown>;
}

export async function storeImportFile(tenant: string, userId: string, text: string, metadata: object = RECORDS_IMPORT_FILE_METADATA): Promise<string> {
  const bytes = Buffer.from(text, 'utf8');
  const file = await runWithTenant(tenant, () => StorageService.uploadStream(tenant, Readable.from([bytes]), 'import.csv', {
    mime_type: 'text/csv', uploaded_by_id: userId, size: bytes.length, metadata: { ...metadata }, origin: 'system-artifact',
  }));
  return file.file_id;
}

const actor = (tenant: string, userId: string) => ({ user_id: userId, tenant, user_type: 'internal', roles: [] }) as any;

/** Writes the file a dialog would send, and starts the import. */
export async function startImport(db: Knex, request: RecordsImportRequest): Promise<string> {
  const fields = recordsImportDefinition(request.recordType)!.fields;
  const fileId = await storeImportFile(request.tenant, request.userId, serializeRecordsImportFile(fields, request.rows));
  const { migrationJobId } = await createRecordsImport(db, request.tenant, actor(request.tenant, request.userId), {
    recordType: request.recordType, existing: request.updateExisting ? 'update' : 'skip', fileId, fileName: 'import.csv',
    ...(request.options ? { options: request.options } : {}),
  });
  return migrationJobId;
}

/** Starts an import and prepares it, leaving its apply queued. */
export async function queueImport(db: Knex, request: RecordsImportRequest): Promise<string> {
  const migrationJobId = await startImport(db, request);
  await deliver(latestJob(migrationJobId, 'migration_prepare'));
  return migrationJobId;
}

export async function readImport(db: Knex, tenant: string, migrationJobId: string) {
  const job = await db('migration_jobs').where({ tenant, migration_job_id: migrationJobId }).first();
  const progress = await db('migration_job_entities').where({ tenant, migration_job_id: migrationJobId }).first();
  const staged = await db('migration_staged_records as s')
    .leftJoin('migration_record_outcomes as o', function () {
      this.on('o.tenant', 's.tenant').andOn('o.migration_staged_record_id', 's.migration_staged_record_id');
    })
    .where({ 's.tenant': tenant, 's.migration_job_id': migrationJobId })
    .orderBy('s.package_record_id')
    .select('s.source_row_number', 's.payload', 'o.action', 'o.errors', 'o.detail', 'o.target_entity_id');
  return {
    job,
    counts: progress && {
      planned: progress.planned_count, created: progress.applied_count, updated: progress.updated_count,
      skipped: progress.skipped_count, failed: progress.failed_count,
    },
    rows: staged.map((row: any) => ({
      outcome: row.action as string | null,
      message: row.detail?.message.text as string | undefined,
      messageKey: row.detail?.message.key as string | undefined,
      messageParams: row.detail?.message.params,
      warnings: row.detail?.warnings ?? [],
      recordId: row.target_entity_id as string | null,
      payload: row.payload,
    })),
  };
}

/** Starts an import, delivers both of its jobs once and returns what was stored about it. */
export async function runImport(db: Knex, request: RecordsImportRequest) {
  const migrationJobId = await queueImport(db, request);
  await deliver(latestJob(migrationJobId));
  return { migrationJobId, ...await readImport(db, request.tenant, migrationJobId) };
}

/** The apply lock needs the direct endpoint; in tests that is the test database itself. */
function directDatabaseEndpoint(): void {
  process.env.DB_HOST_ADMIN = process.env.DB_HOST;
  process.env.DB_PORT_ADMIN = process.env.DB_PORT;
}
export { directDatabaseEndpoint as useDirectDatabaseEndpoint };

/** One contacts import, reported per row with the contact as it now stands. */
export async function importContactRows(
  db: Knex,
  actor: { tenant: string; userId: string },
  rows: ReadonlyArray<object>,
  updateExisting = false,
): Promise<Array<{ success: boolean; message: string; contact: IContact | null }>> {
  captureJobs();
  directDatabaseEndpoint();
  const result = await runImport(db, { ...actor, recordType: 'contacts', rows, updateExisting });
  return Promise.all(result.rows.map(async (row) => ({
    success: row.outcome === 'created' || row.outcome === 'updated',
    message: row.message ?? '',
    contact: row.recordId
      ? await db.transaction((trx) => ContactModel.getContactById(row.recordId!, actor.tenant, trx))
      : null,
  })));
}
