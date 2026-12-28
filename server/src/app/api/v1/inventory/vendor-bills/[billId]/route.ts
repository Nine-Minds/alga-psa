import type { NextRequest } from 'next/server';
import { ApiInventoryController } from 'server/src/lib/api/controllers/ApiInventoryController';

const controller = new ApiInventoryController('vendor_bill');

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ billId: string }> },
) {
  const req = request as NextRequest & { params: typeof params };
  req.params = params;
  return controller.getVendorBill()(req);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
