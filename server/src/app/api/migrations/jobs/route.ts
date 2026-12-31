import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { createMigrationJob } from '@/lib/migrations/migrationJobCreation';
import { MspManagerUploadError } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';

export const runtime = 'nodejs';

/**
 * POST /api/migrations/jobs — create a migration job from files already in
 * object storage.
 *
 * The request carries file ids, not bytes: the browser uploaded each source
 * file through the chunked upload-session API first. Nothing here reads a file,
 * converts anything or blocks, so the response is immediate and the operator
 * lands on the job list while `migration_prepare` does the work.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'AMP_SPREADSHEET_INVALID' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'AMP_SPREADSHEET_INVALID' }, { status: 400 });
  }
  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      const created = await createMigrationJob(knex, user.tenant!, user.user_id, {
        fileIds: body.fileIds,
        sourceType: body.sourceType,
        sourceAccountKey: body.sourceAccountKey,
        entityType: body.entityType,
        columnMapping: body.columnMapping,
        spreadsheetHeaders: body.spreadsheetHeaders,
        spreadsheetSourceHeaders: body.spreadsheetSourceHeaders,
        // A job may instead name a connection to pull from: new fields to save,
        // or one already saved (FR20). Never together with files.
        connection: body.connection,
        connectionId: body.connectionId,
        connectionName: body.connectionName,
        pullOptions: body.pullOptions,
        excludeRecordTypes: body.excludeRecordTypes,
      });
      return NextResponse.json(created, { status: 201 });
    });
  } catch (error) {
    const code = error instanceof MspManagerUploadError
      ? error.code
      : migrationUploadErrorCode(error, 'AMP_UPLOAD_FAILED');
    if (code === 'AMP_UPLOAD_FAILED' || code === 'AMP_STORAGE_REJECTED') {
      logMigrationUploadFailure('/api/migrations/jobs', user.tenant, error);
    }
    return NextResponse.json(
      { error: code, ...(error instanceof MspManagerUploadError && error.files.length ? { files: error.files } : {}) },
      { status: 400 },
    );
  }
}
