import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { MspManagerUploadError } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { createSnipeItApiMigrationJob } from '@/lib/migrations/snipeItJobCreation';

export const runtime = 'nodejs';

/**
 * POST /api/migrations/jobs/snipeit — connect to a Snipe-IT instance with a
 * base URL and API token (read-only GETs), store the pulled JSON feeds in
 * object storage without any credentials, and schedule background conversion.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'AMP_SNIPEIT_URL_INVALID' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'AMP_SNIPEIT_URL_INVALID' }, { status: 400 });
  }

  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      const created = await createSnipeItApiMigrationJob(knex, user.tenant!, user.user_id, {
        baseUrl: body.baseUrl,
        apiToken: body.apiToken,
        sourceAccountKey: body.sourceAccountKey,
      });
      return NextResponse.json(created, { status: 201 });
    });
  } catch (error) {
    const code = error instanceof MspManagerUploadError
      ? error.code
      : migrationUploadErrorCode(error, 'AMP_UPLOAD_FAILED');
    if (code === 'AMP_UPLOAD_FAILED' || code === 'AMP_STORAGE_REJECTED') {
      logMigrationUploadFailure('/api/migrations/jobs/snipeit', user.tenant, error);
    }
    const status = code === 'AMP_SNIPEIT_AUTH_FAILED'
      ? 401
      : code === 'AMP_SNIPEIT_RATE_LIMITED'
        ? 429
        : 400;
    return NextResponse.json(
      { error: code, ...(error instanceof MspManagerUploadError && error.files.length ? { files: error.files } : {}) },
      { status },
    );
  }
}
