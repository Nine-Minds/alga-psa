import { NextResponse } from 'next/server';
import { createTenantKnex } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { packageDownloadStream } from '@/lib/migrations/packageDownload';

export const runtime = 'nodejs';

/**
 * Alga → AMP export of the supported entities for the caller's tenant. Downloading a
 * package requires import_export:manage — an export contains the whole book
 * of business, which is more than read access to any one entity implies.
 */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }

  const { knex } = await createTenantKnex(user.tenant);
  const exporter = new AmpExportService(knex, user.tenant);
  const result = await exporter.exportTenant();

  return new Response(packageDownloadStream(result, request.signal), {
    headers: {
      'content-type': 'application/vnd.alga.amp+zip',
      'content-length': String(result.size),
      'content-disposition': `attachment; filename="alga-export-${result.manifest.package_id}.amp"`,
      'x-amp-package-id': result.manifest.package_id,
      'x-amp-row-counts': JSON.stringify(result.rowCounts),
    },
  });
}
