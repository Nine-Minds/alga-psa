import Stripe from 'stripe';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createStripeClient } from './stripeClient';

export interface OperatorStripeConfig {
  secretKey: string;
  webhookSecret: string;
  publishableKey: string;
}

/** With `strict`, a secret store that cannot be read throws instead of looking like "no key". */
export async function getOperatorStripeSecretKey(options?: { strict?: boolean }): Promise<string | null> {
  const secretProvider = await getSecretProviderInstance();
  const stored = options
    ? await secretProvider.getAppSecret('stripe_secret_key', options)
    : await secretProvider.getAppSecret('stripe_secret_key');
  return stored || process.env.STRIPE_SECRET_KEY || null;
}

/**
 * Platform Stripe credentials are reserved for explicitly authorized operator flows.
 * Each value is reported separately so a caller can name the one that is missing.
 */
export async function readOperatorStripeConfig(): Promise<Partial<OperatorStripeConfig>> {
  const secretProvider = await getSecretProviderInstance();
  const secretKey = await getOperatorStripeSecretKey();
  const webhookSecret = await secretProvider.getAppSecret('stripe_webhook_secret') ||
    process.env.STRIPE_WEBHOOK_SECRET;
  const publishableKey = await secretProvider.getAppSecret('stripe_publishable_key') ||
    process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  return { secretKey: secretKey ?? undefined, webhookSecret, publishableKey };
}

/** The complete operator configuration, or null when any value is missing. */
export async function getOperatorStripeConfig(): Promise<OperatorStripeConfig | null> {
  const { secretKey, webhookSecret, publishableKey } = await readOperatorStripeConfig();
  if (!secretKey || !webhookSecret || !publishableKey) return null;
  return { secretKey, webhookSecret, publishableKey };
}

export async function createOperatorStripeClient(): Promise<Stripe> {
  const secretKey = await getOperatorStripeSecretKey();
  if (!secretKey) throw new Error('STRIPE_SECRET_KEY not found in secrets or environment');
  return createStripeClient(secretKey);
}
