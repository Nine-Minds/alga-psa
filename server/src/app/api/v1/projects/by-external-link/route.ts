/**
 * Project By External Link Lookup
 * GET /api/v1/projects/by-external-link?system=…&external_id=…&external_parent_id=…&realm=…
 *
 * Returns the project plus the matching link, or 404 when no project carries that external
 * record. Without `realm`, a record linked to different projects on different sites answers
 * 409 ambiguous_external_link.
 */
import { ApiProjectExternalLinkController } from 'server/src/lib/api/controllers/ApiProjectExternalLinkController';

const controller = new ApiProjectExternalLinkController();

export const GET = controller.findByExternalLink('project');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
