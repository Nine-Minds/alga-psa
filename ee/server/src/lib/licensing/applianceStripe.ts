/** The platform Stripe client license orders are sold through. */
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import Stripe from 'stripe';
import { stripeApiOverride } from '../stripe/stripeApiOverride';

export async function createApplianceStripeClient(): Promise<Stripe> {
  const secrets = await getSecretProviderInstance();
  const key = await secrets.getAppSecret('stripe_secret_key') || process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('Stripe secret key not configured');
  // STRIPE_API_BASE_URL points this at the local emulator.
  return new Stripe(key, { apiVersion: '2024-12-18.acacia' as any, ...stripeApiOverride(key) });
}
