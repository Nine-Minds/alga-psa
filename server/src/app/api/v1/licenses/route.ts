/**
 * Software licenses collection endpoint (F051)
 * Path: /api/v1/licenses
 */

import { ApiLicenseController } from '@/lib/api/controllers/ApiLicenseController';
import { handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { withApiKeyRouteAuth } from '@/lib/api/middleware/withApiKeyRouteAuth';

const controller = new ApiLicenseController();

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
