/**
 * Checkout ledger collection endpoint (F070 / S35)
 * Path: /api/v1/checkouts
 */

import { ApiCheckoutController } from '@/lib/api/controllers/ApiCheckoutController';
import { handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { withApiKeyRouteAuth } from '@/lib/api/middleware/withApiKeyRouteAuth';

const controller = new ApiCheckoutController();

export const GET = withApiKeyRouteAuth(async (request) => {
  try {
    return await controller.list(request as any);
  } catch (error) {
    return handleApiError(error);
  }
});

export const POST = withApiKeyRouteAuth(async (request) => {
  try {
    return await controller.create(request as any);
  } catch (error) {
    return handleApiError(error);
  }
});

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
