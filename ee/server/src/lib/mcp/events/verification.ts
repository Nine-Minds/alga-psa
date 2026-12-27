import crypto from 'node:crypto';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { performWebhookDeliveryRequest, type WebhookDeliveryResult } from '@/lib/webhooks/delivery';
import {
  signStandardWebhook,
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
} from '@/lib/webhooks/sign';
import type { Dialect } from './dialects';
import type { McpEventsOwner } from './owner';
import { EventsRpcError, resourceExhausted } from './protocol';

/** Ten in a row, then one a minute: a failed verification saves nothing, so only this stops a loop. */
const VERIFICATION_BUCKET = { maxTokens: 10, refillRate: 1 / 60 };

function failureReason(result: WebhookDeliveryResult): string | null {
  if (result.success) return null;
  if (result.error_type) {
    return ({ timeout: 'timeout', tls: 'tls_error' } as Record<string, string>)[result.error_type] ?? 'connection_refused';
  }
  const status = result.status_code ?? 0;
  if (status >= 500) return 'http_5xx';
  return status >= 400 ? 'http_4xx' : 'challenge_failed';
}

function echoes(body: string | undefined, challenge: string): boolean {
  try {
    const echoed = Buffer.from(String(JSON.parse(body ?? '')?.challenge));
    const expected = Buffer.from(challenge);
    return echoed.length === expected.length && crypto.timingSafeEqual(echoed, expected);
  } catch {
    return false;
  }
}

/** Proves the endpoint wants these deliveries. Never call it with a database transaction open. */
export async function verifyCallback(
  owner: McpEventsOwner,
  target: { url: string; secret: string; subscriptionId: string },
  dialect: Dialect,
): Promise<void> {
  const limit = await TokenBucketRateLimiter.getInstance()
    .tryConsumeAtomic('mcp-events-verify', owner.tenant, owner.ownerUserId, 1, { config: VERIFICATION_BUCKET, failurePolicy: 'closed' });
  if (!limit.allowed) throw resourceExhausted('verifications', { retryAfterMs: limit.retryAfterMs });

  const challenge = crypto.randomBytes(32).toString('base64url');
  const payload = { type: 'verification', challenge };
  const body = JSON.stringify(payload);
  const messageId = `msg_verification_${crypto.randomBytes(24).toString('base64url')}`;
  const timestamp = Math.floor(Date.now() / 1000);

  const result = await performWebhookDeliveryRequest({
    webhook_id: target.subscriptionId,
    url: target.url,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [STANDARD_WEBHOOK_ID_HEADER]: messageId,
      [STANDARD_WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
      [STANDARD_WEBHOOK_SIGNATURE_HEADER]: signStandardWebhook([target.secret], messageId, timestamp, body),
      'X-MCP-Subscription-Id': target.subscriptionId,
    },
    payload,
    body,
    verify_ssl: true,
    transport_mode: 'strictCallback',
  });

  const reason = failureReason(result) ?? (echoes(result.response_body, challenge) ? null : 'challenge_failed');
  // The category only: the endpoint's answer must not reach the caller.
  if (reason) throw new EventsRpcError(dialect.codes.callbackEndpoint, 'Callback verification failed', { reason });
}
