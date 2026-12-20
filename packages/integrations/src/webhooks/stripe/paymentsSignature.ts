import Stripe from 'stripe';
import type { ISecretProvider } from '@alga-psa/core/secrets';

// Invoice payments use the enabled tenant's published signing secret.
// Platform license orders use a dedicated app-level payment signing secret.
export type WebhookSecretSource = 'tenant' | 'platform';

export interface WebhookSecretCandidate {
  source: WebhookSecretSource;
  secret: string;
}

export interface VerifiedStripeEvent {
  event: Stripe.Event;
  source: WebhookSecretSource;
}

const PLATFORM_WEBHOOK_SECRET_NAME = 'stripe_payment_webhook_secret';

/**
 * Extracts tenant_id from Stripe event metadata. Works on both verified events
 * and the raw parsed payload (same shape).
 */
export function extractTenantId(event: Pick<Stripe.Event, 'type' | 'data'>): string | null {
  const obj = event.data?.object as { metadata?: Record<string, string | undefined> } | undefined;
  const tenantId = obj?.metadata?.tenant_id;
  return typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null;
}

/**
 * Best-effort, pre-verification read of the tenant id from the raw body.
 * Returns null on malformed JSON or missing metadata; never throws.
 */
export function peekTenantId(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as Partial<Stripe.Event>;
    if (!parsed || typeof parsed !== 'object' || !parsed.data) return null;
    return extractTenantId(parsed as Pick<Stripe.Event, 'type' | 'data'>);
  } catch {
    return null;
  }
}

export async function resolveWebhookSecretCandidates(
  secretProvider: Pick<ISecretProvider, 'getAppSecret' | 'getTenantSecret'>,
  scope: { tenantId: string; secretName?: string } | { licenseOrder: true },
): Promise<WebhookSecretCandidate[]> {
  if ('tenantId' in scope) {
    const secret = scope.secretName && await secretProvider.getTenantSecret(scope.tenantId, scope.secretName);
    return secret ? [{ source: 'tenant', secret }] : [];
  }
  const secret = await secretProvider.getAppSecret(PLATFORM_WEBHOOK_SECRET_NAME);
  return secret ? [{ source: 'platform', secret }] : [];
}

/**
 * Verifies the Stripe signature against each candidate in order and returns
 * the constructed event plus which secret matched. Returns null when no
 * candidate verifies.
 */
export function verifyStripeSignature(
  rawBody: string,
  signature: string,
  candidates: WebhookSecretCandidate[]
): VerifiedStripeEvent | null {
  for (const candidate of candidates) {
    try {
      const event = Stripe.webhooks.constructEvent(rawBody, signature, candidate.secret);
      return { event, source: candidate.source };
    } catch {
      // try the next candidate
    }
  }
  return null;
}
