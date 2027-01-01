import type { NextRequest } from 'next/server';
import { ApiInventoryController } from 'server/src/lib/api/controllers/ApiInventoryController';

const controller = new ApiInventoryController('vendor_bill');

export async function GET(request: NextRequest) {
  return controller.listVendorBills()(request);
}

export async function POST(request: NextRequest) {
  return controller.createVendorBill()(request);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
