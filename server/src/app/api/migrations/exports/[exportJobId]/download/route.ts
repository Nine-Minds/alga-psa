import { randomBytes } from 'node:crypto';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { EXPORT_DOWNLOAD_HEADERS as headers, isExportArtifactKind, serveExportArtifact } from '@/lib/migrations/exportDownload';
import { EXPORT_DOWNLOAD_MESSAGE, EXPORT_DOWNLOAD_REQUEST, EXPORT_DOWNLOAD_REQUEST_PATTERN } from '@alga-psa/ui/lib/exportDownloadProtocol';

export const runtime = 'nodejs';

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
 * The browser's way to a stored export: a session and a same-origin request.
 * `serveExportArtifact` decides whether this user may have it.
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

    const { exportJobId } = await params;
    const requested = new URL(request.url).searchParams.get('artifact') ?? 'amp';
    if (!isExportArtifactKind(requested)) return failure(400, 'EXPORT_ARTIFACT_UNKNOWN');

    return await serveExportArtifact({ viewer: { user }, exportJobId, kind: requested, request, framed, failure });
  } catch (error) {
    console.error('Tenant export download failed', error);
    return failure(500, 'EXPORT_DOWNLOAD_FAILED');
  }
}
