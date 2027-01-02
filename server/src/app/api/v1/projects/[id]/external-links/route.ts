/**
 * Project External Link API Routes
 * GET    /api/v1/projects/{id}/external-links - List external links
 * POST   /api/v1/projects/{id}/external-links - Add an external link
 */
import { ApiProjectExternalLinkController } from 'server/src/lib/api/controllers/ApiProjectExternalLinkController';

const controller = new ApiProjectExternalLinkController();

export const GET = controller.listExternalLinks('project');
export const POST = controller.createExternalLink('project');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
