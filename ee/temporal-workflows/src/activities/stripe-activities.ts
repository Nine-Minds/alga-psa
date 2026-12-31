import { createWorkerStripeClient } from '../config/stripeClient.js';
/**
 * Stripe Activities for Temporal Workflows
 *
 * These activities interact with the Stripe API to fetch checkout session
 * and subscription details during tenant creation.
 */

import { Context } from '@temporalio/activity';
import Stripe from 'stripe';
import { auditLog, tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin.js';
import { stampCustomerTenantMetadata, type StripeCustomerStampResult } from '../services/stripe-service.js';
import { sendBillingOpsAlert } from '../services/billing-ops-alert.js';

const logger = () => Context.current().log;

let stripeClient: Stripe | null = null;

/**
 * Get or initialize the Stripe client
 */
function getStripeClient(): Stripe {
  if (stripeClient) {
    return stripeClient;
  }

  const log = logger();

  // Get Stripe secret key from environment variables
  // The temporal worker should have STRIPE_SECRET_KEY configured in its environment
  const secretKey = process.env.STRIPE_SECRET_KEY;

  if (!secretKey) {
    throw new Error(
      'STRIPE_SECRET_KEY environment variable is not configured in the temporal worker. ' +
      'Please add it to the worker deployment configuration.'
    );
  }

  log.info('Initializing Stripe client for temporal worker');

  stripeClient = createWorkerStripeClient(secretKey);

  return stripeClient;
}

export interface FetchStripeDetailsInput {
  checkoutSessionId: string;
}

export interface StripeBillingAddress {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  countryCode?: string; // ISO-3166 alpha-2
  phone?: string;
}

export interface FetchStripeDetailsResult {
  stripeCustomerId: string;
  stripeSubscriptionId?: string;
  stripeSubscriptionItemId?: string;  // Per-user item
  stripePriceId?: string;             // Per-user price
  stripeBaseItemId?: string;          // Base fee item (multi-item only)
  stripeBasePriceId?: string;         // Base fee price (multi-item only)
  licenseCount?: number;
  billingAddress?: StripeBillingAddress;
}

function toBillingAddress(
  address: Stripe.Address | null | undefined,
  phone?: string | null
): StripeBillingAddress | undefined {
  const result: StripeBillingAddress = {
    line1: address?.line1 ?? undefined,
    line2: address?.line2 ?? undefined,
    city: address?.city ?? undefined,
    state: address?.state ?? undefined,
    postalCode: address?.postal_code ?? undefined,
    countryCode: address?.country ?? undefined,
    phone: phone ?? undefined,
  };
  return Object.values(result).some(v => v) ? result : undefined;
}

/**
 * Fetch Stripe customer and subscription details from a checkout session
 *
 * This activity is called during tenant creation to retrieve billing information
 * directly from Stripe instead of relying on it being passed through the workflow input.
 *
 * Benefits:
 * - Single source of truth (Stripe API)
 * - More resilient (can retry if fetch fails)
 * - Simpler integration (only need checkout session ID)
 */
export async function fetchStripeDetailsFromCheckout(
  input: FetchStripeDetailsInput
): Promise<FetchStripeDetailsResult> {
  const log = logger();

  log.info('Fetching Stripe details from checkout session', {
    checkoutSessionId: input.checkoutSessionId
  });

  try {
    const stripe = getStripeClient();

    // Fetch the checkout session
    const session = await stripe.checkout.sessions.retrieve(input.checkoutSessionId);

    log.info('Checkout session retrieved', {
      sessionId: session.id,
      mode: session.mode,
      status: session.status,
      customerId: session.customer,
      subscriptionId: session.subscription,
    });

    // Extract customer ID
    if (!session.customer) {
      throw new Error(`Checkout session ${input.checkoutSessionId} has no customer`);
    }

    const result: FetchStripeDetailsResult = {
      stripeCustomerId: session.customer as string,
      billingAddress: toBillingAddress(
        session.customer_details?.address,
        session.customer_details?.phone
      ),
    };

    // Checkout collected no address (e.g. trial without payment method) —
    // fall back to the address stored on the Stripe customer, if any.
    if (!result.billingAddress?.countryCode) {
      try {
        const customer = await stripe.customers.retrieve(result.stripeCustomerId);
        if (!customer.deleted) {
          result.billingAddress = toBillingAddress(customer.address, customer.phone) ?? result.billingAddress;
        }
      } catch (customerError) {
        log.warn('Failed to fetch Stripe customer for billing address fallback', {
          customerId: result.stripeCustomerId,
          error: customerError instanceof Error ? customerError.message : 'Unknown error',
        });
      }
    }

    // If this was a subscription checkout, fetch subscription details
    if (session.subscription) {
      log.info('Fetching subscription details', {
        subscriptionId: session.subscription
      });

      const subscription = await stripe.subscriptions.retrieve(
        session.subscription as string,
        { expand: ['items.data.price'] }
      );

      const items = subscription.items.data;

      if (items.length === 0) {
        log.warn('Subscription has no items', { subscriptionId: subscription.id });
      } else if (items.length === 1) {
        // Single-item subscription (per-seat or flat-rate)
        const subscriptionItem = items[0];
        result.stripeSubscriptionId = subscription.id;
        result.stripeSubscriptionItemId = subscriptionItem.id;
        result.stripePriceId = subscriptionItem.price.id;
        result.licenseCount = subscriptionItem.quantity || 1;

        log.info('Single-item subscription details retrieved', {
          subscriptionId: subscription.id,
          subscriptionItemId: subscriptionItem.id,
          priceId: subscriptionItem.price.id,
          quantity: result.licenseCount,
        });
      } else {
        // Multi-item subscription (base fee + per-user)
        // The per-user item has quantity > 1 or is the one with a quantity matching license count
        // The base fee item has quantity === 1 and a different price
        result.stripeSubscriptionId = subscription.id;

        // Known per-user price IDs from env
        const knownUserPriceIds = [
          process.env.STRIPE_PRO_PRICE_ID,
          process.env.STRIPE_PRO_ANNUAL_PRICE_ID,
        ].filter(Boolean);

        let userItem = items.find(item => knownUserPriceIds.includes(item.price.id));
        let baseItem = items.find(item => !knownUserPriceIds.includes(item.price.id));

        // Fallback: if no known price matched, use quantity heuristic
        if (!userItem) {
          userItem = items.find(item => (item.quantity || 0) > 1) || items[items.length - 1];
          baseItem = items.find(item => item.id !== userItem!.id);
        }

        result.stripeSubscriptionItemId = userItem.id;
        result.stripePriceId = userItem.price.id;
        result.licenseCount = userItem.quantity || 1;

        if (baseItem) {
          result.stripeBaseItemId = baseItem.id;
          result.stripeBasePriceId = baseItem.price.id;
        }

        log.info('Multi-item subscription details retrieved', {
          subscriptionId: subscription.id,
          userItemId: userItem.id,
          userPriceId: userItem.price.id,
          baseItemId: baseItem?.id,
          basePriceId: baseItem?.price.id,
          quantity: result.licenseCount,
        });
      }
    } else {
      log.info('Checkout session is not a subscription', {
        mode: session.mode
      });
    }

    log.info('Successfully fetched Stripe details', {
      checkoutSessionId: input.checkoutSessionId,
      hasSubscription: !!result.stripeSubscriptionId,
    });

    return result;

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    log.error('Failed to fetch Stripe details from checkout session', {
      checkoutSessionId: input.checkoutSessionId,
      error: errorMessage,
    });
    throw new Error(`Failed to fetch Stripe details: ${errorMessage}`);
  }
}

export interface StampStripeCustomerTenantInput {
  tenantId: string;
  stripeCustomerId: string;
}

/**
 * Stamp tenant_id on the Stripe customer a tenant was just bound to, so the
 * ownership guard in getOrImportCustomer accepts the mapping.
 * Refuses unless the tenant's mapping and the global binding both name this
 * tenant for that customer id. Never overwrites another tenant's stamp.
 */
export async function stampStripeCustomerTenant(
  input: StampStripeCustomerTenantInput,
): Promise<StripeCustomerStampResult> {
  const log = logger();
  const knex = await getAdminConnection();
  const db = tenantDb(knex, input.tenantId);

  const mapping = await db.table('stripe_customers')
    .where({ stripe_customer_external_id: input.stripeCustomerId })
    .first('stripe_customer_external_id');
  const binding = await db
    .unscoped('stripe_customer_bindings', 'Stamp guard: confirm the global owner of the Stripe customer id')
    .where({ stripe_customer_external_id: input.stripeCustomerId })
    .first('tenant');
  if (!mapping || binding?.tenant !== input.tenantId) {
    log.warn('Refusing to stamp Stripe customer: mapping or binding does not name the tenant', {
      tenantId: input.tenantId,
      stripeCustomerId: input.stripeCustomerId,
      hasMapping: !!mapping,
      bindingMatches: binding?.tenant === input.tenantId,
    });
    return { outcome: 'refused', reason: 'mapping_mismatch' };
  }

  const result = await stampCustomerTenantMetadata(input.stripeCustomerId, input.tenantId);
  if (result.outcome === 'refused') {
    log.warn('Refusing to stamp Stripe customer', { ...input, reason: result.reason });
  } else {
    log.info('Stripe customer tenant metadata ensured', { ...input, outcome: result.outcome });
  }
  return result;
}

export interface RecordStripeCustomerStampAlertInput {
  tenantId: string;
  stripeCustomerId: string;
  reason: string;
  detail?: string;
  source: 'tenant_creation' | 'reactivation';
}

const STRIPE_CUSTOMER_STAMP_ALERT_MARKER = '[stripe-customer-stamp-failed]';

/**
 * The tenant exists but its Stripe customer could not be stamped, so license
 * changes will be refused as `unstamped` until an operator repairs it. Leaves a
 * durable audit row and emails billing ops.
 */
export async function recordStripeCustomerStampAlert(
  input: RecordStripeCustomerStampAlertInput,
): Promise<{ success: boolean; emailed: boolean }> {
  const log = logger();
  log.error(`${STRIPE_CUSTOMER_STAMP_ALERT_MARKER} Stripe customer tenant metadata was not stamped`, { ...input });

  const knex = await getAdminConnection();
  await auditLog(knex, {
    tenant: input.tenantId,
    operation: 'stripe_customer_stamp_failed',
    tableName: 'stripe_customers',
    recordId: input.stripeCustomerId,
    changedData: {},
    details: {
      tenant: input.tenantId,
      stripe_customer_external_id: input.stripeCustomerId,
      reason: input.reason,
      detail: input.detail ?? null,
      source: input.source,
      recorded_at: new Date().toISOString(),
    },
  });

  const sent = await sendBillingOpsAlert({
    tenantId: input.tenantId,
    subject: `Stripe customer not stamped with tenant: ${input.reason}`,
    title: 'Stripe customer not stamped with tenant',
    lines: [
      `Tenant: ${input.tenantId}`,
      `Stripe customer: ${input.stripeCustomerId}`,
      `Source: ${input.source}`,
      `Reason: ${input.reason}`,
      `Detail: ${input.detail ?? 'n/a'}`,
      'License changes for this tenant are refused until the customer is stamped. ' +
        'Verify ownership, then run repairStripeCustomerMetadata for this tenant or stamp tenant_id in Stripe by hand.',
    ],
    entityType: 'stripe_customer_stamp',
    entityId: input.stripeCustomerId,
  });
  if (!sent.sent && sent.reason === 'no_recipient') {
    log.error(`${STRIPE_CUSTOMER_STAMP_ALERT_MARKER} No billing ops address configured (REACTIVATION_REFUND_ALERT_EMAIL / BILLING_OPS_EMAIL); alert is log + audit row only`, {
      tenantId: input.tenantId,
    });
  }
  return { success: true, emailed: sent.sent };
}
