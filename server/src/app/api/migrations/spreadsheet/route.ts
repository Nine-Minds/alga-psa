import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import { AMP_ENTITY_TABLES } from '@alga-psa/migration-spec';
import { StorageService } from '@alga-psa/storage/StorageService';
import { validateSystemArtifact } from '@alga-psa/storage/config/storage';
import { tryAcquireConversionSlot } from '@alga-psa/jobs/lib/migrations/conversionSlots';
import { ConversionWorkerError, runConversionTask, type ConversionTask } from '@alga-psa/jobs/lib/migrations/conversionWorker';
import { packageDigest } from '@alga-psa/jobs/lib/migrations/packageFile';
import { spreadsheetImportNamespace } from '@alga-psa/jobs/lib/migrations/spreadsheetNamespace';
import { isHeldForTenantImport, unlessHeld } from '@alga-psa/jobs/lib/migrations/tenantHold';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
  spreadsheetParseFailure,
  spreadsheetSkipReasons,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { MigrationStager } from '@/lib/migrations/MigrationStager';
import { requireColumnMapping } from '@/lib/migrations/migrationJobCreation';
import { isSpreadsheetEntityType, MAX_SPREADSHEET_INSPECT_BYTES } from '@/lib/migrations/spreadsheetInspection';

export const runtime = 'nodejs';

const ROUTE = '/api/migrations/spreadsheet';
const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** Share the background worker's per-process memory limit on Community Edition hosts. */
async function convertUpload(task: ConversionTask, signal: AbortSignal) {
  let release = tryAcquireConversionSlot();
  while (!release) {
    await delay(250, undefined, { signal });
    release = tryAcquireConversionSlot();
  }
  try {
    return await runConversionTask(task, { signal });
  } finally {
    release();
  }
}

/** Convert a bounded spreadsheet upload before persisting its package or creating a job. */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return refuse('IMPORT_EXPORT_PERMISSION_DENIED', 403);
  }
  const tenant = user.tenant;
  const entityType = request.headers.get('x-amp-entity-type');
  const size = request.headers.get('x-amp-file-size') ?? '';
  const declaredSize = Number(size);
  let name: string;
  try {
    name = basename(decodeURIComponent(request.headers.get('x-amp-file-name') ?? ''));
  } catch {
    return refuse('AMP_SPREADSHEET_INVALID');
  }
  const extension = /\.(csv|xlsx)$/i.exec(name)?.[1].toLowerCase();
  if (!request.body || !extension || !isSpreadsheetEntityType(entityType) || !/^\d+$/.test(size)) {
    return refuse('AMP_SPREADSHEET_INVALID');
  }
  if (declaredSize > MAX_SPREADSHEET_INSPECT_BYTES) return refuse('AMP_LIMIT_EXCEEDED');

  const mappingHeader = request.headers.get('x-amp-column-mapping');
  let mapping: Record<string, string> | null;
  try {
    mapping = requireColumnMapping('generic', {
      entityType,
      columnMapping: mappingHeader === null ? undefined : JSON.parse(decodeURIComponent(mappingHeader)),
    });
  } catch {
    return refuse('AMP_SPREADSHEET_MAPPING_INVALID');
  }

  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'amp-spreadsheet-'));
    const inputPath = join(directory, `source.${extension}`);
    const outputPath = join(directory, 'converted.amp');
    const workDir = directory;
    const hash = createHash('sha256');
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(bytes > declaredSize ? new Error('AMP_UPLOAD_SIZE_MISMATCH') : null, chunk);
      },
    });
    return await runWithTenant(tenant, async () => {
      const { knex } = await createTenantKnex(tenant);
      if (await isHeldForTenantImport(knex, tenant)) return refuse('TENANT_IMPORT_ACTIVE');
      await validateSystemArtifact(declaredSize);
      await pipeline(Readable.fromWeb(request.body as never), meter, createWriteStream(inputPath, { mode: 0o600 }));
      if (bytes !== declaredSize) return refuse('AMP_UPLOAD_SIZE_MISMATCH');
      const defaultCurrency = (await resolveConfiguredTenantCurrency(knex, tenant)) ?? undefined;
      const conversion = await convertUpload({
        kind: 'spreadsheet', boundedUpload: true, inputPath, outputPath, workDir,
        entityType, sourceSystem: 'csv-upload', defaultCurrency,
        namespace: spreadsheetImportNamespace(tenant, hash.digest('hex')),
        ...(mapping ? { mapping } : {}),
      }, request.signal);
      const { validation, conversionDiagnostics = [] } = conversion;
      if (!validation) throw new Error('Spreadsheet conversion returned no validation result');
      if (!validation.valid) {
        if (validation.diagnostics.some(({ code }) =>
          code === 'AMP_NOT_SQLITE' || code === 'AMP_INVALID_PACKAGE_STRUCTURE' || code === 'AMP_HASH_MISMATCH')) {
          throw new Error('Could not validate the generated spreadsheet package', { cause: validation.diagnostics });
        }
        return NextResponse.json({ error: 'AMP_PACKAGE_REJECTED', diagnostics: validation.diagnostics }, { status: 400 });
      }
      if (!AMP_ENTITY_TABLES.some((table) => (validation.rowCounts[table] ?? 0) > 0)) {
        return NextResponse.json({
          error: 'AMP_PACKAGE_NO_IMPORTABLE_RECORDS',
          diagnostics: spreadsheetSkipReasons(conversionDiagnostics),
        }, { status: 400 });
      }

      request.signal.throwIfAborted();
      const { size: packageSize } = await stat(outputPath);
      await validateSystemArtifact(packageSize);
      const sha256 = await packageDigest(outputPath);
      const packageStream = createReadStream(outputPath);
      const filename = `${name}.amp`;
      const stored = await StorageService.uploadStream(tenant, packageStream, filename, {
        mime_type: 'application/vnd.alga.amp+zip', size: packageSize,
        uploaded_by_id: user.user_id, origin: 'system-artifact',
        metadata: { alga_artifact: 'migration-package' },
      }).finally(() => packageStream.destroy());
      try {
        return await unlessHeld(knex, tenant, async (trx) => {
          const db = tenantDb(trx, tenant);
          const [inserted] = await db.table('migration_jobs').insert({
            tenant, owner_user_id: user.user_id, source_file_id: stored.file_id,
            source_file_name: filename, source_type: 'generic', entity_type: entityType,
            package_sha256: sha256, state: 'inspecting',
            ...(mapping ? { column_mapping: JSON.stringify(mapping) } : {}),
          }).returning('migration_job_id');
          const migrationJobId = inserted.migration_job_id;
          const staged = await new MigrationStager(trx, tenant).stage(migrationJobId, outputPath, {
            ...validation, manifest: validation.manifest ?? undefined,
          });
          if (conversionDiagnostics.length) {
            await db.table('migration_reports').insert({
              tenant, migration_job_id: migrationJobId, report_type: 'conversion',
              summary: JSON.stringify({
                diagnostics: conversionDiagnostics,
                diagnosticCount: conversion.conversionDiagnosticCount ?? conversionDiagnostics.length,
              }),
            });
          }
          return NextResponse.json({
            migrationJobId, state: staged.rejected ? 'rejected' : 'needs_configuration',
            diagnostics: staged.validation.diagnostics, rowCounts: staged.validation.rowCounts, conversionDiagnostics,
          }, { status: 201 });
        });
      } catch (error) {
        await StorageService.deleteFile(stored.file_id, user.user_id)
          .catch((cleanupError) => logMigrationUploadFailure(ROUTE, tenant, cleanupError));
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof ConversionWorkerError) {
      const parsed = error.spreadsheetFailure && spreadsheetParseFailure(error.spreadsheetFailure);
      if (parsed) return NextResponse.json(parsed, { status: 400 });
      if (error.code === 'spreadsheet_unrecognized') return refuse('AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS');
      if (error.code === 'csv_empty') return refuse('AMP_CSV_EMPTY');
    }
    const code = migrationUploadErrorCode(error, 'AMP_SPREADSHEET_FAILED');
    if (code === 'AMP_SPREADSHEET_FAILED' || code === 'AMP_STORAGE_REJECTED') {
      logMigrationUploadFailure(ROUTE, tenant, error);
    }
    return refuse(code);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
      .catch((error) => logMigrationUploadFailure(ROUTE, tenant, error));
  }
}
