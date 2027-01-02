/**
 * Project Task External Link Item API Routes
 * PATCH  /api/v1/projects/tasks/{taskId}/external-links/{linkId}
 * DELETE /api/v1/projects/tasks/{taskId}/external-links/{linkId}
 */
import { ApiProjectExternalLinkController } from 'server/src/lib/api/controllers/ApiProjectExternalLinkController';

const controller = new ApiProjectExternalLinkController();

export const PATCH = controller.updateExternalLink('task');
export const DELETE = controller.deleteExternalLink('task');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
