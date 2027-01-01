import { ApiInventoryController } from 'server/src/lib/api/controllers/ApiInventoryController';

const controller = new ApiInventoryController('purchase_order');

export async function PUT(request: Request, { params }: { params: Promise<{ poId: string; lineId: string }> }) {
  const req = request as any;
  req.params = params;
  return controller.updatePurchaseOrderLine()(req);
}

export async function DELETE(request: Request, { params }: { params: Promise<{ poId: string; lineId: string }> }) {
  const req = request as any;
  req.params = params;
  return controller.removePurchaseOrderLine()(req);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
