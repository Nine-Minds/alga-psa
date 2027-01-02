import type { BucketConfig } from '@alga-psa/core/rateLimit';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';

export const INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE = 'webhook-in';
export const DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_PER_MIN = 600;

export const DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_CONFIG: BucketConfig = {
  maxTokens: DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_PER_MIN,
  refillRate: DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_PER_MIN / 60,
};

const INBOUND_WEBHOOK_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function inboundWebhookRateLimitConfigGetter(
  tenantId: string,
  inboundWebhookId?: string,
): Promise<BucketConfig> {
  // Provider routes (the telephony receivers) pass a fixed bucket name rather
  // than an `inbound_webhooks` row id: there is no per-webhook override to
  // read, and asking a uuid column for one fails and drops the bucket to the
  // limiter's own default instead of this one. That also raises the existing
  // 3CX receiver's ceiling from the limiter's 60/min fallback to the 600/min
  // meant for inbound webhooks, which is the intent for a PBX that pushes
  // several events per call.
  if (!inboundWebhookId || !INBOUND_WEBHOOK_ID_PATTERN.test(inboundWebhookId)) {
    return DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_CONFIG;
  }

  const knex = await getConnection(tenantId);
  const row = await tenantDb(knex, tenantId).table('inbound_webhooks')
    .where({ inbound_webhook_id: inboundWebhookId })
    .first<{ rate_limit_per_minute: number }>('rate_limit_per_minute');
  const ratePerMinute = row?.rate_limit_per_minute ?? DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_PER_MIN;

  return {
    maxTokens: ratePerMinute,
    refillRate: ratePerMinute / 60,
  };
}

export async function checkInboundWebhookRateLimit(
  tenantId: string,
  inboundWebhookId: string,
): Promise<Awaited<ReturnType<TokenBucketRateLimiter['tryConsumeAtomic']>>> {
  return TokenBucketRateLimiter.getInstance().tryConsumeAtomic(
    INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE,
    tenantId,
    inboundWebhookId,
    1,
    { failurePolicy: 'closed' },
  );
}
