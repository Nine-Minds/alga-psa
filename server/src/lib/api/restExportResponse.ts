import { setTimeout as pause } from 'node:timers/promises';
import { NextResponse } from 'next/server';
import { runWithTenant } from '@alga-psa/db';
import {
  RecordsExportRequestError,
  createRecordsExport,
  getRecordsExportStatus,
  type RecordsExportViewer,
} from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import type { IUserWithRoles, RecordsExportStatus } from '@alga-psa/types';
import { getConnection } from '../db/db';
import { serveExportArtifact } from '../migrations/exportDownload';
import { createSuccessResponse, type ApiContext } from './middleware/apiMiddleware';
import { ConflictError, ForbiddenError, NotFoundError, PayloadTooLargeError, ValidationError } from './middleware/apiErrors';

/** How long a request waits for its file before it answers with the address to fetch it from. */
const WAIT_MS = 20_000;
const POLL_MS = 250;

export interface RestExport {
  source: string;
  format: 'csv' | 'json';
  params: Record<string, unknown>;
}

export function exportViewer(context: ApiContext): RecordsExportViewer {
  return { user: { ...context.user, tenant: context.tenant } as unknown as IUserWithRoles, apiKeyId: context.apiKeyId };
}

/** What `GET /api/v1/exports/{id}` says, and the body of a 202. */
export function restExportStatus(status: RecordsExportStatus) {
  const address = `/api/v1/exports/${status.exportJobId}`;
  return {
    export_id: status.exportJobId,
    status: status.state,
    rows: status.rows,
    status_url: address,
    download_url: `${address}/download`,
    ...(status.expiresAt ? { expires_at: status.expiresAt } : {}),
    ...(status.failureCode ? { failure_code: status.failureCode } : {}),
  };
}

/** The service's refusals in the words of the API. */
export async function answeringRefusals<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof RecordsExportRequestError)) throw error;
    switch (error.code) {
      case 'permission': throw new ForbiddenError(error.message);
      case 'not_found': throw new NotFoundError(error.message);
      case 'invalid': throw new ValidationError(error.message);
      default: throw new ConflictError(error.message, { reason: error.code, ...(error.exportJobId ? { export_id: error.exportJobId } : {}) });
    }
  }
}

/** The stored file as a response, or the reason there is none. */
export function exportFile(request: Request, viewer: RecordsExportViewer, exportJobId: string, format: 'csv' | 'json'): Promise<Response> {
  return serveExportArtifact({
    viewer, exportJobId, kind: format === 'json' ? 'records_json' : 'records_csv', request,
    failure: (status, code) => NextResponse.json({ error: { code, message: 'This export cannot be downloaded.' } }, { status }),
  });
}

function failed({ failureCode }: RecordsExportStatus): Error {
  if (failureCode === 'permission_denied' || failureCode === 'requester_unavailable') return new ForbiddenError('Permission denied: Cannot export these records');
  if (failureCode === 'limit' || failureCode === 'too_large') return new PayloadTooLargeError('There are too many records for one export. Narrow the filters.');
  return new Error(`The export failed: ${failureCode}`);
}

const waitsForFile = (request: Request): boolean =>
  new URL(request.url).searchParams.get('async') !== 'true'
  && !/\brespond-async\b/i.test(request.headers.get('prefer') ?? '');

/**
 * Starts a REST export in the background and answers with its file when that is ready in time, exactly as when the
 * request wrote it; otherwise with 202 and where to fetch it. A second export of the same collection by the same
 * person waits for the first one, and is refused when its time is up.
 */
export async function restExportResponse(
  request: Request, context: ApiContext, { source, format, params }: RestExport,
): Promise<NextResponse> {
  const { tenant } = context;
  const knex = await getConnection(tenant);
  const viewer = exportViewer(context);
  const deadline = Date.now() + (waitsForFile(request) ? WAIT_MS : 0);
  const start = () => createRecordsExport(knex, tenant, viewer.user, {
    source, format, params, origin: 'api', apiKeyId: context.apiKeyId, viaPrincipalUserId: context.viaPrincipalUserId ?? undefined,
  });

  return answeringRefusals(() => runWithTenant(tenant, async () => {
    let exportJobId: string | undefined;
    while (!exportJobId) {
      try {
        ({ exportJobId } = await start());
      } catch (error) {
        if (!(error instanceof RecordsExportRequestError) || error.code !== 'already_running' || Date.now() >= deadline) throw error;
        await pause(POLL_MS);
      }
    }

    const repository = new TenantExportJobRepository(knex, tenant);
    while (Date.now() < deadline && ['queued', 'running'].includes((await repository.get(exportJobId))!.state)) await pause(POLL_MS);
    const status = await getRecordsExportStatus(knex, tenant, viewer, exportJobId);
    if (status.state === 'failed') throw failed(status);
    if (status.state !== 'completed') {
      const answer = restExportStatus(status);
      return createSuccessResponse(answer, 202, undefined, undefined, { Location: answer.status_url });
    }

    const file = await exportFile(request, viewer, exportJobId, format);
    const headers = new Headers(file.headers);
    if (file.ok && format === 'csv') headers.set('Content-Type', 'text/csv');
    if (file.ok && format === 'json') headers.delete('Content-Disposition');
    return new NextResponse(file.body, { status: file.status, headers });
  }));
}
