/**
 * Software license seat check-in endpoint (F051)
 * Path: /api/v1/licenses/[id]/seats/[checkoutId]/checkin
 */

import { ApiLicenseController } from '@/lib/api/controllers/ApiLicenseController';
import { handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { withApiKeyRouteAuth } from '@/lib/api/middleware/withApiKeyRouteAuth';

const controller = new ApiLicenseController();

export const POST = withApiKeyRouteAuth<{ id: string; checkoutId: string }>(async (request, { params }) => {
  try {
    const resolvedParams = await params;
    const req = request as any;
    req.params = resolvedParams;
    return await controller.checkInSeat(req, resolvedParams);
  } catch (error) {
    return handleApiError(error);
  }
});

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
