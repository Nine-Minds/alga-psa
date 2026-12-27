/**
 * Inbound Webhook Delivery Detail API Route
 * GET /api/v1/inbound-webhooks/{id}/deliveries/{deliveryId} - Get inbound webhook delivery
 */

import { NextResponse } from 'next/server';
import { scrubDeliveryResponse } from '@/lib/inboundWebhooks/headerFilter';

import { getInboundDelivery } from '@/lib/actions/inboundWebhookActions';
import {
  createServerActionErrorResponse,
  handleApiError,
  isServerActionErrorResult,
  NotFoundError,
} from 'server/src/lib/api/middleware/apiMiddleware';
import { runWithApiKeyOrSession } from 'server/src/lib/api/middleware/runWithApiKeyOrSession';

type RouteContext = {
  params: Promise<{ id: string; deliveryId: string }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const { id, deliveryId } = await context.params;
    const delivery = await runWithApiKeyOrSession(request, () => getInboundDelivery(deliveryId));
    if (isServerActionErrorResult(delivery)) {
      return createServerActionErrorResponse(delivery);
    }

    if (!delivery || delivery.inboundWebhookId !== id) {
      throw new NotFoundError('Inbound delivery not found');
    }

    return NextResponse.json({ data: scrubDeliveryResponse(delivery) });
  } catch (error) {
    return handleApiError(error);
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
