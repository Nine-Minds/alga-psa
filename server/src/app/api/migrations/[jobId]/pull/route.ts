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
  cancelPull,
  isMigrationPullAction,
  recountPull,
  retryPull,
  startPull,
} from '@/lib/migrations/pullJobControl';

export const runtime = 'nodejs';

/**
 * `POST /api/migrations/<jobId>/pull` — the job page's four pull actions:
 * `recount`, `start`, `cancel` and `retry`.
 *
 * A route rather than a server action because the browser has to receive a
 * *code* it can translate: a production build replaces thrown server error
 * text, and the migration UI used to parse those messages. Nothing here opens
 * a connection to the source; each action moves the job's state and schedules
 * the pull job, which runs in the pull runner.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  const { jobId } = await params;
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'AMP_PULL_STATE_INVALID' }, { status: 400 });
  }
  if (!isMigrationPullAction(body?.action)) {
    return NextResponse.json({ error: 'AMP_PULL_STATE_INVALID' }, { status: 400 });
  }
  const action = body.action;
  const options = body.excludeRecordTypes === undefined ? body.pullOptions : {
    ...(body.pullOptions && typeof body.pullOptions === 'object' ? body.pullOptions : {}),
    excludeRecordTypes: body.excludeRecordTypes,
  };
  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      const tenant = user.tenant!;
      const result = action === 'recount'
        ? await recountPull(knex, tenant, user.user_id, jobId, options)
        : action === 'start'
          ? await startPull(knex, tenant, user.user_id, jobId, options)
          : action === 'cancel'
            ? await cancelPull(knex, tenant, jobId)
            : await retryPull(knex, tenant, user.user_id, jobId);
      return NextResponse.json(result);
    });
  } catch (error) {
    const code = error instanceof MspManagerUploadError
      ? error.code
      : migrationUploadErrorCode(error, 'AMP_UPLOAD_FAILED');
    if (code === 'AMP_UPLOAD_FAILED') {
      logMigrationUploadFailure(`/api/migrations/[jobId]/pull (${action})`, user.tenant, error);
    }
    return NextResponse.json({ error: code }, { status: 400 });
  }
}
