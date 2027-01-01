/**
 * NinjaOne Webhook Endpoint
 *
 * Receives and processes webhook callbacks from NinjaOne RMM platform.
 * Handles device events, alerts, and status updates.
 */

import { NextRequest, NextResponse } from 'next/server';
import { IngressBodyTooLarge, limitPublicIngress, readBoundedBody } from '@alga-psa/core/rateLimit';
import { getNinjaOneWebhookSecret } from '../../../../lib/integrations/ninjaone/webhooks/webhookSettings';
import logger from '@alga-psa/core/logger';
import { TIER_FEATURES } from '@alga-psa/types';
import {
  handleNinjaOneWebhook,
  verifyWebhookSignature,
  findIntegrationForWebhook,
  findActiveNinjaOneWebhookSecret,
} from '../../../../lib/integrations/ninjaone/webhooks/webhookHandler';
import { getWebhookAuthHeaderName, verifyWebhookRequest } from '../../../../lib/integrations/ninjaone/webhooks/webhookRegistration';
import { NinjaOneWebhookPayload } from '../../../../interfaces/ninjaone.interfaces';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';

// Disable body parsing - we need the raw body for signature verification
export const runtime = 'nodejs';

/**
 * Handle POST requests from NinjaOne webhooks
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const startTime = Date.now();

  try {
    // Get the raw body for signature verification
    const retryAfter = await limitPublicIngress(request, 'ninjaone-webhook');
    if (retryAfter !== null) {
      return NextResponse.json({ success: false, error: 'Rate limited' }, {
        status: 429, headers: { 'retry-after': String(retryAfter) },
      });
    }
    const rawBody = await readBoundedBody(request, 1024 * 1024);

    if (!rawBody.byteLength) {
      logger.warn('[NinjaOne Webhook] Empty request body');
      return NextResponse.json(
        { success: false, error: 'Empty request body' },
        { status: 400 }
      );
    }

    // Parse the payload
    let payload: NinjaOneWebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON payload' },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!Number.isSafeInteger(payload?.organizationId) || payload.organizationId <= 0) {
      logger.warn('[NinjaOne Webhook] Missing organizationId');
      return NextResponse.json(
        { success: false, error: 'Missing organizationId' },
        { status: 400 }
      );
    }

    const signature = request.headers.get('X-Ninja-Signature');
    const custom = request.headers.get(getWebhookAuthHeaderName());
    const invalidAuthentication = () => NextResponse.json(
      { success: false, error: 'Invalid authentication' }, { status: 401 },
    );
    if (!signature && !custom) return invalidAuthentication();

    const tenantHint = request.nextUrl.searchParams.get('tenant');
    // Registered URLs identify the tenant. Authenticate that integration before
    // accessing the organization mapping. Older URLs still use mapping discovery.
    let context = tenantHint === null ? await findIntegrationForWebhook(payload.organizationId) : null;
    const webhookSecret = tenantHint === null
      ? getNinjaOneWebhookSecret(context?.integration.settings)
      : await findActiveNinjaOneWebhookSecret(tenantHint);
    if (!webhookSecret || !(
      verifyWebhookRequest(request.headers, webhookSecret) ||
      (signature && verifyWebhookSignature(rawBody, signature, webhookSecret))
    )) return invalidAuthentication();
    if (tenantHint !== null) context = await findIntegrationForWebhook(payload.organizationId, tenantHint);

    if (!context) {
      return NextResponse.json({ success: true, processed: false, reason: 'Organization not mapped' });
    }

    try {
      await assertTenantTierAccess(context.tenantId, TIER_FEATURES.ADVANCED_ASSETS);
    } catch {
      logger.info('[NinjaOne Webhook] Ignoring webhook for tenant without advanced asset access', {
        organizationId: payload.organizationId,
        tenantId: context.tenantId,
      });
      return NextResponse.json(
        { success: true, processed: false, reason: 'Tier access denied' },
        { status: 200 }
      );
    }

    logger.info('[NinjaOne Webhook] Received webhook', {
      organizationId: payload.organizationId,
      activityType: payload.activityType,
      deviceId: payload.deviceId,
      type: payload.type,
      status: payload.status,
    });

    // Process the webhook asynchronously but respond quickly
    // NinjaOne expects a response within a few seconds
    const result = await handleNinjaOneWebhook(payload, context);

    const duration = Date.now() - startTime;
    logger.info('[NinjaOne Webhook] Processed webhook', {
      organizationId: payload.organizationId,
      activityType: payload.activityType,
      result,
      duration,
    });

    return NextResponse.json({
      success: result.success,
      processed: result.processed,
      action: result.action,
    });

  } catch (error) {
    const duration = Date.now() - startTime;
    if (error instanceof IngressBodyTooLarge) {
      return NextResponse.json({ success: false, error: 'Payload too large' }, { status: 413 });
    }

    logger.error('[NinjaOne Webhook] Error processing webhook', {
      duration,
    });

    // Return 500 for unexpected errors - NinjaOne will retry
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * Handle GET requests - health check for webhook endpoint
 */
export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    status: 'healthy',
    endpoint: 'ninjaone-webhook',
    timestamp: new Date().toISOString(),
  });
}

/**
 * Handle OPTIONS requests for CORS preflight
 */
export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Ninja-Signature',
      'Access-Control-Max-Age': '86400',
    },
  });
}
