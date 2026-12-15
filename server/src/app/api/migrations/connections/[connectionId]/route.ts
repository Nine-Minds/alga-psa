import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { MspManagerUploadError } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { removeSourceConnection } from '@/lib/migrations/sourceConnections';

export const runtime = 'nodejs';

/**
 * `DELETE /api/migrations/connections/<id>` — remove a saved connection and the
 * credential behind it (FR16). Refused while a job is connecting, reviewing or
 * pulling with it, because that job reads the credential on every attempt.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ connectionId: string }> },
) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  const { connectionId } = await params;
  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      await removeSourceConnection(knex, user.tenant!, connectionId);
      return NextResponse.json({ removed: true });
    });
  } catch (error) {
    const code = error instanceof MspManagerUploadError
      ? error.code
      : migrationUploadErrorCode(error, 'AMP_UPLOAD_FAILED');
    if (code === 'AMP_UPLOAD_FAILED') {
      logMigrationUploadFailure('/api/migrations/connections/[connectionId]', user.tenant, error);
    }
    return NextResponse.json({ error: code }, { status: code === 'AMP_PULL_CONNECTION_UNKNOWN' ? 404 : 400 });
  }
}
