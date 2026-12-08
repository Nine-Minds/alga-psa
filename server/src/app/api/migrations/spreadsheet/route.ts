import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { MigrationStager } from '@/lib/migrations/MigrationStager';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
} from '@/lib/migrations/migrationUploadErrors';
import { MspManagerUploadError, mspManagerImportNamespace, validateMspManagerFiles, receiveMspManagerFiles, type FeedUpload } from '@/lib/migrations/mspManagerUpload';
import { validateConnectWiseFiles } from '@/lib/migrations/connectWiseUpload';
import { spreadsheetImportNamespace } from '@/lib/migrations/spreadsheetNamespace';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import { MAX_MIGRATION_UPLOAD_BYTES } from '@/lib/migrations/types';
import { MAX_IN_REQUEST_CONVERSION_BYTES } from '@/lib/migrations/conversionThresholds';
import { AMP_MAX_PACKAGE_BYTES } from '../upload/route';

/** Bounds the rejection response; the dialog lists them in a scrolling box. */
const MAX_REJECTION_DIAGNOSTICS = 200;

export const runtime = 'nodejs';
const ENTITY_TYPES = new Set(['organizations', 'locations', 'contacts', 'tickets', 'ticket_comments', 'assets', 'products', 'vendor_products']);

/** Streams both the browser upload and the converted AMP artifact; request
 * payloads are never materialized as File.arrayBuffer() or a Buffer. */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  const source = request.headers.get('x-amp-source') ?? 'generic';
  if (!['generic', 'mspmanager-odata', 'connectwise-psa-csv'].includes(source)) return NextResponse.json({ error: 'AMP_SPREADSHEET_INVALID' }, { status: 400 });
  const connectWise = source === 'connectwise-psa-csv';
  const sourceExport = source !== 'generic';
  let feedFiles: FeedUpload[] = [];
  let sourceNamespace: string | undefined;
  if (sourceExport) {
    try {
      sourceNamespace = mspManagerImportNamespace(user.tenant, request.headers.get('x-amp-source-account') ?? 'default');
      feedFiles = (connectWise ? validateConnectWiseFiles : validateMspManagerFiles)(JSON.parse(request.headers.get('x-amp-feed-files') ?? 'null'));
    }
    catch (error) { return NextResponse.json({ error: error instanceof MspManagerUploadError ? error.code : connectWise ? 'AMP_CW_FILES_INVALID' : 'AMP_MSP_FILES_INVALID', files: error instanceof MspManagerUploadError ? error.files : [] }, { status: 400 }); }
  }
  const encodedName = request.headers.get('x-amp-file-name'); const name = sourceExport ? (connectWise ? 'ConnectWise-PSA' : 'MSP-Manager') : encodedName ? decodeURIComponent(encodedName) : '';
  const entityType = request.headers.get('x-amp-entity-type') ?? '';
  const declaredSizeHeader = request.headers.get('x-amp-file-size');
  const declaredSize = declaredSizeHeader === null ? NaN : Number(declaredSizeHeader);
  // A size problem gets the size code; the generic one below would blame the file's contents.
  if (Number.isSafeInteger(declaredSize) && declaredSize > MAX_MIGRATION_UPLOAD_BYTES) return NextResponse.json({ error: 'AMP_LIMIT_EXCEEDED' }, { status: 400 });
  // Stopgap (FR24): conversion owns this pod's event loop for its whole
  // duration, so a set larger than this process can convert inside a liveness
  // probe's patience is refused here — before a temporary directory exists, let
  // alone a parse. Removed with the body-carrying routes.
  if (Number.isSafeInteger(declaredSize) && declaredSize > MAX_IN_REQUEST_CONVERSION_BYTES) {
    return NextResponse.json({ error: 'AMP_CONVERSION_TOO_LARGE' }, { status: 413 });
  }
  if (!request.body || !name || (!sourceExport && !ENTITY_TYPES.has(entityType)) || declaredSizeHeader === null || !/^\d+$/.test(declaredSizeHeader) || !Number.isSafeInteger(declaredSize) || declaredSize <= 0 || (!sourceExport && !/\.(csv|xlsx)$/i.test(name)) || (sourceExport && feedFiles.reduce((sum, file) => sum + file.size, 0) !== declaredSize)) return NextResponse.json({ error: 'AMP_SPREADSHEET_INVALID' }, { status: 400 });
  const directory = await mkdtemp(join(tmpdir(), 'amp-spreadsheet-'));
  const inputPath = join(directory, name.toLowerCase().endsWith('.xlsx') ? 'source.xlsx' : 'source.csv');
  const outputPath = join(directory, 'converted.amp');
  let bytes = 0;
  // The source hash is captured in the same streaming pass as the size check.
  // It must come from the uploaded bytes, not `package_sha256`: the converted
  // package is produced by convertSpreadsheets and its digest depends on the
  // namespace this hash derives.
  const sourceDigest = createHash('sha256');
  const meter = new Transform({ transform(chunk, _encoding, callback) { bytes += chunk.length; sourceDigest.update(chunk); callback(bytes > AMP_MAX_PACKAGE_BYTES ? new Error('AMP_LIMIT_EXCEEDED') : null, chunk); } });
  try {
    // Storage/file-store layers resolve the tenant from AsyncLocalStorage, so
    // the whole ingest runs inside the session user's tenant context.
    return await runWithTenant(user.tenant, async () => {
      let conversionDiagnostics: unknown[] = [];
      if (sourceExport) {
        await receiveMspManagerFiles(request.body as ReadableStream<Uint8Array>, feedFiles, directory);
        const { mspManagerODataConnector, connectwisePsaCsvConnector } = await import('@alga-psa/migration-connectors');
        const connector = connectWise ? connectwisePsaCsvConnector : mspManagerODataConnector;
        const conversion = await connector.produce({ inputDir: directory, outputPath, namespace: sourceNamespace! });
        conversionDiagnostics = conversion.diagnostics ?? [];
      } else {
        await pipeline(Readable.fromWeb(request.body as never), meter, createWriteStream(inputPath, { mode: 0o600 }));
        if (bytes !== declaredSize) throw new Error('AMP_UPLOAD_SIZE_MISMATCH');
        const { convertSpreadsheets, inferSpreadsheetMapping } = await import('@alga-psa/migration-connectors/csv');
        const mapping = await inferSpreadsheetMapping(inputPath, entityType as never);
        if (Object.keys(mapping).length === 0) throw new Error('AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS');
        // Money cells are parsed to minor units with the exponent of the row's currency;
        // a blank currency cell uses the tenant currency (never a hardcoded default), and
        // the assumption is recorded so the applier can verify it at apply time.
        const { knex: currencyKnex } = await createTenantKnex(user.tenant);
        const defaultCurrency = (await resolveConfiguredTenantCurrency(currencyKnex, user.tenant)) ?? undefined;
        const namespace = spreadsheetImportNamespace(user.tenant, sourceDigest.digest('hex'));
        const conversion = await convertSpreadsheets({ outputPath, namespace, sourceSystem: 'csv-upload', defaultCurrency, files: [{ entityType: entityType as never, path: inputPath, mapping }] }, directory);
        conversionDiagnostics = conversion.diagnostics;
      }
      if (!MigrationStager.hasImportableRecords(outputPath)) throw new Error('AMP_PACKAGE_NO_IMPORTABLE_RECORDS');
      const { size: packageSize } = await stat(outputPath);
      if (packageSize > AMP_MAX_PACKAGE_BYTES) throw new Error('AMP_LIMIT_EXCEEDED');
      const digest = createHash('sha256'); const storageInput = new PassThrough();
      const packageStream = createReadStream(outputPath); packageStream.on('data', (chunk) => digest.update(chunk));
      // No `metadata` option: external_files has no metadata column; package
      // provenance (source name, sha256) lives on the migration_jobs row.
      const upload = StorageService.uploadStream(user.tenant, storageInput, `${name}.amp`, { mime_type: 'application/vnd.alga.amp+zip', uploaded_by_id: user.user_id, size: packageSize, origin: 'system-artifact' });
      const [stored] = await Promise.all([upload, pipeline(packageStream, storageInput)]); const sha256 = digest.digest('hex');
      const { knex } = await createTenantKnex(user.tenant); const db = tenantDb(knex, user.tenant); const [inserted] = await db.table('migration_jobs').insert({ tenant: user.tenant, owner_user_id: user.user_id, source_file_id: stored.file_id, source_file_name: `${name}.amp`, package_sha256: sha256, state: 'inspecting' }).returning('migration_job_id'); const migrationJobId = inserted.migration_job_id ?? inserted;
      const staged = await new MigrationStager(knex, user.tenant).stage(migrationJobId, outputPath);
      return NextResponse.json({ migrationJobId, state: staged.rejected ? 'rejected' : 'needs_configuration', diagnostics: staged.validation.diagnostics, rowCounts: staged.validation.rowCounts, conversionDiagnostics }, { status: 201 });
    });
  } catch (error) {
    // A connector's own validation failure carries the validator's findings; return them instead of a generic failure.
    if (error instanceof Error && error.name === 'AmpConnectorValidationError' && Array.isArray((error as { diagnostics?: unknown }).diagnostics)) {
      return NextResponse.json({ error: 'AMP_PACKAGE_REJECTED', diagnostics: (error as unknown as { diagnostics: unknown[] }).diagnostics.slice(0, MAX_REJECTION_DIAGNOSTICS) }, { status: 400 });
    }
    const code = error instanceof MspManagerUploadError ? error.code : migrationUploadErrorCode(error, 'AMP_SPREADSHEET_FAILED');
    if (code === 'AMP_SPREADSHEET_FAILED' || code === 'AMP_STORAGE_REJECTED') {
      logMigrationUploadFailure('/api/migrations/spreadsheet', user.tenant, error);
    }
    return NextResponse.json({ error: code }, { status: 400 });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
