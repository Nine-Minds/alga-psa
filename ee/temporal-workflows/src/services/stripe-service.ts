import { createWorkerStripeClient } from '../config/stripeClient.js';
import Stripe from 'stripe';
import { getSecret } from '@alga-psa/core/secrets';
import { stripeMetadataTenants } from '@ee/lib/stripe/stripeCustomerOwnership.js';

let stripeClient: Stripe | null = null;

/**
 * Get or create a Stripe client instance
 * Uses lazy initialization to ensure credentials are available
 */
export async function getStripeClient(): Promise<Stripe> {
  if (!stripeClient) {
    const secretKey = await getSecret('stripe_secret_key', 'STRIPE_SECRET_KEY');

    if (!secretKey) {
      throw new Error('STRIPE_SECRET_KEY not configured in Temporal worker');
    }

    stripeClient = createWorkerStripeClient(secretKey);
  }

  return stripeClient;
}

/**
 * Update subscription metadata with tenant information
 * This links the Stripe subscription to the AlgaPSA tenant
 */
export async function updateSubscriptionMetadata(
  subscriptionId: string,
  metadata: {
    tenant_id: string;
    tenant_name?: string;
  }
): Promise<void> {
  const stripe = await getStripeClient();

  await stripe.subscriptions.update(subscriptionId, {
    metadata,
  });
}

export type StripeCustomerStampRefusal =
  | 'customer_names_other_tenant'
  | 'customer_deleted'
  | 'mapping_mismatch';

export type StripeCustomerStampResult =
  | { outcome: 'stamped' | 'already_stamped' }
  | { outcome: 'refused'; reason: StripeCustomerStampRefusal };

// Type predicate: ee/server compiles this file with strict:false, where
// `customer.deleted` alone does not narrow the union.
function isDeletedCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): customer is Stripe.DeletedCustomer {
  return customer.deleted === true;
}

/**
 * Stamp tenant_id on a Stripe customer so getOrImportCustomer can prove
 * ownership. Never overwrites: a customer naming another tenant
 * (or conflicting tenants) is refused. Stripe errors propagate so Temporal
 * retries the activity.
 */
export async function stampCustomerTenantMetadata(
  stripeCustomerId: string,
  tenantId: string,
): Promise<StripeCustomerStampResult> {
  const stripe = await getStripeClient();
  const customer = await stripe.customers.retrieve(stripeCustomerId);
  if (isDeletedCustomer(customer)) {
    return { outcome: 'refused', reason: 'customer_deleted' };
  }

  const named = stripeMetadataTenants(customer);
  if (named.length === 1 && named[0] === tenantId) {
    return { outcome: 'already_stamped' };
  }
  if (named.length > 0) {
    return { outcome: 'refused', reason: 'customer_names_other_tenant' };
  }

  await stripe.customers.update(stripeCustomerId, { metadata: { tenant_id: tenantId } });
  return { outcome: 'stamped' };
}
