import { withWebhookDeliveryReceipt } from './deliveryReceipt';
import { getConnection } from '@/lib/db/db';
import crypto from 'node:crypto';

import logger from '@alga-psa/core/logger';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { isTenantSuspended } from '@alga-psa/db';

import {
  WebhookDeliveryJob,
  type WebhookDeliveryProcessResult,
  type WebhookWaitReason,
} from './WebhookDeliveryQueue';
import { maybeAutoDisable } from './autoDisable';
import { computeBackoff } from './backoff';
import { performWebhookDeliveryRequest, type WebhookDeliveryResult } from './delivery';
import { resolveDeliveryProfile } from './deliveryProfiles';
import { emitWebhookMetric } from './metrics';
import { checkOwnerAccess, pauseAfterRepeatedOwnerDenials, type OwnerAccessDenialReason } from './ownerAccess';
import { isTenantOwnedWebhook } from './ownerGuard';
import { DEFAULT_WEBHOOK_RATE_LIMIT_PER_MIN } from './rateLimitConfig';
import { reserveWaitSlot } from './waitSlots';
import { webhookModel, type WebhookRecord } from './webhookModel';

export { buildSignedWebhookRequestHeaders, buildWebhookEnvelope, type WebhookEnvelope } from './deliveryProfiles';

/** How long one delivery may wait without being tried before it is given up. */
export const MAX_WEBHOOK_WAIT_MS = 60 * 60_000;

export async function processWebhookDeliveryJob(
  job: WebhookDeliveryJob,
): Promise<WebhookDeliveryProcessResult> {
  const knex = await getConnection(job.tenantId);
  if (await isTenantSuspended(knex, job.tenantId)) {
    return { outcome: 'abandoned', errorMessage: 'Tenant is suspended; the delivery is dropped' };
  }
  const result = await withWebhookDeliveryReceipt(knex, job, () => deliverWebhookJob(job));
  // Only a job refused again is given up; one that may go when it wakes is sent, however old.
  if (
    result.outcome === 'wait'
    && job.waitingSince !== undefined
    && Date.now() - job.waitingSince >= MAX_WEBHOOK_WAIT_MS
  ) {
    return giveUpWaiting(job, result.reason);
  }
  return result;
}

/** Leaves a retryable row in the delivery log. The receiver did nothing wrong: stats and auto-disable never see it. */
async function giveUpWaiting(
  job: WebhookDeliveryJob,
  reason: WebhookWaitReason,
): Promise<WebhookDeliveryProcessResult> {
  const webhook = await webhookModel.getById(job.webhookId, job.tenantId);
  if (!webhook || !webhook.isActive) {
    return missingOrInactive(job);
  }

  const now = new Date();
  await webhookModel.recordDelivery({
    tenant: job.tenantId,
    webhookId: job.webhookId,
    eventId: job.eventId,
    eventType: job.eventType,
    requestBody: resolveDeliveryProfile(webhook.deliveryProfile).buildBody(job, webhook).envelope,
    status: 'wait_expired',
    attemptNumber: job.attempt,
    errorMessage: reason,
    attemptedAt: now,
    completedAt: now,
  });
  emitWebhookMetric('webhook_deliveries_total', {
    tenant: job.tenantId,
    webhook_id: job.webhookId,
    outcome: 'wait_expired',
  }, 'warn');
  return { outcome: 'abandoned', errorMessage: `Gave up waiting: ${reason}` };
}

function missingOrInactive(job: WebhookDeliveryJob): WebhookDeliveryProcessResult {
  return {
    outcome: 'abandoned',
    errorMessage: `Webhook ${job.webhookId} is missing or inactive`,
  };
}

/** Records a delivery the owner may not receive. Not a failure: stats and auto-disable never see it. */
async function skipDelivery(
  job: WebhookDeliveryJob,
  reason: OwnerAccessDenialReason | 'subscription_expired',
): Promise<WebhookDeliveryProcessResult> {
  const now = new Date();
  await webhookModel.recordDelivery({
    tenant: job.tenantId,
    webhookId: job.webhookId,
    eventId: job.eventId,
    eventType: job.eventType,
    status: 'skipped_access',
    attemptNumber: job.attempt,
    errorMessage: reason,
    attemptedAt: now,
    completedAt: now,
  });
  emitWebhookMetric('webhook_deliveries_total', {
    tenant: job.tenantId,
    webhook_id: job.webhookId,
    outcome: 'skipped_access',
  });
  return { outcome: 'skipped', reason };
}

/** The result to stop with when the owner may not see the event, or null when the delivery may go out. */
async function withholdWithoutOwnerAccess(
  webhook: WebhookRecord,
  job: WebhookDeliveryJob,
): Promise<WebhookDeliveryProcessResult | null> {
  const access = await checkOwnerAccess(webhook, job);
  if (access.outcome === 'allow') return null;

  if (access.outcome === 'error') {
    const errorMessage = `Owner access check failed: ${access.errorClass}`;
    return resolveDeliveryProfile(webhook.deliveryProfile).shouldRetry(undefined, undefined, job.attempt)
      ? { outcome: 'retry', retryDelayMs: computeBackoff(job.attempt), errorMessage }
      : { outcome: 'abandoned', errorMessage };
  }

  const skipped = await skipDelivery(job, access.reason);
  if (access.scope === 'owner') {
    await pauseAfterRepeatedOwnerDenials(webhook).catch((error) => {
      logger.error('[WebhookOwnerAccess] Failed to pause subscription', {
        webhookId: job.webhookId,
        tenantId: job.tenantId,
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
      });
    });
  }
  return skipped;
}

async function deliverWebhookJob(job: WebhookDeliveryJob): Promise<WebhookDeliveryProcessResult> {
  const webhook = await webhookModel.getById(job.webhookId, job.tenantId);
  if (!webhook || !webhook.isActive) {
    return missingOrInactive(job);
  }

  if (webhook.expiresAt && new Date(webhook.expiresAt) <= new Date()) {
    return skipDelivery(job, 'subscription_expired');
  }

  if (!isTenantOwnedWebhook(webhook)) {
    const withheld = await withholdWithoutOwnerAccess(webhook, job);
    if (withheld) return withheld;
  }

  const rateLimit = await TokenBucketRateLimiter.getInstance().tryConsumeAtomic(
    'webhook-out',
    job.tenantId,
    job.webhookId,
    1,
    { failurePolicy: 'open' },
  );
  if (!rateLimit.allowed) {
    emitWebhookMetric('webhook_deliveries_total', {
      tenant: job.tenantId,
      webhook_id: job.webhookId,
      outcome: 'rate_limited',
    }, 'warn');
    const now = Date.now();
    const intervalMs = Math.ceil(60_000 / (webhook.rateLimitPerMin ?? DEFAULT_WEBHOOK_RATE_LIMIT_PER_MIN));
    const slot = reserveWaitSlot(`${job.tenantId}:${job.webhookId}`, {
      earliestAt: now + (rateLimit.retryAfterMs ?? intervalMs),
      latestAt: (job.waitingSince ?? now) + MAX_WEBHOOK_WAIT_MS,
      intervalMs,
    });
    return { outcome: 'wait', reason: 'rate_limited', retryDelayMs: Math.max(0, slot - now) };
  }

  const secrets = webhook.subscriptionMeta?.secret_rotation
    ? await webhookModel.getSigningSecrets(job.webhookId, job.tenantId)
    : [await webhookModel.getSigningSecret(job.webhookId, job.tenantId)].filter((secret) => secret !== null);
  if (!secrets[0]) {
    return {
      outcome: 'abandoned',
      errorMessage: `Signing secret not found for webhook ${job.webhookId}`,
    };
  }

  const profile = resolveDeliveryProfile(webhook.deliveryProfile);
  const deliveryId = crypto.randomUUID();
  const { envelope, body } = profile.buildBody(job, webhook);
  let requestHeaders: Record<string, string>;
  try {
    requestHeaders = profile.signHeaders({
      job,
      webhook,
      deliveryId,
      body,
      secrets,
      timestampSeconds: Math.floor(Date.now() / 1000),
    });
  } catch {
    return {
      outcome: 'abandoned',
      errorMessage: `Signing secret is unusable for webhook ${job.webhookId}`,
    };
  }

  const bodyTooLarge = profile.maxBodyBytes !== null && Buffer.byteLength(body, 'utf8') > profile.maxBodyBytes;
  const deliveryResult: WebhookDeliveryResult = bodyTooLarge
    ? { success: false, error_message: `Payload exceeds the ${profile.maxBodyBytes} byte limit` }
    : await performWebhookDeliveryRequest({
      webhook_id: job.webhookId,
      url: webhook.url,
      method: webhook.method,
      headers: requestHeaders,
      payload: envelope,
      body,
      verify_ssl: webhook.verifySsl,
      transport_mode: profile.transportMode,
    });

  const completedAt = new Date();
  const shouldRetry = !deliveryResult.success
    && !bodyTooLarge
    && profile.shouldRetry(deliveryResult.status_code, deliveryResult.error_type, job.attempt);
  const affectsHealth = deliveryResult.success || profile.affectsWebhookHealth(deliveryResult.status_code);
  const status = deliveryResult.success
    ? 'delivered'
    : shouldRetry
      ? 'retrying'
      : affectsHealth
        ? 'abandoned'
        : 'rejected';
  const retryDelayMs = shouldRetry ? computeBackoff(job.attempt) : undefined;

  await webhookModel.recordDelivery({
    tenant: job.tenantId,
    deliveryId,
    webhookId: job.webhookId,
    eventId: job.eventId,
    eventType: job.eventType,
    requestHeaders,
    requestBody: envelope,
    responseStatusCode: deliveryResult.status_code ?? null,
    responseHeaders: deliveryResult.response_headers ?? null,
    responseBody: deliveryResult.response_body ?? null,
    status,
    attemptNumber: job.attempt,
    durationMs: deliveryResult.duration_ms ?? null,
    errorMessage: deliveryResult.error_message ?? null,
    nextRetryAt: retryDelayMs ? new Date(Date.now() + retryDelayMs) : null,
    isTest: false,
    attemptedAt: completedAt,
    completedAt,
  });

  emitWebhookMetric('webhook_deliveries_total', {
    tenant: job.tenantId,
    webhook_id: job.webhookId,
    outcome: status,
  });
  emitWebhookMetric('webhook_delivery_duration_ms', {
    tenant: job.tenantId,
    webhook_id: job.webhookId,
    duration_ms: deliveryResult.duration_ms ?? null,
  });

  if (affectsHealth) {
    const updatedWebhook = await webhookModel.updateStats({
      tenant: job.tenantId,
      webhookId: job.webhookId,
      succeeded: deliveryResult.success,
      deliveredAt: completedAt,
    });

    if (!deliveryResult.success && updatedWebhook) {
      await maybeAutoDisable(updatedWebhook);
    }
  }

  if (deliveryResult.success) {
    return { outcome: 'delivered' };
  }

  if (shouldRetry) {
    return {
      outcome: 'retry',
      retryDelayMs,
      errorMessage: deliveryResult.error_message ?? 'Webhook delivery failed',
    };
  }

  return {
    outcome: 'abandoned',
    errorMessage: deliveryResult.error_message ?? 'Webhook delivery failed',
  };
}
