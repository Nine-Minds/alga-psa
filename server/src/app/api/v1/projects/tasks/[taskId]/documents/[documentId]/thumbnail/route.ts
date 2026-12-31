/**
 * GET /api/v1/projects/tasks/{taskId}/documents/{documentId}/thumbnail - Serve the cached thumbnail image
 */

import { ApiProjectTaskDocumentController } from '@/lib/api/controllers/ApiProjectTaskDocumentController';

const controller = new ApiProjectTaskDocumentController();

export const GET = controller.downloadVariant('thumbnail');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
