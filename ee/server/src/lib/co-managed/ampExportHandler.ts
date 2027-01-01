import { authorizeAmpWorkspaceExport } from 'server/src/lib/co-managed/ampExportAuthorization';
import { isCoManagedSharedWorkError, assertCoManagedSessionUnexpired } from '@alga-psa/co-managed/sharedWorkIdentity';
import { getSession } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import { withCoManagedExportAdmin } from '@alga-psa/co-managed/exportAuthorization';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { AmpExportService, type AmpExportResult } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { packageDownloadStream } from 'server/src/lib/migrations/packageDownload';
import { coManagedBrowserActor } from 'server/src/lib/co-managed/browserActor';

const headers = {
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "sandbox; default-src 'none'",
};

/** Enterprise edition serves the export; the community stub reports `available: false`. */
export const ampWorkspaceExportAvailability = Object.freeze({ available: true as boolean });

/** Same-origin only. The screen's form posts with target="_blank" rel="noopener", so the browser sends
 * `Origin: null` for an otherwise same-origin navigation: a present non-null Origin must match exactly;
 * a null/absent one is accepted only when Sec-Fetch-Site proves a same-origin or user navigation. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (site === 'cross-site') return false;
  if (origin && origin !== 'null') return origin === new URL(process.env.NEXTAUTH_URL || request.url).origin;
  return site === 'same-origin' || site === 'none';
}

/**
 * Browser-session workspace export as one AMP 2.0.0 package (`data.sqlite` plus content-addressed
 * attachments). The tenant comes from the verified session, never from the request. Admission is
 * the co-managed export-admin boundary: it runs before any row is read, is retained while the
 * snapshot is captured, and is re-entered before a byte is streamed. The package is written to
 * private temporary disk, streamed with its length, and deleted when the download ends.
 */
export async function handleCoManagedAmpExport(request: Request): Promise<Response> {
  const failure = (status: number, code: string) => Response.json({ error: code }, { status, headers });
  let result: AmpExportResult | undefined;
  try {
    if (!sameOrigin(request)) return failure(403, 'Export requires a same-origin request.');
    const user = await getCurrentUser();
    const session = await getSession();
    if (!user?.tenant || user.user_type !== 'internal' || !session?.session_id) return failure(401, 'Sign in to your customer workspace to export.');
    const { knex } = await createTenantKnex(user.tenant);
    const actor = await coManagedBrowserActor(user, user.tenant);
    const exported = await withCoManagedExportAdmin(knex, actor, (_retained, verified, subject) =>
      new AmpExportService(knex, verified.tenant).exportWorkspace((snapshot, rows) => authorizeAmpWorkspaceExport(snapshot, verified, subject, rows)));
    result = exported;
    // Download admission: current authority and an unexpired session are re-checked after the long capture.
    await withCoManagedExportAdmin(knex, actor, async (retained, verified) => { await assertCoManagedSessionUnexpired(retained, verified); });
    const stream = packageDownloadStream(exported, request.signal);
    result = undefined; // the stream now owns deletion
    return new Response(stream, {
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.alga.amp+zip',
        'Content-Length': String(exported.size),
        'Content-Disposition': `attachment; filename="workspace-${exported.manifest.package_id}.amp"`,
        'X-AMP-Package-Id': exported.manifest.package_id,
      },
    });
  } catch (error) {
    await result?.dispose().catch(() => {});
    return isCoManagedSharedWorkError(error)
      ? failure(403, 'Export access or workspace content changed. Refresh your workspace and try again.')
      : failure(503, 'The workspace package could not be prepared. Try again from your workspace.');
  }
}
