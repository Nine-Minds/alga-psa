/**
 * Import Ordered Quote API Route
 * POST /api/v1/quotes/import-ordered - Import a quote already ordered in an outside quoting tool
 */

import { ApiQuoteController } from 'server/src/lib/api/controllers/ApiQuoteController';

const controller = new ApiQuoteController();

export async function POST(request: Request) {
  return controller.importOrdered()(request as any);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
