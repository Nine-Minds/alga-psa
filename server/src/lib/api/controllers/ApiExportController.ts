/**
 * The exports a REST caller started: `GET /api/v1/{contacts,projects,...}/export` answers 202 with these addresses
 * when a file takes longer than the request waits. An export is the caller's own and needs the key that started it.
 */

import { NextRequest, NextResponse } from 'next/server';
import { cancelRecordsExport, getRecordsExportStatus } from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import { getConnection } from '../../db/db';
import { createSuccessResponse, handleApiError, type AuthenticatedApiContext } from '../middleware/apiMiddleware';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { answeringRefusals, exportFile, exportViewer, restExportStatus } from '../restExportResponse';
import { ApiBaseController } from './ApiBaseController';

type ExportRoute = { params: Promise<{ exportId: string }> };

export class ApiExportController extends ApiBaseController {
  constructor() {
    // No resource of its own: every export is checked against the records it holds.
    super({} as any, { resource: '' });
  }

  private answer(work: (context: AuthenticatedApiContext, exportId: string, req: NextRequest) => Promise<Response>) {
    return async (req: NextRequest, { params }: ExportRoute): Promise<Response> => {
      try {
        const { context } = await this.authenticate(req);
        const { exportId } = await params;
        return await runWithApiContext(context, () => answeringRefusals(() => work(context, exportId, req)));
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  status() {
    return this.answer(async (context, exportId) => createSuccessResponse(
      restExportStatus(await getRecordsExportStatus(await getConnection(context.tenant), context.tenant, exportViewer(context), exportId)),
    ));
  }

  cancel() {
    return this.answer(async (context, exportId) => createSuccessResponse(
      restExportStatus(await cancelRecordsExport(await getConnection(context.tenant), context.tenant, exportViewer(context), exportId)),
    ));
  }

  download() {
    return this.answer(async (context, exportId, req) => {
      const viewer = exportViewer(context);
      const { fileName } = await getRecordsExportStatus(await getConnection(context.tenant), context.tenant, viewer, exportId);
      return exportFile(req, viewer, exportId, fileName?.endsWith('.json') ? 'json' : 'csv');
    });
  }
}
