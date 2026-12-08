import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { MigrationStager } from '@/lib/migrations/MigrationStager';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
} from '@/lib/migrations/migrationUploadErrors';

export const runtime = 'nodejs';
export const AMP_MAX_PACKAGE_BYTES = 250 * 1024 * 1024;

/** The browser sends the File as the raw body, rather than multipart FormData,
 * so Next never buffers the package before it reaches this route. */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  const encodedName = request.headers.get('x-amp-file-name');
  const fileName = encodedName ? decodeURIComponent(encodedName) : '';
  const declaredSizeHeader = request.headers.get('x-amp-file-size');
  const declaredSize = declaredSizeHeader === null ? NaN : Number(declaredSizeHeader);
  if (!fileName || !request.body || declaredSizeHeader === null || !/^\d+$/.test(declaredSizeHeader) || !Number.isSafeInteger(declaredSize) || declaredSize <= 0 || declaredSize > AMP_MAX_PACKAGE_BYTES) {
    return NextResponse.json({ error: 'AMP_LIMIT_EXCEEDED' }, { status: 400 });
  }
  const lowered = fileName.toLowerCase();
  if (!lowered.endsWith('.amp')) {
    return NextResponse.json({ error: 'AMP_NOT_SQLITE' }, { status: 400 });
  }
  const directory = await mkdtemp(join(tmpdir(), 'amp-upload-'));
  const packagePath = join(directory, 'package.amp');
  const digest = createHash('sha256'); let bytes = 0;
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length; if (bytes > AMP_MAX_PACKAGE_BYTES) return callback(new Error('AMP_LIMIT_EXCEEDED'));
    digest.update(chunk); callback(null, chunk);
  }});
  const storageInput = new PassThrough();
  const tempOutput = createWriteStream(packagePath, { mode: 0o600 });
  try {
    // Storage/file-store layers resolve the tenant from AsyncLocalStorage, so
    // the whole ingest runs inside the session user's tenant context.
    return await runWithTenant(user.tenant, async () => {
      await pipeline(Readable.fromWeb(request.body as never), meter, tempOutput);
      if (bytes !== declaredSize) throw new Error('AMP_UPLOAD_SIZE_MISMATCH');
      // AMP 1.x packages were bare SQLite files. AMP 2 is a ZIP container with no conversion path,
      // so say so plainly instead of reporting a generic upload failure the user would retry.
      if (await startsWithSqliteHeader(packagePath)) throw new Error('AMP_UNSUPPORTED_FORMAT');
      if (!MigrationStager.hasImportableRecords(packagePath)) {
        throw new Error('AMP_PACKAGE_NO_IMPORTABLE_RECORDS');
      }
      // No `metadata` option: package provenance (source name, sha256) lives on
      // the migration_jobs row. Marking this row as product output the way a
      // tenant-export artifact is marked would also withhold it from the
      // co-managed workspace export, whose content must stay what it was.
      // The AMP MIME type is stated in code, never echoed from the request's
      // content-type: the extension was already checked and this artifact is
      // ours, so a bypass must not become user-controlled.
      const upload = StorageService.uploadStream(user.tenant, storageInput, fileName, {
        mime_type: 'application/vnd.alga.amp+zip', uploaded_by_id: user.user_id,
        size: declaredSize, origin: 'system-artifact',
      });
      const [stored] = await Promise.all([upload, pipeline(createReadStream(packagePath), storageInput)]);
      const sha256 = digest.digest('hex');
      const { knex } = await createTenantKnex(user.tenant); const db = tenantDb(knex, user.tenant);
      const [inserted] = await db.table('migration_jobs').insert({ tenant: user.tenant, owner_user_id: user.user_id,
        source_file_id: stored.file_id, source_file_name: fileName, package_sha256: sha256,
        state: 'inspecting' }).returning('migration_job_id');
      const migrationJobId = inserted.migration_job_id ?? inserted;
      const staged = await new MigrationStager(knex, user.tenant).stage(migrationJobId, packagePath);
      return NextResponse.json({ migrationJobId, state: staged.rejected ? 'rejected' : 'needs_configuration', diagnostics: staged.validation.diagnostics, rowCounts: staged.validation.rowCounts }, { status: 201 });
    });
  } catch (error) {
    // Nothing may be listening yet (rejected before storage started): tear down without emitting 'error'.
    storageInput.destroy();
    const code = migrationUploadErrorCode(error, 'AMP_UPLOAD_FAILED');
    if (code === 'AMP_UPLOAD_FAILED' || code === 'AMP_STORAGE_REJECTED') {
      logMigrationUploadFailure('/api/migrations/upload', user.tenant, error);
    }
    return NextResponse.json({ error: code }, { status: 400 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function startsWithSqliteHeader(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await file.read(header, 0, 16, 0);
    return bytesRead === 16 && header.toString('latin1') === 'SQLite format 3\u0000';
  } finally { await file.close(); }
}
