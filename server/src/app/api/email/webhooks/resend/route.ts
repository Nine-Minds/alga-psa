import { NextResponse, type NextRequest } from 'next/server';
import logger from '@alga-psa/core/logger';
import { publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { reconcileOnWireMessageId } from '@alga-psa/email/reconcileOnWireMessageId';
import { reportLocalInvoiceDeliveryStatus } from '@alga-psa/billing/services/algapay';
import { getConnection } from '@alga-psa/db';
import {
  type ResendWorkflowEventToPublish,
  extractResendDeliveryFeedback,
  extractResendOnWireMessageIdUpdate,
  logResendWebhookMappingOutcome,
  mapResendWebhookToWorkflowEvents,
  verifyResendWebhookSignature,
} from 'server/src/services/email/webhooks/resendWebhookEvents';

export const runtime = 'nodejs';

// LEVERAGE: friction publish-event-union — a discriminated event union needs a per-variant switch
// because BuiltWorkflowPayload<A> | BuiltWorkflowPayload<B> is not assignable to BuiltWorkflowPayload<A | B>.
async function publishResendWorkflowEvent(event: ResendWorkflowEventToPublish): Promise<void> {
  const ctx = {
    tenantId: event.tenantId,
    correlationId: event.correlationId,
    actor: event.actor,
  };
  switch (event.eventType) {
    case 'EMAIL_DELIVERED':
      return publishWorkflowEvent({ eventType: event.eventType, payload: event.payload, ctx, idempotencyKey: event.idempotencyKey });
    case 'EMAIL_BOUNCED':
      return publishWorkflowEvent({ eventType: event.eventType, payload: event.payload, ctx, idempotencyKey: event.idempotencyKey });
    case 'EMAIL_COMPLAINT_RECEIVED':
      return publishWorkflowEvent({ eventType: event.eventType, payload: event.payload, ctx, idempotencyKey: event.idempotencyKey });
    case 'EMAIL_UNSUBSCRIBED':
      return publishWorkflowEvent({ eventType: event.eventType, payload: event.payload, ctx, idempotencyKey: event.idempotencyKey });
  }
}

/** email.sent redelivery window: Resend/Svix retries at ~5s and ~5min, both inside this. */
const EMAIL_SENT_RETRY_WINDOW_MS = 10 * 60 * 1000;

function isYoungWebhook(createdAt: unknown): boolean {
  const at = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  return Number.isFinite(at) && Date.now() - at < EMAIL_SENT_RETRY_WINDOW_MS;
}

export async function POST(request: NextRequest) {
  const payload = await request.text();

  const verified = verifyResendWebhookSignature({
    payload,
    headers: request.headers,
    webhookSecret: process.env.RESEND_WEBHOOK_SECRET,
  });

  if (!verified.verified) {
    logger.warn('[ResendWebhook] signature verification failed', { reason: verified.reason });
    return NextResponse.json({ ok: false, error: 'invalid_signature' }, { status: 401 });
  }

  let webhook: any;
  try {
    webhook = JSON.parse(payload);
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }

  // Record the on-wire Message-ID (every email.* event carries message_id, email.sent included).
  // Only reached after the signature verified, so the signed alga_tenant_id tag is trusted; the
  // operation matches on tenant + provider_message_id together. Failures never affect the workflow-event
  // publishing below.
  //
  // Race: the send path inserts the email_sending_logs row only after the provider call (and its
  // GET /emails/:id) returns, so email.sent can arrive first and find no row. For email.sent only, ask
  // Resend to redeliver (non-2xx) while the event is young; the later email.delivered carries the same
  // message_id and the backfill is the final safety net. The age bound keeps a permanently missing row
  // (no log written) from failing deliveries for days and getting the endpoint disabled.
  let retryEmailSent = false;
  const onWireUpdate = extractResendOnWireMessageIdUpdate(webhook);
  if (onWireUpdate) {
    const retryable = webhook?.type === 'email.sent' && isYoungWebhook(webhook?.created_at);
    try {
      const knex = await getConnection(onWireUpdate.tenantId);
      const outcome = await reconcileOnWireMessageId(knex, {
        tenant: onWireUpdate.tenantId,
        providerMessageId: onWireUpdate.providerMessageId,
        onWireMessageId: onWireUpdate.onWireMessageId,
      });
      logger.debug('[ResendWebhook] on-wire Message-ID reconciliation', {
        type: webhook?.type,
        tenantId: onWireUpdate.tenantId,
        status: outcome.status,
      });
      if (outcome.status === 'not_found' && retryable) retryEmailSent = true;
    } catch (error) {
      logger.warn('[ResendWebhook] failed to reconcile on-wire Message-ID', {
        type: webhook?.type,
        tenantId: onWireUpdate.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (retryable) retryEmailSent = true;
    }
  }

  const svixId = request.headers.get('svix-id');

  // Communicate local delivered / bounced / delayed outcomes to AlgaPay so dunning
  // never precedes invoice delivery (Slice S8, gated internally by `alga-pay`).
  const deliveryFeedback = extractResendDeliveryFeedback(webhook);
  if (deliveryFeedback) {
    try {
      const knex = await getConnection(deliveryFeedback.tenantId);
      const parsedOccurredAt = deliveryFeedback.occurredAt
        ? new Date(deliveryFeedback.occurredAt)
        : undefined;
      await reportLocalInvoiceDeliveryStatus({
        knex,
        tenant: deliveryFeedback.tenantId,
        providerMessageId: deliveryFeedback.providerMessageId,
        status: deliveryFeedback.status,
        reason: deliveryFeedback.reason,
        occurredAt:
          parsedOccurredAt && Number.isFinite(parsedOccurredAt.getTime())
            ? parsedOccurredAt
            : undefined,
        eventRef: svixId ?? undefined,
      });
    } catch (error) {
      logger.warn('[ResendWebhook] failed to report AlgaPay invoice delivery feedback', {
        type: webhook?.type,
        tenantId: deliveryFeedback.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const events = mapResendWebhookToWorkflowEvents({ webhook, svixId });
  logResendWebhookMappingOutcome({ webhookType: webhook?.type, events });

  for (const event of events) {
    try {
      await publishResendWorkflowEvent(event);
    } catch (error) {
      logger.warn('[ResendWebhook] failed to publish workflow event', {
        eventType: event.eventType,
        tenantId: event.tenantId,
        error,
      });
    }
  }

  if (retryEmailSent) {
    return NextResponse.json({ ok: false, error: 'log_row_pending' }, { status: 503 });
  }

  return NextResponse.json({ ok: true });
}

