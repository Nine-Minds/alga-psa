import { coManagedWorkspaceDenial } from '@/lib/api/coManagedWorkspaceDenial';
import { NextRequest, NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant, withTransaction } from '@alga-psa/db';
import { isEnterprise } from '@alga-psa/core/features';
import { getCurrentUserWithRevocationCheck } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { StorageService } from '@alga-psa/storage/StorageService';
import { readableCallArtifacts } from '@alga-psa/clients/lib/callArtifactAccess';

/** Serve audio only through its interaction and, for voicemail, its document. */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ artifactId: string }> },
) {
  if (!isEnterprise) {
    return new NextResponse('Call recordings are available in Enterprise Edition only', { status: 404 });
  }

  const { artifactId } = await params;
  if (!artifactId) {
    return new NextResponse('Artifact ID is required', { status: 400 });
  }

  const user = await getCurrentUserWithRevocationCheck().catch(() => null);
  const tenant = user?.tenant;
  if (!user || !tenant || user.user_type !== 'internal') {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  const denial = await coManagedWorkspaceDenial(tenant);
  if (denial) return denial;
  return runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex(tenant);
    if (!(await hasPermission(user, 'interaction', 'read', knex))) {
      return new NextResponse('Forbidden', { status: 403 });
    }

    const [artifact] = await withTransaction(knex, trx => readableCallArtifacts(trx, tenant, user, { artifactId }));

    if (!artifact?.file_id) {
      return new NextResponse('Recording not found', { status: 404 });
    }

    const stored = await StorageService.downloadFile(artifact.file_id);
    const headers = new Headers();
    headers.set('Content-Type', stored.metadata.mime_type || 'application/octet-stream');
    headers.set('Cache-Control', 'private, no-store');
    headers.set('Content-Length', String(stored.metadata.size));
    headers.set('Content-Disposition', `attachment; filename="${stored.metadata.original_name}"`);
    return new NextResponse(stored.buffer as any, { status: 200, headers });
  });
}

export const dynamic = 'force-dynamic';
