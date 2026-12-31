import { Readable } from 'node:stream';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { StorageService } from '@alga-psa/storage/StorageService';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { ownsRecordsExport, type RecordsExportViewer } from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import type { TenantExportFormat } from '@/lib/migrations/types';

export const EXPORT_DOWNLOAD_HEADERS = {
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "sandbox; default-src 'none'",
};

const MEDIA_TYPES: Record<TenantExportFormat, string> = {
  amp: 'application/vnd.alga.amp+zip',
  csv: 'application/zip',
  records_csv: 'text/csv; charset=utf-8',
  records_json: 'application/json',
};

export function isExportArtifactKind(kind: string): kind is TenantExportFormat {
  return Object.hasOwn(MEDIA_TYPES, kind);
}

/**
 * Stream one stored artifact of a completed export, for the browser route and the REST API alike.
 *
 * Permission, user type, tenant and expiry are all re-checked here rather than
 * trusted from when the export ran, and the tenant comes from the caller's
 * identity, never from the URL. An export of the whole tenant takes
 * `import_export:manage`; a list or REST export goes only to the person (and
 * key) that started it, while they may still read its records. The bytes are
 * streamed straight from the storage provider, so a 1 GiB package is never held
 * in memory.
 */
export async function serveExportArtifact(input: {
  viewer: RecordsExportViewer;
  exportJobId: string;
  kind: TenantExportFormat;
  request: Request;
  framed?: boolean;
  failure: (status: number, error: string) => Response;
}): Promise<Response> {
  const { viewer, exportJobId, kind, request, framed, failure } = input;
  const tenant = viewer.user.tenant;
  return runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex(tenant);
    const repository = new TenantExportJobRepository(knex, tenant);
    const wholeTenant = kind === 'amp' || kind === 'csv';
    if (wholeTenant && (viewer.apiKeyId !== undefined || !await hasPermission(viewer.user, 'import_export', 'manage'))) {
      return failure(403, 'IMPORT_EXPORT_PERMISSION_DENIED');
    }
    const record = await repository.get(exportJobId);
    if (!record) return failure(404, 'EXPORT_NOT_FOUND');
    if (!wholeTenant && !await ownsRecordsExport(knex, tenant, viewer, record)) {
      return failure(403, 'IMPORT_EXPORT_PERMISSION_DENIED');
    }
    if (record.state === 'queued' || record.state === 'running') return failure(409, 'EXPORT_NOT_FINISHED');
    if (record.state === 'cancelled') return failure(409, 'EXPORT_CANCELLED');
    if (record.state === 'failed') return failure(409, 'EXPORT_FAILED');
    if (record.state === 'expired') return failure(410, 'EXPORT_EXPIRED');
    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) return failure(410, 'EXPORT_EXPIRED');

    const artifact = record.artifacts.find(candidate => candidate.kind === kind);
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
      await repository.recordDownload(exportJobId, artifact.kind, viewer.user.user_id);
    } catch (error) {
      stream.destroy();
      throw error;
    }
    if (request.signal.aborted) stream.destroy();
    else request.signal.addEventListener('abort', () => stream.destroy(), { once: true });

    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
      headers: {
        ...EXPORT_DOWNLOAD_HEADERS,
        ...(framed ? { 'Content-Security-Policy': "sandbox allow-downloads; default-src 'none'; frame-ancestors 'self'" } : {}),
        'Content-Type': MEDIA_TYPES[artifact.kind],
        'Content-Length': String(artifact.size),
        'Content-Disposition': `attachment; filename="${artifact.fileName.replace(/[^\w.\-]/g, '_')}"`,
        'X-Artifact-Sha256': artifact.sha256,
      },
    });
  });
}
