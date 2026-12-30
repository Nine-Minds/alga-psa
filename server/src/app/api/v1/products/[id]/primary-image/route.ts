/**
 * PUT /api/v1/products/{id}/primary-image - Choose which attached image shows the product
 */

import { ApiProductController } from '@/lib/api/controllers/ApiProductController';

const controller = new ApiProductController();

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const req = request as any;
  req.params = params;
  return controller.setPrimaryImage()(req);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
