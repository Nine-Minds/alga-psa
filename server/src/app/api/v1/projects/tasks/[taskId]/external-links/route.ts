/**
 * Project Task External Link API Routes
 * GET    /api/v1/projects/tasks/{taskId}/external-links - List external links
 * POST   /api/v1/projects/tasks/{taskId}/external-links - Add an external link
 */
import { ApiProjectExternalLinkController } from 'server/src/lib/api/controllers/ApiProjectExternalLinkController';

const controller = new ApiProjectExternalLinkController();

export const GET = controller.listExternalLinks('task');
export const POST = controller.createExternalLink('task');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
