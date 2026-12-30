/**
 * Billable Periods API Route
 * GET /api/v1/invoices/billable-periods - List one client's uninvoiced periods, one entry per invoice
 */

import { ApiInvoiceController } from 'server/src/lib/api/controllers/ApiInvoiceController';

const controller = new ApiInvoiceController();

export async function GET(request: Request) {
  return controller.listBillablePeriods()(request as any);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
