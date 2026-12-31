import { createReadStream } from 'node:fs';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { readRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import {
  RECORDS_IMPORT_MAX_ROW_BYTES,
  RECORDS_IMPORT_MAX_ROWS,
  type RecordsImportFailureCode,
  type RecordsImportProfile,
} from '@alga-psa/shared/lib/recordsImport/types';
import { getJobRunner } from '../../jobRunnerAccessor';
import { dispatchMigrationApply } from '../applyDispatch';
import { MIGRATION_PREPARE_JOB } from '../migrationJobNames';
import { downloadMigrationSources } from '../migrationSourceFiles';
import { recordsImportDefinition } from './registry';

const STAGING_BATCH_ROWS = 500;

/** Identities of one import. The same file imported again is a new import, as it always was on these screens. */
export const recordsImportNamespace = (migrationJobId: string): string => `records-import:${migrationJobId}`;

/** The file cannot be imported at all; trying again would not change that. */
export class RecordsImportRefusedError extends Error {
  constructor(readonly code: RecordsImportFailureCode, message: string) {
    super(message);
    this.name = 'RecordsImportRefusedError';
  }
}

/**
 * Reads the uploaded file into staging and puts the import in the queue, without waiting for a person: the user
 * already confirmed the mapping, and matching happens when each row is written.
 *
 * It needs no conversion slot. The file is read in small pieces, so a large source conversion on the same host
 * neither delays it nor competes with it for memory.
 */
export async function prepareRecordsImport(
  knex: Knex,
  tenant: string,
  job: { migration_job_id: string; owner_user_id: string },
  profile: RecordsImportProfile,
  fileId: string,
  directory: string,
): Promise<void> {
  const migrationJobId = job.migration_job_id;
  const db = tenantDb(knex, tenant);
  const definition = recordsImportDefinition(profile.recordType);
  if (!definition) throw new RecordsImportRefusedError('unsupported', `No importer for ${profile.recordType}`);
  const [source] = await downloadMigrationSources([{ fileId, name: 'records.csv' }], directory);

  // Nothing was applied yet (see the claim in migration_prepare), so a second attempt starts from scratch.
  await db.table('migration_staged_records').where({ migration_job_id: migrationJobId }).delete();
  await db.table('migration_job_entities').where({ migration_job_id: migrationJobId }).delete();

  const namespace = recordsImportNamespace(migrationJobId);
  let total = 0;
  let batch: Record<string, unknown>[] = [];
  const flush = async () => {
    if (batch.length > 0) await db.table('migration_staged_records').insert(batch);
    batch = [];
  };
  const chunks = createReadStream(source.path, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  for await (const row of readRecordsImportFile(chunks, definition.fields, {
    maxRows: RECORDS_IMPORT_MAX_ROWS, maxRowBytes: RECORDS_IMPORT_MAX_ROW_BYTES,
  })) {
    total += 1;
    const recordId = String(total).padStart(7, '0'); // sorts in file order
    batch.push({
      tenant,
      migration_job_id: migrationJobId,
      entity_type: profile.recordType,
      package_record_id: recordId,
      source_record_id: recordId,
      source_row_number: row.rowNumber,
      namespace,
      payload: JSON.stringify(row.values),
      validation_state: 'valid',
    });
    if (batch.length >= STAGING_BATCH_ROWS) await flush();
  }
  await flush();
  if (total === 0) throw new RecordsImportRefusedError('file_unreadable', 'The file has no rows');

  await db.table('migration_job_entities').insert({
    tenant, migration_job_id: migrationJobId, entity_type: profile.recordType, phase: 0, state: 'pending', planned_count: total,
  });
  const claimed = () => db.table('migration_jobs').where({ migration_job_id: migrationJobId }).whereIn('state', ['converting', 'inspecting']);
  const cancelled = await claimed().whereNotNull('cancel_requested_at')
    .update({ state: 'cancelled', completed_at: knex.fn.now(), updated_at: knex.fn.now() });
  if (cancelled) return;
  // The sweep may have given the import up while the file was read.
  if (!await claimed().update({ state: 'ready', updated_at: knex.fn.now() })) return;
  logger.info('[records_import] staged', { tenant, migrationJobId, recordType: profile.recordType, rows: total });
  await startRecordsImportApply(knex, tenant, migrationJobId, job.owner_user_id);
}

/** An import whose preparation cannot be queued right now keeps its file; the sweep queues it later. */
export async function scheduleRecordsImportPreparation(tenant: string, migrationJobId: string, userId: string): Promise<void> {
  try {
    await (await getJobRunner()).scheduleJob(MIGRATION_PREPARE_JOB, {
      tenantId: tenant, userId, migrationJobId, metadata: { user_id: userId, migrationJobId },
    });
  } catch (error) {
    logger.warn('[records_import] could not queue the preparation; it will be tried again', { tenant, migrationJobId, error });
  }
}

/** Queues the apply of a `ready` import. One that cannot be queued stays `ready`, for the sweep to try again. */
export async function startRecordsImportApply(knex: Knex, tenant: string, migrationJobId: string, userId: string): Promise<void> {
  try {
    await dispatchMigrationApply(knex, tenant, { migrationJobId, userId });
  } catch (error) {
    logger.warn('[records_import] could not queue the import; it will be tried again', { tenant, migrationJobId, error });
    await tenantDb(knex, tenant).table('migration_jobs')
      // A failed dispatch sets no end; an import that was given up has one, and stays ended.
      .where({ migration_job_id: migrationJobId, state: 'failed' }).whereNull('job_id').whereNull('started_at').whereNull('completed_at')
      .update({ state: 'ready', error: null, updated_at: knex.fn.now() });
  }
}
