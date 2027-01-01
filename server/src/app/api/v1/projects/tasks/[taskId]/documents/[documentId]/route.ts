/**
 * GET /api/v1/projects/tasks/{taskId}/documents/{documentId} - Download a file attached to a task
 */

import { ApiProjectTaskDocumentController } from '@/lib/api/controllers/ApiProjectTaskDocumentController';

const controller = new ApiProjectTaskDocumentController();

export const GET = controller.download();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
