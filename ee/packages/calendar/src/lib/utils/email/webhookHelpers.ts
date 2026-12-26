/**
 * Webhook helper functions for calendar providers.
 */

import { createHmac } from 'crypto';

export { resolveWebhookBaseUrl as getWebhookBaseUrl } from '@alga-psa/core/deploymentUrls';

export function generateWebhookClientState(): string {
  return Buffer.from(
    `${Math.random().toString(36).substring(2)}${Date.now().toString(36)}`
  ).toString('base64');
}

export function validateMicrosoftWebhookSignature(
  clientState: string,
  expectedClientState: string
): boolean {
  return clientState === expectedClientState;
}

export function createWebhookValidationToken(providerId: string, secret: string): string {
  const hmac = createHmac('sha256', secret);
  hmac.update(providerId);
  return hmac.digest('hex');
}
