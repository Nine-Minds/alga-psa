import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { MspManagerUploadError } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  logMigrationUploadFailure,
  migrationUploadErrorCode,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import {
  listSourceConnections,
  prepareSourceConnection,
  saveSourceConnection,
} from '@/lib/migrations/sourceConnections';

export const runtime = 'nodejs';

/**
 * `/api/migrations/connections` — the operator's saved connections to source
 * systems.
 *
 * `GET` lists them without a secret; `POST` saves one, writing its credential
 * to the tenant secret provider and never to a row or a response. Both need
 * `import_export:manage` (FR19): the list alone says which systems a tenant
 * holds credentials for.
 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      return NextResponse.json({ connections: await listSourceConnections(knex, user.tenant!) });
    });
  } catch (error) {
    logMigrationUploadFailure('/api/migrations/connections', user.tenant, error);
    return NextResponse.json({ error: 'AMP_UPLOAD_FAILED' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'AMP_PULL_CONNECTION_INVALID' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'AMP_PULL_CONNECTION_INVALID' }, { status: 400 });
  }
  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      const prepared = prepareSourceConnection({
        sourceType: body.sourceType,
        name: body.name,
        connection: body.connection,
      });
      const { connectionId } = await saveSourceConnection(knex, user.tenant!, user.user_id, prepared);
      // The response carries the id and the non-secret summary only: there is
      // no read path from a stored credential back to the browser.
      return NextResponse.json({
        connectionId,
        sourceType: prepared.sourceType,
        name: prepared.name,
        summary: prepared.validated.summary,
      }, { status: 201 });
    });
  } catch (error) {
    const code = error instanceof MspManagerUploadError
      ? error.code
      : migrationUploadErrorCode(error, 'AMP_UPLOAD_FAILED');
    if (code === 'AMP_UPLOAD_FAILED') {
      logMigrationUploadFailure('/api/migrations/connections', user.tenant, error);
    }
    return NextResponse.json(
      { error: code, ...(error instanceof MspManagerUploadError && error.files.length ? { fields: error.files } : {}) },
      { status: 400 },
    );
  }
}
