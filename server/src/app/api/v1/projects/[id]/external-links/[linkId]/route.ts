/**
 * Project External Link Item API Routes
 * PATCH  /api/v1/projects/{id}/external-links/{linkId}
 * DELETE /api/v1/projects/{id}/external-links/{linkId}
 */
import { ApiProjectExternalLinkController } from 'server/src/lib/api/controllers/ApiProjectExternalLinkController';

const controller = new ApiProjectExternalLinkController();

export const PATCH = controller.updateExternalLink('project');
export const DELETE = controller.deleteExternalLink('project');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
