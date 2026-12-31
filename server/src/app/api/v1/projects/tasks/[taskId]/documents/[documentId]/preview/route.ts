/**
 * GET /api/v1/projects/tasks/{taskId}/documents/{documentId}/preview - Serve the cached preview image
 */

import { ApiProjectTaskDocumentController } from '@/lib/api/controllers/ApiProjectTaskDocumentController';

const controller = new ApiProjectTaskDocumentController();

export const GET = controller.downloadVariant('preview');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
