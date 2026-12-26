/**
 * NinjaOne Webhook Endpoint
 *
 * Receives and processes webhook callbacks from NinjaOne RMM platform.
 * Handles device events, alerts, and status updates.
 */

import { NextRequest, NextResponse } from 'next/server';
import logger from '@alga-psa/core/logger';
import { TIER_FEATURES } from '@alga-psa/types';
import {
  handleNinjaOneWebhook,
  verifyWebhookSignature,
  findNinjaOneWebhookIntegration,
  findNinjaOneOrganizationMapping,
  isWebhookTenantId,
  type NinjaOneWebhookIntegration,
} from '../../../../lib/integrations/ninjaone/webhooks/webhookHandler';
import { verifyWebhookRequest, hasWebhookCredentialHeader } from '../../../../lib/integrations/ninjaone/webhooks/webhookRegistration';
import { NinjaOneWebhookPayload } from '../../../../interfaces/ninjaone.interfaces';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';

// Disable body parsing - we need the raw body for signature verification
export const runtime = 'nodejs';

/**
 * Authenticate a webhook against the webhook secret of the tenant its URL
 * names. Two methods are accepted:
 * 1. Credential header - `Authorization: Bearer <secret>`, as registered via the
 *    NinjaOne webhook API, or the older X-Alga-Webhook-Secret
 * 2. HMAC signature (X-Ninja-Signature) - standard NinjaOne signature verification
 *
 * Returns null on any failure. The reason is logged here and never returned to
 * the caller, so every rejection looks the same from outside.
 */
async function authenticateWebhook(
  request: NextRequest,
  rawBody: string,
): Promise<NinjaOneWebhookIntegration | null> {
  const tenantId = request.nextUrl.searchParams.get('tenant');
  const reject = (reason: string) => {
    logger.warn('[NinjaOne Webhook] Rejected webhook', {
      reason,
      tenantId: isWebhookTenantId(tenantId) ? tenantId : undefined,
    });
    return null;
  };

  if (!isWebhookTenantId(tenantId)) {
    return reject('missing_or_malformed_tenant');
  }

  const found = await findNinjaOneWebhookIntegration(tenantId);
  if (!found) {
    return reject('no_active_integration');
  }
  if (!found.webhookSecret) {
    return reject('no_webhook_secret');
  }

  const signature = request.headers.get('X-Ninja-Signature') || '';
  const authenticated =
    verifyWebhookRequest(request.headers, found.webhookSecret) ||
    verifyWebhookSignature(rawBody, signature, found.webhookSecret);

  if (!authenticated) {
    return reject(
      signature || hasWebhookCredentialHeader(request.headers)
        ? 'invalid_credentials'
        : 'missing_credentials'
    );
  }

  return found;
}

/**
 * Handle POST requests from NinjaOne webhooks
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const startTime = Date.now();

  try {
    // Get the raw body for signature verification
    const rawBody = await request.text();

    // Authenticate before looking at the payload, so an unauthenticated caller
    // learns nothing about tenants, integrations or mapped organizations.
    const authenticated = await authenticateWebhook(request, rawBody);
    if (!authenticated) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const { tenantId, integration } = authenticated;

    if (!rawBody) {
      logger.warn('[NinjaOne Webhook] Empty request body', { tenantId });
      return NextResponse.json(
        { success: false, error: 'Empty request body' },
        { status: 400 }
      );
    }

    // Parse the payload
    let payload: NinjaOneWebhookPayload;
    try {
      payload = JSON.parse(rawBody);
    } catch (parseError) {
      logger.warn('[NinjaOne Webhook] Invalid JSON payload', { tenantId, error: parseError });
      return NextResponse.json(
        { success: false, error: 'Invalid JSON payload' },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!payload?.organizationId) {
      logger.warn('[NinjaOne Webhook] Missing organizationId', { tenantId });
      return NextResponse.json(
        { success: false, error: 'Missing organizationId' },
        { status: 400 }
      );
    }

    const mapping = await findNinjaOneOrganizationMapping(
      tenantId,
      integration.integration_id,
      payload.organizationId,
    );

    if (!mapping) {
      logger.warn('[NinjaOne Webhook] Organization not mapped', {
        tenantId,
        organizationId: payload.organizationId,
      });
      // Return 200 to prevent NinjaOne from retrying
      // The organization might not be mapped yet
      return NextResponse.json(
        { success: true, processed: false, reason: 'Organization not mapped' },
        { status: 200 }
      );
    }

    try {
      await assertTenantTierAccess(tenantId, TIER_FEATURES.ADVANCED_ASSETS);
    } catch {
      logger.info('[NinjaOne Webhook] Ignoring webhook for tenant without advanced asset access', {
        organizationId: payload.organizationId,
        tenantId,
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
    const result = await handleNinjaOneWebhook(payload, { tenantId, integration, mapping });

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
    const errorMessage = error instanceof Error ? error.message : String(error);

    logger.error('[NinjaOne Webhook] Error processing webhook', {
      error: errorMessage,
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
