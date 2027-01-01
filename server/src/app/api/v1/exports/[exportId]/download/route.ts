/**
 * Export Download API Route
 * GET /api/v1/exports/[exportId]/download - The file of a finished export
 */

import { ApiExportController } from 'server/src/lib/api/controllers/ApiExportController';

const controller = new ApiExportController();

export const GET = controller.download();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
