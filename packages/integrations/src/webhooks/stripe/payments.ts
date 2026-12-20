import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getConnection, tenantDb } from '@alga-psa/db';
import { stripeWebhookSecretName, type PaymentWebhookEvent, type WebhookProcessingResult } from '@alga-psa/types';
import {
  extractTenantId,
  resolveWebhookSecretCandidates,
  verifyStripeSignature,
} from './paymentsSignature';

async function loadEnterprisePayments(): Promise<{
  PaymentService: any;
  createStripePaymentProvider: any;
} | null> {
  try {
    const mod = await import('@enterprise/lib/payments');
    return {
      PaymentService: (mod as any).PaymentService,
      createStripePaymentProvider: (mod as any).createStripePaymentProvider,
    };
  } catch (error) {
    logger.debug('[Stripe Payment Webhook] enterprise payments module not available', { error });
    return null;
  }
}

/**
 * POST /api/webhooks/stripe/payments
 *
 * Stripe webhook endpoint for processing invoice payment events.
 * This is separate from the license management webhook at /api/webhooks/stripe.
 *
 * Events handled:
 * - checkout.session.completed: Payment completed via Checkout
 * - payment_intent.succeeded: Payment intent succeeded
 * - payment_intent.payment_failed: Payment failed
 * - checkout.session.expired: Checkout session expired
 *
 * Tenant events use the connection's published signing secret. License orders
 * use the platform payment signing secret. Payment events are deduplicated in
 * payment_webhook_events.
 */
async function hasPlatformWebhookSecret(): Promise<boolean> {
  const secretProvider = await getSecretProviderInstance();
  const candidates = await resolveWebhookSecretCandidates(secretProvider, { licenseOrder: true });
  return candidates.length > 0;
}

async function publishedTenantSecretName(tenantId: string): Promise<string | undefined> {
  const knex = await getConnection(tenantId);
  const config = await tenantDb(knex, tenantId).table<{ webhook_secret_vault_path: string | null }>('payment_provider_configs')
    .where({ provider_type: 'stripe', is_enabled: true }).first('webhook_secret_vault_path');
  return config && stripeWebhookSecretName(config);
}

export async function POST(req: NextRequest) {
  const startTime = Date.now();

  // Check if running Enterprise Edition
  const isEE = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

  if (!isEE) {
    logger.warn('[Stripe Payment Webhook] Only available in Enterprise Edition');
    return NextResponse.json(
      { error: 'Stripe integration is only available in Enterprise Edition' },
      { status: 404 }
    );
  }

  try {
    // Get raw body as text (needed for signature verification)
    const body = await req.text();
    const signature = req.headers.get('stripe-signature');

    if (!signature) {
      logger.error('[Stripe Payment Webhook] Missing stripe-signature header');
      return NextResponse.json(
        { error: 'Missing stripe-signature header' },
        { status: 400 }
      );
    }

    // Unverified fields select a credential only. Dispatch uses the verified event.
    let hint: Stripe.Event;
    try {
      hint = JSON.parse(body) as Stripe.Event;
    } catch {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }
    const tenantHint = hint && extractTenantId(hint);
    const secretProvider = await getSecretProviderInstance();
    const isLicenseOrder = hint && isLicenseOrderEvent(hint);
    const tenantScope = tenantHint && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenantHint)
      ? { tenantId: tenantHint } : undefined;
    const scope = isLicenseOrder ? { licenseOrder: true as const } : tenantScope;
    if (!scope) return NextResponse.json({ error: 'Missing webhook routing metadata' }, { status: 400 });
    const candidates = await resolveWebhookSecretCandidates(secretProvider, 'tenantId' in scope
      ? { ...scope, secretName: await publishedTenantSecretName(scope.tenantId) }
      : scope);

    if (candidates.length === 0) {
      logger.error('[Stripe Payment Webhook] Failed to get webhook secret', {
        tenantHint,
      });
      return NextResponse.json(
        { error: 'Webhook configuration error' },
        { status: 503 }
      );
    }

    // Verify webhook signature
    const verified = verifyStripeSignature(body, signature, candidates);
    if (!verified) {
      logger.error('[Stripe Payment Webhook] Signature verification failed', {
        tenantHint,
        candidateSources: candidates.map((c) => c.source),
      });
      return NextResponse.json(
        { error: 'Invalid signature' },
        { status: 401 }
      );
    }

    const event: Stripe.Event = verified.event;
    logger.info('[Stripe Payment Webhook] Signature verified', {
      eventId: event.id,
      eventType: event.type,
      secretSource: verified.source,
    });

    // Check for license-order events FIRST (before tenant_id routing).
    // License orders carry is_license_order: 'true' in session metadata.
    if (isLicenseOrderEvent(event)) {
      const licenseResult = await handleLicenseOrderWebhook(event);
      const processingTime = Date.now() - startTime;
      logger.info('[Stripe Payment Webhook] License order event processed', {
        eventId: event.id,
        eventType: event.type,
        success: licenseResult.success,
        processingTimeMs: processingTime,
      });
      return NextResponse.json({
        received: true,
        processed: licenseResult.success,
        purpose: 'license_order',
        processingTimeMs: processingTime,
        ...(licenseResult.error ? { error: licenseResult.error } : {}),
      });
    }

    // Extract tenant ID from event metadata
    const tenantId = extractTenantId(event);
    if (!tenantId) {
      logger.warn('[Stripe Payment Webhook] No tenant_id in event metadata', {
        eventId: event.id,
        eventType: event.type,
      });
      // Return 200 to acknowledge - this might be a non-payment event
      return NextResponse.json({
        received: true,
        processed: false,
        reason: 'no_tenant_id',
      });
    }

    const enterprise = await loadEnterprisePayments();
    if (!enterprise) return NextResponse.json({ error: 'Payment integration unavailable' }, { status: 503 });
    const provider = enterprise.createStripePaymentProvider(tenantId);
    let accountId: string;
    try {
      accountId = await provider.getVerifiedAccountId();
    } catch {
      logger.warn('[Stripe Payment Webhook] Active Stripe connection could not be verified', { tenantId });
      return NextResponse.json({ error: 'Unable to verify the active Stripe connection' }, { status: 503 });
    }
    if ((event.account && event.account !== accountId) || !provider.verifyWebhookSignature(body, signature)) {
      return NextResponse.json({ error: 'Invalid signature for the active Stripe connection' }, { status: 401 });
    }
    const result = await processStripePaymentWebhookEvent(enterprise.PaymentService, tenantId, provider.parseWebhookEvent(body));

    const processingTime = Date.now() - startTime;

    if (result.success) {
      logger.info('[Stripe Payment Webhook] Event processed successfully', {
        eventId: event.id,
        eventType: event.type,
        tenantId,
        paymentRecorded: result.paymentRecorded,
        processingTimeMs: processingTime,
      });

      return NextResponse.json({
        received: true,
        processed: true,
        eventId: event.id,
        paymentRecorded: result.paymentRecorded,
        processingTimeMs: processingTime,
      });
    } else {
      logger.error('[Stripe Payment Webhook] Event processing failed', {
        eventId: event.id,
        eventType: event.type,
        tenantId,
        error: result.error,
        processingTimeMs: processingTime,
      });

      // Return 200 to acknowledge receipt even if processing failed
      // This prevents Stripe from retrying immediately
      return NextResponse.json({
        received: true,
        processed: false,
        error: 'Processing failed (logged)',
      });
    }
  } catch (error) {
    const processingTime = Date.now() - startTime;

    logger.error('[Stripe Payment Webhook] Unexpected error:', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      processingTimeMs: processingTime,
    });

    // Return 500 for unexpected errors
    // This will cause Stripe to retry the webhook
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

async function processStripePaymentWebhookEvent(
  PaymentService: NonNullable<Awaited<ReturnType<typeof loadEnterprisePayments>>>['PaymentService'],
  tenantId: string,
  event: PaymentWebhookEvent,
): Promise<WebhookProcessingResult> {
  try {
    const service = await PaymentService.create(tenantId);
    return await service.processWebhookEvent(event);
  } catch (error) {
    logger.error('[Stripe Payment Webhook] Payment processing failed', { tenantId, error });
    return { success: false, error: 'Payment webhook processing failed' };
  }
}

// ── License-order webhook handling ───────────────────────────────────────────

function isLicenseOrderEvent(event: Stripe.Event): boolean {
  if (event.type !== 'checkout.session.completed') return false;
  const session = event.data?.object as Stripe.Checkout.Session;
  return session?.metadata?.is_license_order === 'true';
}

async function handleLicenseOrderWebhook(
  event: Stripe.Event
): Promise<{ success: boolean; error?: string }> {
  try {
    const session = event.data.object as Stripe.Checkout.Session;
    const metadata = session.metadata ?? {};

    const submissionId = metadata.service_request_submission_id;
    // Preserve orders created before Premium was retired without allowing the
    // legacy value into the active appliance-license model.
    const tier = metadata.tier === 'premium' ? 'pro' : metadata.tier;
    const seats = metadata.seats ? parseInt(metadata.seats, 10) : undefined;
    const transport = metadata.transport;
    const stripeSubId = (session.subscription as string) || session.id;
    const paymentIntentId = (session.payment_intent as string) || session.id;

    if (!submissionId || tier !== 'pro' || !transport) {
      logger.error('[License Order Webhook] Missing required metadata', { eventId: event.id, metadata });
      return { success: false, error: 'missing_metadata' };
    }

    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const knex = await getAdminConnection();

    // Intentional admin lookup: tenant is derived from the submission.
    const submission = await tenantDb(knex, '__license_order_submission_discovery__')
      .unscoped(
        'service_request_submissions',
        'tenant discovery from license order submission webhook'
      )
      .where({ submission_id: submissionId })
      .first('submitted_payload', 'tenant', 'client_id');

    const tenant = submission?.tenant as string | undefined;
    const clientId = (submission?.client_id as string | undefined) ?? metadata.client_id;
    if (!tenant || !clientId) {
      logger.error('[License Order Webhook] Submission not found', { submissionId });
      return { success: false, error: 'submission_not_found' };
    }

    // Idempotency via payment_webhook_events (unique on tenant+provider+external id).
    // Temporal's workflow id (license-issue:{paymentIntentId}) is the exactly-once
    // backstop; this insert prevents redundant pre-workflow work.
    const inserted = await tenantDb(knex, tenant).table('payment_webhook_events')
      .insert({
        tenant,
        provider_type: 'stripe',
        external_event_id: event.id,
        event_type: event.type,
        event_data: JSON.stringify(event),
        processed: true,
        processing_status: 'completed',
        processed_at: knex.fn.now(),
      })
      .onConflict(['tenant', 'provider_type', 'external_event_id'])
      .ignore()
      .returning('event_id');

    if (!inserted || inserted.length === 0) {
      logger.info('[License Order Webhook] Already processed (idempotent)', { eventId: event.id });
      return { success: true };
    }

    // Client name → license customer (table is `clients`, PK client_id).
    const client = await tenantDb(knex, tenant).table('clients').where({ client_id: clientId }).first('client_name');
    const customer = (client?.client_name as string | undefined) ?? 'Unknown';

    // Start the issuance Temporal workflow (idempotent via workflow id)
    const { startApplianceLicenseIssuance } = await import('@enterprise/lib/workflows/applianceLicenseIssuanceTemporal');
    await startApplianceLicenseIssuance(paymentIntentId, {
      tenant,
      submissionId,
      clientId,
      customer,
      tier,
      seats,
      transport,
      stripeSubId,
    });

    logger.info('[License Order Webhook] Issuance workflow started', {
      eventId: event.id,
      workflowId: `license-issue:${paymentIntentId}`,
      submissionId,
    });

    return { success: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('[License Order Webhook] Failed', { error: msg });
    return { success: false, error: msg };
  }
}

/**
 * GET /api/webhooks/stripe/payments
 *
 * Health check endpoint for Stripe payment webhook configuration
 */
export async function GET(req: NextRequest) {
  void req;
  const isEE = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

  if (!isEE) {
    return NextResponse.json({
      status: 'unavailable',
      message: 'Stripe payment integration is only available in Enterprise Edition',
      edition: 'community',
    });
  }

  let webhookSecretStatus = 'missing';
  try {
    webhookSecretStatus = (await hasPlatformWebhookSecret()) ? 'configured' : 'missing';
  } catch {
    webhookSecretStatus = 'missing';
  }

  return NextResponse.json({
    status: 'ok',
    message: 'Stripe payment webhook endpoint is active',
    timestamp: new Date().toISOString(),
    webhookSecret: webhookSecretStatus,
    edition: 'enterprise',
    purpose: 'invoice_payments',
  });
}
