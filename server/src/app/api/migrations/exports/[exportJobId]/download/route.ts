import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { StorageService } from '@alga-psa/storage/StorageService';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import type { TenantExportFormat } from '@/lib/migrations/types';
import { EXPORT_DOWNLOAD_MESSAGE, EXPORT_DOWNLOAD_REQUEST, EXPORT_DOWNLOAD_REQUEST_PATTERN } from '@/lib/migrations/exportDownloadProtocol';

export const runtime = 'nodejs';

const headers = {
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "sandbox; default-src 'none'",
};

const MEDIA_TYPES: Record<TenantExportFormat, string> = {
  amp: 'application/vnd.alga.amp+zip',
  csv: 'application/zip',
};

/** Same-origin only, as the co-managed export handler requires: a present non-null
 * Origin must match exactly; a null or absent one is accepted only when
 * Sec-Fetch-Site proves a same-origin or user navigation. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (site === 'cross-site') return false;
  if (origin && origin !== 'null') return origin === new URL(process.env.NEXTAUTH_URL || request.url).origin;
  return site === 'same-origin' || site === 'none';
}

/**
 * Stream one stored artifact of a completed tenant export.
 *
 * Permission, user type, tenant and expiry are all re-checked here rather than
 * trusted from when the export ran: an admin who lost `import_export:manage`
 * cannot download yesterday's package, and the tenant comes from the session,
 * never from the URL. The bytes are streamed straight from the storage
 * provider, so a 1 GiB package is never held in memory.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ exportJobId: string }> }
): Promise<Response> {
  const requestId = new URL(request.url).searchParams.get(EXPORT_DOWNLOAD_REQUEST);
  const framed = requestId !== null && EXPORT_DOWNLOAD_REQUEST_PATTERN.test(requestId);
  const failure = (status: number, error: string) => {
    if (!framed) return Response.json({ error }, { status, headers });
    const nonce = randomBytes(24).toString('base64');
    const message = JSON.stringify({ type: EXPORT_DOWNLOAD_MESSAGE, requestId, error }).replace(/</g, '\\u003c');
    const origin = JSON.stringify(new URL(process.env.NEXTAUTH_URL || request.url).origin).replace(/</g, '\\u003c');
    // No same-origin privilege, navigation, forms or arbitrary scripts. The
    // parent verifies this frame's window and request ID before displaying copy.
    return new Response(`<!doctype html><meta charset="utf-8"><script nonce="${nonce}">parent.postMessage(${message}, ${origin});</script>`, {
      status,
      headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'self'` },
    });
  };
  try {
    if (!sameOrigin(request)) return failure(403, 'EXPORT_REQUIRES_SAME_ORIGIN');

    const user = await getCurrentUser();
    if (!user?.tenant || user.user_type !== 'internal') return failure(401, 'IMPORT_EXPORT_PERMISSION_DENIED');
    if (!(await hasPermission(user, 'import_export', 'manage'))) {
      return failure(403, 'IMPORT_EXPORT_PERMISSION_DENIED');
    }

    const { exportJobId } = await params;
    const requested = new URL(request.url).searchParams.get('artifact') ?? 'amp';
    if (requested !== 'amp' && requested !== 'csv') return failure(400, 'EXPORT_ARTIFACT_UNKNOWN');

    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      const repository = new TenantExportJobRepository(knex, user.tenant!);
      const record = await repository.get(exportJobId);
      if (!record) return failure(404, 'EXPORT_NOT_FOUND');
      if (record.state === 'queued' || record.state === 'running') return failure(409, 'EXPORT_NOT_FINISHED');
      if (record.state === 'cancelled') return failure(409, 'EXPORT_CANCELLED');
      if (record.state === 'failed') return failure(409, 'EXPORT_FAILED');
      if (record.state === 'expired') return failure(410, 'EXPORT_EXPIRED');
      if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
        return failure(410, 'EXPORT_EXPIRED');
      }

      const artifact = record.artifacts.find(candidate => candidate.kind === requested);
      if (!artifact) return failure(404, 'EXPORT_ARTIFACT_NOT_FOUND');

      let stream: Readable;
      try {
        stream = await new StorageService().getTenantExportArtifactReadStream(artifact.fileId, exportJobId, artifact.kind);
      } catch {
        return failure(410, 'EXPORT_ARTIFACT_UNAVAILABLE');
      }
      // Attribution is part of the export's record, so it is written before the
      // first byte leaves rather than after a download the client may abandon.
      try {
        await repository.recordDownload(exportJobId, artifact.kind, user.user_id);
      } catch (error) {
        stream.destroy();
        throw error;
      }
      if (request.signal.aborted) stream.destroy();
      else request.signal.addEventListener('abort', () => stream.destroy(), { once: true });

      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        headers: {
          ...headers,
          ...(framed ? { 'Content-Security-Policy': "sandbox allow-downloads; default-src 'none'; frame-ancestors 'self'" } : {}),
          'Content-Type': MEDIA_TYPES[artifact.kind],
          'Content-Length': String(artifact.size),
          'Content-Disposition': `attachment; filename="${artifact.fileName.replace(/[^\w.\-]/g, '_')}"`,
          'X-Artifact-Sha256': artifact.sha256,
        },
      });
    });
  } catch (error) {
    console.error('Tenant export download failed', error);
    return failure(500, 'EXPORT_DOWNLOAD_FAILED');
  }
}
