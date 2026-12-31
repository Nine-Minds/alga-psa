/**
 * Project Task By External Link Lookup
 * GET /api/v1/projects/tasks/by-external-link?system=…&external_id=…&external_parent_id=…&realm=…
 *
 * Returns the task plus the matching link, or 404 when no task carries that external
 * record. Without `realm`, a record linked to different tasks on different sites answers
 * 409 ambiguous_external_link.
 */
import { ApiProjectExternalLinkController } from 'server/src/lib/api/controllers/ApiProjectExternalLinkController';

const controller = new ApiProjectExternalLinkController();

export const GET = controller.findByExternalLink('task');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
