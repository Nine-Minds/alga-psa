import type { Knex } from 'knex';
import { registerJobEnqueuer } from '@alga-psa/core';
import { csvImportHandler } from '@alga-psa/jobs/handlers/csvImportHandler';
import {
  addCsvImportRows,
  createCsvImportRun,
  getCsvImportRun,
  listCsvImportRows,
  startCsvImportRun,
  type CsvImportRunRow,
  type CsvImportStoredRow,
} from '@alga-psa/shared/lib/csvImport/runStore';
import { chunkCsvImportRows, type CsvImportEntityType } from '@alga-psa/shared/lib/csvImport/types';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import type { IContact } from '@alga-psa/types';

/** Jobs the code under test enqueued. A suite delivers them itself, as a job runner would. */
export const enqueuedImports: Array<{ tenantId: string; importRunId: string; userId: string }> = [];

export function captureCsvImportJobs(): void {
  enqueuedImports.length = 0;
  registerJobEnqueuer(async (_jobName, data) => {
    enqueuedImports.push(data as never);
    return { jobId: '00000000-0000-4000-8000-000000000001', scheduledJobId: null };
  });
}

export interface CsvImportRequest {
  tenant: string;
  userId: string;
  entityType: CsvImportEntityType;
  rows: Array<Record<string, unknown>>;
  updateExisting?: boolean;
}

/** Uploads and queues an import exactly as the server actions do. Returns its run id. */
export async function queueCsvImport(db: Knex, request: CsvImportRequest): Promise<string> {
  const importRunId = await createCsvImportRun(db, request.tenant, {
    entityType: request.entityType,
    requestedBy: request.userId,
    totalRows: request.rows.length,
    options: { updateExisting: request.updateExisting ?? false },
  });
  let startIndex = 0;
  for (const rows of chunkCsvImportRows(request.rows)) {
    await addCsvImportRows(db, request.tenant, { importRunId, requestedBy: request.userId, startIndex, rows });
    startIndex += rows.length;
  }
  await startCsvImportRun(db, request.tenant, { importRunId, requestedBy: request.userId });
  return importRunId;
}

export async function readCsvImport(db: Knex, tenant: string, importRunId: string): Promise<{ run: CsvImportRunRow; rows: CsvImportStoredRow[] }> {
  const { rows } = await listCsvImportRows(db, tenant, { importRunId, page: 1, pageSize: 500, onlyProblems: false });
  return { run: (await getCsvImportRun(db, tenant, importRunId))!, rows };
}

/** Queues an import, delivers its job once and returns what was stored about it. */
export async function runCsvImport(db: Knex, request: CsvImportRequest) {
  const importRunId = await queueCsvImport(db, request);
  await csvImportHandler('test-job', { tenantId: request.tenant, importRunId });
  return { importRunId, ...await readCsvImport(db, request.tenant, importRunId) };
}

/** One contact import, reported per row with the contact as it now stands. */
export async function importContactRows(
  db: Knex,
  actor: { tenant: string; userId: string },
  rows: ReadonlyArray<object>,
  updateExisting = false,
): Promise<Array<{ success: boolean; message: string; contact: IContact | null }>> {
  captureCsvImportJobs();
  const result = await runCsvImport(db, { ...actor, entityType: 'contacts', rows: rows as Array<Record<string, unknown>>, updateExisting });
  return Promise.all(result.rows.map(async (row) => ({
    success: row.outcome === 'created' || row.outcome === 'updated',
    message: row.message ?? '',
    contact: row.record_id
      ? await db.transaction((trx) => ContactModel.getContactById(row.record_id!, actor.tenant, trx))
      : null,
  })));
}
