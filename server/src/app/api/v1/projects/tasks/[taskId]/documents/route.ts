/**
 * Project Task Documents API Routes
 * GET  /api/v1/projects/tasks/{taskId}/documents - List the files attached to a task
 * POST /api/v1/projects/tasks/{taskId}/documents - Attach a file (multipart/form-data)
 */

import { ApiProjectTaskDocumentController } from '@/lib/api/controllers/ApiProjectTaskDocumentController';

const controller = new ApiProjectTaskDocumentController();

export const GET = controller.list();
export const POST = controller.upload();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
