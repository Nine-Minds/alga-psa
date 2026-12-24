/**
 * DELETE /api/v1/products/{id}/documents/{documentId} - Detach a file; the document stays in the library
 */

import { ApiProductController } from '@/lib/api/controllers/ApiProductController';

const controller = new ApiProductController();

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; documentId: string }> }) {
  const req = request as any;
  req.params = params;
  return controller.removeDocument()(req);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
