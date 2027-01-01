/**
 * Export API Route
 * GET /api/v1/exports/[exportId] - Status of an export the caller started
 * DELETE /api/v1/exports/[exportId] - Cancel it
 */

import { ApiExportController } from 'server/src/lib/api/controllers/ApiExportController';

const controller = new ApiExportController();

export const GET = controller.status();
export const DELETE = controller.cancel();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
