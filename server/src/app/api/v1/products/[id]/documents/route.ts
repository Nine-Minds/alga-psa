/**
 * GET /api/v1/products/{id}/documents - List the files attached to a product
 */

import { ApiProductController } from '@/lib/api/controllers/ApiProductController';

const controller = new ApiProductController();

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const req = request as any;
  req.params = params;
  return controller.listDocuments()(req);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
