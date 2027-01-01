import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { runWithTenant } from '@alga-psa/db';
import { parseCSV } from '@alga-psa/core/lib/csvParser';
import { handleTenantExportJob, type TenantExportHost } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { createRecordsExport, type CreateRecordsExportInput } from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import type { RecordsExportContext, RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';

/** Exports waiting for a worker. A suite delivers them itself, as a job runner would. */
export const queuedExports = new Map<string, { id: string; data: any }>();

/** `deliver` runs each export as soon as it is queued, for suites about a request that waits for its file. */
export function captureExports({ deliver = false } = {}): void {
  registerJobRunnerAccessor(async () => ({
    scheduleJob: async (_name: string, data: any) => {
      const jobId = randomUUID();
      queuedExports.set(data.exportJobId, { id: jobId, data });
      if (deliver) setTimeout(() => { void deliverExport(data.exportJobId).catch(() => undefined); }, 10);
      return { jobId, externalId: null };
    },
  }) as any);
}

/** The store the exports are written to. Mock `StorageProviderFactory.createProvider` to return `provider`. */
export function temporaryStorage() {
  const basePath = mkdtempSync(join(tmpdir(), 'records-export-store-'));
  const provider = new LocalStorageProvider({ type: 'local', basePath, maxFileSize: 500_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  return { provider, basePath, remove: () => rmSync(basePath, { recursive: true, force: true }) };
}

export function deliverExport(exportJobId: string, host: TenantExportHost = {}): Promise<void> {
  const job = queuedExports.get(exportJobId);
  if (!job) throw new Error(`No job was queued for export ${exportJobId}`);
  return handleTenantExportJob(job as any, host);
}

const actor = (tenant: string, userId: string) => ({ user_id: userId, tenant, user_type: 'internal', roles: [] }) as any;

export type RecordsExportRequestInput = Partial<CreateRecordsExportInput> & { source: string; tenant: string; userId: string };

export async function startExport(db: Knex, { tenant, userId, ...input }: RecordsExportRequestInput): Promise<string> {
  const { exportJobId } = await runWithTenant(tenant, () => createRecordsExport(db, tenant, actor(tenant, userId), { origin: 'list', params: {}, ...input }));
  return exportJobId;
}

export async function readExport(db: Knex, tenant: string, basePath: string, exportJobId: string) {
  const record = (await new TenantExportJobRepository(db, tenant).get(exportJobId))!;
  const [artifact] = record.artifacts;
  const file = artifact && await db('external_files').where({ tenant, file_id: artifact.fileId, is_deleted: false }).first();
  const text = file ? readFileSync(join(basePath, file.storage_path), 'utf8') : null;
  return { record, artifact, text };
}

/** Starts an export, runs it once and returns what it wrote. */
export async function runExport(db: Knex, basePath: string, input: RecordsExportRequestInput) {
  const exportJobId = await startExport(db, input);
  await deliverExport(exportJobId).catch(() => undefined);
  const { record, text } = await readExport(db, input.tenant, basePath, exportJobId);
  const [headers = [], ...lines] = text && record.request?.format === 'csv' ? parseCSV(text, { delimiter: ',' }) as string[][] : [];
  return {
    exportJobId, record, text, headers,
    rows: lines.map((line) => Object.fromEntries(headers.map((header, index) => [header, line[index]]))) as Array<Record<string, string>>,
  };
}

/**
 * What one definition reads for a person, without a job or a file: for suites about who sees what. `extra` carries
 * what an API or a session export needs. Inside the suite's own transaction it reads that one.
 */
export async function openExport(
  db: Knex, definition: RecordsExportDefinition, user: { user_id: string; tenant: string }, raw: Record<string, unknown>,
  extra: Partial<Pick<RecordsExportContext, 'format' | 'apiKeyId' | 'sessionId'>> = {},
) {
  const { tenant } = user;
  const person = { user_type: 'internal', roles: [], ...user } as any;
  return runWithTenant(tenant, async () => {
    const parsed = definition.parseParams(raw);
    const params = await definition.prepare?.(db, tenant, person, parsed) ?? parsed;
    const read = async (trx: Knex.Transaction) => {
      const { columns, rows, envelope } = await definition.open({ trx, knex: db, tenant, user: person, params, format: 'csv', ...extra });
      const records: Array<Record<string, any>> = [];
      for await (const batch of rows) records.push(...batch);
      return {
        headers: columns.map(({ header }) => header),
        rows: records.map((row) => Object.fromEntries(columns.map(({ key, header }) => [header, row[key] ?? '']))) as Array<Record<string, any>>,
        records, envelope,
      };
    };
    return db.isTransaction ? read(db as Knex.Transaction) : db.transaction(read, { isolationLevel: 'repeatable read', readOnly: true });
  });
}
