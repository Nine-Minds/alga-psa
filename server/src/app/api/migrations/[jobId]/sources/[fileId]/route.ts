import { canReadPrices, sourceContainsPrices } from '@/lib/migrations/migrationPriceAccess';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { StorageService } from '@alga-psa/storage/StorageService';
import { isTenantImportJob } from '@alga-psa/jobs/lib/migrations/types';
import { logMigrationUploadFailure } from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';

export const runtime = 'nodejs';

/**
 * `GET /api/migrations/<jobId>/sources/<fileId>` — one of a job's source files.
 *
 * Pulled files are the operator's evidence of what the source returned, and an
 * uploaded one is the file they sent; both are downloadable here, and neither
 * is a document, so the documents route cannot serve them. The authorisation is
 * the job's: `import_export:read` in the caller's tenant, and the file id must
 * be one this job names — an id from another job, or from anywhere else, reads
 * as not found. Rate-bearing files also require `billing:read`.
 *
 * An AMP upload of a whole Alga tenant is a different kind of evidence: the
 * archive a tenant import (or an earlier `transfer_handoff`) retains holds that
 * tenant's entire book of business, so it is served only to an internal principal who
 * still holds `import_export:manage`, and every read of it is audited.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ jobId: string; fileId: string }> },
) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'read'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }
  const { jobId, fileId } = await params;
  try {
    return await runWithTenant(user.tenant, async () => {
      const { knex } = await createTenantKnex(user.tenant!);
      const job = await tenantDb(knex, user.tenant!)
        .table('migration_jobs')
        .where({ migration_job_id: jobId })
        .first('source_file_ids', 'source_file_id', 'source_type', 'source_system', 'price_book_id', 'failure_code', 'created_target', 'records_import', 'entity_type');
      // A records import's file may name records this caller cannot see.
      if (!job || job.records_import) return NextResponse.json({ error: 'AMP_SOURCE_FILES_UNKNOWN' }, { status: 404 });
      // The archive of a whole tenant, whether it is under review, handed off or admitted.
      const wholeTenant = job.source_type === 'amp' && (job.failure_code === 'transfer_handoff' || job.created_target || isTenantImportJob(job));
      if (wholeTenant && (user.user_type !== 'internal' || !(await hasPermission(user, 'import_export', 'manage')))) {
        return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
      }
      const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
      const ids = new Set<string>([
        ...(Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : []),
        ...(typeof job.source_file_id === 'string' ? [job.source_file_id] : []),
      ]);
      if (!ids.has(fileId)) {
        return NextResponse.json({ error: 'AMP_SOURCE_FILES_UNKNOWN' }, { status: 404 });
      }
      const metadata = await StorageService.getFileMetadata(fileId);
      if (sourceContainsPrices(job, metadata.original_name) && !(await canReadPrices(user))) {
        return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
      }
      if (wholeTenant) {
        await tenantDb(knex, user.tenant!).table('audit_logs').insert({
          tenant: user.tenant!, audit_id: randomUUID(), user_id: user.user_id,
          operation: 'amp_migration_source_downloaded', table_name: 'migration_jobs', record_id: jobId,
          timestamp: knex.fn.now(), changed_data: {}, details: { file_id: fileId },
        });
      }
      // An instance method, not a static one: the provider is resolved per
      // service instance.
      const stream = await new StorageService().getFileReadStream(fileId);
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        headers: {
          'content-type': metadata.mime_type || 'application/octet-stream',
          'content-disposition': `attachment; filename="${encodeURIComponent(String(metadata.original_name))}"`,
          'content-length': String(metadata.file_size ?? ''),
        },
      });
    });
  } catch (error) {
    logMigrationUploadFailure('/api/migrations/[jobId]/sources/[fileId]', user.tenant, error);
    return NextResponse.json({ error: 'AMP_SOURCE_FILES_UNKNOWN' }, { status: 404 });
  }
}
