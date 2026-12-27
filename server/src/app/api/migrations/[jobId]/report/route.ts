import { serializeCsvRow } from '@alga-psa/core/csvParser';
import { MigrationReportService, exclusionCsvRows } from '@/lib/migrations/MigrationReportService';
import { isTenantImportJob } from '@/lib/migrations/types';
import { NextResponse } from 'next/server';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';

export async function GET(request: Request, { params }: { params: Promise<{ jobId: string }> }) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'read'))) return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  const { jobId } = await params; const { knex } = await createTenantKnex(user.tenant); const db = tenantDb(knex, user.tenant);
  const job = await db.table('migration_jobs').where({ migration_job_id: jobId }).first();
  // A records import is shown only to the person who started it, in the screen it came from.
  // A whole tenant's package is no business of a client-portal user.
  if (!job || job.records_import || (isTenantImportJob(job) && user.user_type !== 'internal')) return NextResponse.json({ error: 'MIGRATION_NOT_FOUND' }, { status: 404 });
  const rows = await db.table('migration_staged_records').where({ migration_job_id: jobId }).select('entity_type', 'package_record_id', 'source_record_id', 'validation_state', 'validation_errors');
  const format = new URL(request.url).searchParams.get('format') ?? 'json';
  if (format === 'csv') {
    const report = await new MigrationReportService(knex, user.tenant).getPreflightReport(jobId);
    // Type-level exclusions have no record IDs, but keep the same five columns.
    const csv = ['entity_type,package_record_id,source_record_id,validation_state,validation_errors', ...[
      ...rows.map(row => [row.entity_type, row.package_record_id, row.source_record_id, row.validation_state, JSON.stringify(row.validation_errors)]),
      ...(await exclusionCsvRows(report)).map(row => [row.entity_type, '', '', 'excluded',
        JSON.stringify([{ code: row.code, message: row.message, atSource: row.record_count === '' ? null : row.record_count }])]),
    ].map(line => serializeCsvRow(line, { quote: 'always' }))].join('\n');
    return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="amp-preflight-${jobId}.csv"` } });
  }
  return NextResponse.json({ job, records: rows });
}
