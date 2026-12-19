'use server';

import { getLicenseUsage, type LicenseUsage } from '@alga-psa/licensing/server';
import { getSession } from '@alga-psa/auth';
import type { AddOnKey } from '@alga-psa/types';
import {
  checkAccountManagementPermission,
  checkAccountManagementUpdatePermission,
  checkAccountManagementDeletePermission,
} from '@alga-psa/auth/actions';
import { getStripeService, AppleIapBillingError } from '../stripe/StripeService';
import { billingCustomerUnverifiedResult } from '../stripe/billingCustomerUnverified';
import { NO_EXISTING_SUBSCRIPTION } from '../billingErrorCodes';
import { getConnection } from '@/lib/db/db';
import { tenantDb } from '@alga-psa/db';
import { countLicensedInternalUsers } from '@alga-psa/licensing';
import logger from '@alga-psa/core/logger';
import { sendCancellationRequestEmail } from '@alga-psa/email/sendCancellationRequestEmail';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { cancellationFeedbackSchema } from '../cancellationFeedbackValidation';
import {
  IGetSubscriptionInfoResponse,
  IGetPaymentMethodResponse,
  IGetInvoicesResponse,
  IUpdatePaymentMethodResponse,
  ICancelSubscriptionResponse,
  IStripeSubscription,
  IStripePrice,
  IStripeCustomer,
  IScheduledLicenseChange,
} from 'server/src/interfaces/subscription.interfaces';

type AccountManagementLevel = 'read' | 'update' | 'delete';

// The level is required (no default) so every action must choose explicitly:
// read = views/previews, update = billing mutations, delete = cancellation.
async function hasAccountManagementAccess(level: AccountManagementLevel): Promise<boolean> {
  switch (level) {
    case 'read':
      return await checkAccountManagementPermission();
    case 'update':
      return await checkAccountManagementUpdatePermission();
    case 'delete':
      return await checkAccountManagementDeletePermission();
  }
}

function permissionDenied(error = 'Permission denied') {
  return { success: false as const, error };
}

function appleIapBillingActionMessage(error: AppleIapBillingError): string {
  switch (error.code) {
    case 'iap_upgrade_requires_transition':
      return 'Plan changes require moving this Apple-managed subscription to direct billing first.';
    case 'iap_addons_unavailable':
      return 'Add-ons are not available while your subscription is managed by Apple.';
    case 'iap_seat_changes_unavailable':
      return 'Seat changes are not available while your subscription is managed by Apple.';
  }
}

/**
 * Server action to get the current license usage for the session tenant
 * @returns License usage information or error
 */
export async function getLicenseUsageAction(): Promise<{
  success: boolean;
  data?: LicenseUsage;
  error?: string
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'No tenant in session'
      };
    }

    const usage = await getLicenseUsage(session.user.tenant);

    return {
      success: true,
      data: usage,
    };
  } catch (error) {
    console.error('Error getting license usage:', error);
    return {
      success: false,
      error: 'Failed to get license usage',
    };
  }
}

/**
 * Server action to get invoice preview for license change
 * @param quantity - New total number of licenses
 * @returns Invoice preview data or null if no existing subscription
 */
export async function getInvoicePreviewAction(
  quantity: number
): Promise<{
  success: boolean;
  data?: {
    currentQuantity: number;
    newQuantity: number;
    isIncrease: boolean;
    amountDue: number;
    currency: string;
    currentPeriodEnd: string;
    prorationAmount: number;
    remainingAmount: number;
  };
  error?: string;
  errorCode?: string;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied('You do not have permission to manage billing');
    }

    // Validate quantity - must be a positive integer
    if (!Number.isInteger(quantity) || quantity < 1) {
      return {
        success: false,
        error: 'License quantity must be a positive integer (minimum 1)',
      };
    }

    if (quantity > 100000) {
      return {
        success: false,
        error: 'License quantity exceeds maximum allowed (100,000)',
      };
    }

    const stripeService = getStripeService();
    const preview = await stripeService.getUpcomingInvoicePreview(
      session.user.tenant,
      quantity
    );

    if (!preview) {
      return {
        success: false,
        error: 'No existing subscription found',
        errorCode: NO_EXISTING_SUBSCRIPTION,
      };
    }

    return {
      success: true,
      data: {
        ...preview,
        currentPeriodEnd: preview.currentPeriodEnd.toISOString(),
      },
    };
  } catch (error) {
    logger.error('[getInvoicePreviewAction] Error getting invoice preview:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to get invoice preview',
    };
  }
}

/**
 * Server action to create a Stripe checkout session for license purchase or update existing subscription
 * @param quantity - Number of licenses to set as total
 * @returns Checkout session data, update confirmation, or error
 */
export async function createLicenseCheckoutSessionAction(
  quantity: number
): Promise<{
  success: boolean;
  data?: {
    type: 'checkout' | 'updated';
    clientSecret?: string;
    sessionId?: string;
    publishableKey?: string;
    scheduledChange?: boolean;
  };
  error?: string;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('update'))) {
      return permissionDenied('You do not have permission to manage billing');
    }

    // Validate quantity - must be a positive integer
    if (!Number.isInteger(quantity) || quantity < 1) {
      return {
        success: false,
        error: 'License quantity must be a positive integer (minimum 1)',
      };
    }

    // Additional safety check for unreasonably large values
    if (quantity > 100000) {
      return {
        success: false,
        error: 'License quantity exceeds maximum allowed (100,000)',
      };
    }

    logger.info(
      `[createLicenseCheckoutSessionAction] Processing license update for tenant ${session.user.tenant}, quantity: ${quantity}`
    );

    const stripeService = getStripeService();

    // Update existing subscription or create checkout session
    const result = await stripeService.updateOrCreateLicenseSubscription(
      session.user.tenant,
      quantity
    );

    if (result.type === 'updated') {
      // Subscription was updated directly (or scheduled for period end)
      logger.info(
        `[createLicenseCheckoutSessionAction] Subscription ${result.scheduledChange ? 'scheduled' : 'updated'} for tenant ${session.user.tenant}`
      );
      return {
        success: true,
        data: {
          type: 'updated',
          scheduledChange: result.scheduledChange,
        },
      };
    }

    // Checkout session created
    logger.info(`[createLicenseCheckoutSessionAction] Checkout session created for tenant ${session.user.tenant}`);
    return {
      success: true,
      data: {
        type: 'checkout',
        clientSecret: result.clientSecret,
        sessionId: result.sessionId,
        publishableKey: await stripeService.getPublishableKey(),
      },
    };
  } catch (error: any) {
    logger.error('[createLicenseCheckoutSessionAction] Error processing license update:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;

    // Handle Stripe payment errors with user-friendly messages
    let errorMessage = 'Failed to process license update';

    if (error instanceof Error) {
      // Check for Stripe-specific payment failure errors
      if (error.message.includes('payment') || error.message.includes('PaymentIntent')) {
        errorMessage = 'Payment failed. Please check your payment method and try again.';
      } else if (error.message.includes('card')) {
        errorMessage = 'Your card was declined. Please update your payment method and try again.';
      } else if (error.message.includes('insufficient')) {
        errorMessage = 'Payment failed due to insufficient funds. Please try a different payment method.';
      } else {
        errorMessage = 'Failed to process license update. Please try again.';
      }
    }

    // Also check Stripe error codes if available
    if (error?.code === 'card_declined' || error?.decline_code) {
      errorMessage = 'Your card was declined. Please update your payment method and try again.';
    } else if (error?.code === 'insufficient_funds') {
      errorMessage = 'Payment failed due to insufficient funds. Please try a different payment method.';
    } else if (error?.code === 'expired_card') {
      errorMessage = 'Your card has expired. Please update your payment method and try again.';
    }

    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * The tenant's current license total: the canonical license subscription's
 * quantity, falling back to the tenant seat limit for tenants without one.
 */
async function getCurrentLicenseQuantity(tenantId: string): Promise<number> {
  const knex = await getConnection(tenantId);
  const db = tenantDb(knex, tenantId);

  const subscription = await db.table<IStripeSubscription>('stripe_subscriptions')
    .whereIn('status', ['active', 'trialing'])
    .whereRaw("COALESCE(metadata->>'addon_key', '') = ''")
    .orderByRaw("CASE WHEN status = 'active' THEN 0 ELSE 1 END")
    .first();
  if (subscription) {
    return subscription.quantity;
  }

  const tenant = await db.table('tenants').first('licensed_user_count');
  return tenant?.licensed_user_count ?? 0;
}

function validateLicensesToAdd(additional: number): string | null {
  if (!Number.isInteger(additional) || additional < 1) {
    return 'Enter how many licenses to add (minimum 1)';
  }
  if (additional > 100000) {
    return 'License quantity exceeds maximum allowed (100,000)';
  }
  return null;
}

/**
 * Preview adding `additional` licenses on top of the current total.
 * The total is computed here, never trusted from the client, so this path
 * can only ever increase the subscription.
 */
export async function getAddLicensesPreviewAction(
  additional: number
): Promise<{
  success: boolean;
  data?: {
    currentQuantity: number;
    newQuantity: number;
    isIncrease: boolean;
    amountDue: number;
    currency: string;
    currentPeriodEnd: string;
    prorationAmount: number;
    remainingAmount: number;
    isTrialing: boolean;
    trialEnd: string | null;
  };
  error?: string;
  errorCode?: string;
}> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }
    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied('You do not have permission to manage billing');
    }

    const validationError = validateLicensesToAdd(additional);
    if (validationError) {
      return { success: false, error: validationError };
    }

    const current = await getCurrentLicenseQuantity(session.user.tenant);
    const preview = await getStripeService().getUpcomingInvoicePreview(
      session.user.tenant,
      current + additional
    );

    if (!preview) {
      return { success: false, error: 'No existing subscription found', errorCode: NO_EXISTING_SUBSCRIPTION };
    }

    return {
      success: true,
      data: {
        ...preview,
        currentPeriodEnd: preview.currentPeriodEnd.toISOString(),
        trialEnd: preview.trialEnd ? preview.trialEnd.toISOString() : null,
      },
    };
  } catch (error) {
    logger.error('[getAddLicensesPreviewAction] Error getting invoice preview:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return { success: false, error: 'Failed to get invoice preview' };
  }
}

/**
 * Add `additional` licenses to the current total. Reductions go through
 * reduceLicenseCountAction, which enforces the active-user guard.
 */
export async function addLicensesAction(
  additional: number
): Promise<ReturnType<typeof createLicenseCheckoutSessionAction>> {
  const session = await getSession();
  if (!session?.user?.tenant) {
    return { success: false, error: 'Not authenticated' };
  }
  if (!(await hasAccountManagementAccess('update'))) {
    return permissionDenied('You do not have permission to manage billing');
  }

  const validationError = validateLicensesToAdd(additional);
  if (validationError) {
    return { success: false, error: validationError };
  }

  const current = await getCurrentLicenseQuantity(session.user.tenant);
  logger.info(
    `[addLicensesAction] Adding ${additional} licenses for tenant ${session.user.tenant} (current total ${current})`
  );

  return createLicenseCheckoutSessionAction(current + additional);
}

/**
 * Server action to get license pricing information
 * Reads from the tenant's actual subscription in stripe_subscriptions + stripe_prices.
 * Falls back to the STRIPE_PRO_PRICE_ID env var for tenants without a subscription row.
 * @returns License price information or error
 */
export async function getLicensePricingAction(): Promise<{
  success: boolean;
  data?: {
    priceId: string;
    unitAmount: number;
    currency: string;
    interval: string;
  };
  error?: string;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('read');
    if (!hasPermission) {
      return { success: false, error: 'Permission denied' };
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);

    // Try to get pricing from the tenant's actual subscription
    const subscription = await db.table<IStripeSubscription>('stripe_subscriptions')
      .whereIn('status', ['active', 'trialing', 'past_due'])
      .first();

    if (subscription) {
      const price = await db.table<IStripePrice>('stripe_prices')
        .where({ stripe_price_id: subscription.stripe_price_id })
        .first();

      if (price) {
        return {
          success: true,
          data: {
            priceId: price.stripe_price_external_id,
            unitAmount: price.unit_amount,
            currency: price.currency || 'usd',
            interval: price.recurring_interval || 'month',
          },
        };
      }
    }

    // Fallback: fetch from Stripe API using the current Pro per-seat price.
    const proPriceId = process.env.STRIPE_PRO_PRICE_ID;

    if (!proPriceId) {
      return { success: false, error: 'License pricing not configured' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }
    const stripe = await stripeService.getStripeClient();
    const price = await stripe.prices.retrieve(proPriceId);

    if (!price) {
      return { success: false, error: 'Failed to retrieve price from Stripe' };
    }

    return {
      success: true,
      data: {
        priceId: price.id,
        unitAmount: price.unit_amount || 0,
        currency: price.currency,
        interval: price.recurring?.interval || 'month',
      },
    };
  } catch (error) {
    logger.error('[getLicensePricingAction] Error getting license pricing:', error);
    return {
      success: false,
      error: 'Failed to get license pricing',
    };
  }
}

/**
 * Get subscription information for the current tenant
 * Fetches from stripe_subscriptions table
 */
export async function getSubscriptionInfoAction(): Promise<IGetSubscriptionInfoResponse> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied('Permission denied');
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);

    // Get active, trialing, or past_due subscription with related price info
    const subscription = await db.table<IStripeSubscription>('stripe_subscriptions')
      .whereIn('status', ['active', 'trialing', 'past_due'])
      .first();

    if (!subscription) {
      return {
        success: false,
        error: 'No active, trialing, or past due subscription found',
      };
    }

    // Get price info
    const price = await db.table<IStripePrice>('stripe_prices')
      .where({
        stripe_price_id: subscription.stripe_price_id,
      })
      .first();

    if (!price) {
      return {
        success: false,
        error: 'Price information not found',
      };
    }

    // Calculate monthly amount
    const monthlyAmount = (price.unit_amount / 100) * subscription.quantity;

    return {
      success: true,
      data: {
        subscription_id: subscription.stripe_subscription_external_id,
        status: subscription.status,
        current_period_start: subscription.current_period_start || new Date().toISOString(),
        current_period_end: subscription.current_period_end || new Date().toISOString(),
        next_billing_date: subscription.current_period_end || new Date().toISOString(),
        monthly_amount: monthlyAmount,
        quantity: subscription.quantity,
        billing_interval: subscription.billing_interval || 'month',
        cancel_at: subscription.cancel_at,
        canceled_at: subscription.canceled_at,
      },
    };
  } catch (error) {
    logger.error('[getSubscriptionInfoAction] Error:', error);
    return {
      success: false,
      error: 'Failed to get subscription info',
    };
  }
}

/**
 * Get payment method information from Stripe
 * Fetches from Stripe API since we don't store full card details
 */
export async function getPaymentMethodInfoAction(): Promise<IGetPaymentMethodResponse> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied('You do not have permission to manage billing');
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);
    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return {
        success: false,
        error: 'Stripe billing is not configured',
      };
    }

    // Get customer from database
    const customer = await db.table<IStripeCustomer>('stripe_customers')
      .first();

    if (!customer) {
      return {
        success: false,
        error: 'No customer record found',
      };
    }

    // Fetch payment methods from Stripe
    const stripe = await stripeService.getStripeClient();
    const paymentMethods = await stripe.paymentMethods.list({
      customer: customer.stripe_customer_external_id,
      type: 'card',
      limit: 1,
    });

    if (paymentMethods.data.length === 0) {
      return {
        success: false,
        error: 'No payment method on file',
      };
    }

    const paymentMethod = paymentMethods.data[0];
    const card = paymentMethod.card;

    if (!card) {
      return {
        success: false,
        error: 'Invalid payment method',
      };
    }

    return {
      success: true,
      data: {
        card_brand: card.brand,
        card_last4: card.last4,
        card_exp_month: card.exp_month,
        card_exp_year: card.exp_year,
        billing_email: customer.email,
      },
    };
  } catch (error) {
    logger.error('[getPaymentMethodInfoAction] Error:', error);
    return {
      success: false,
      error: 'Failed to get payment method',
    };
  }
}

/**
 * Get recent invoices from Stripe
 * Fetches from Stripe API
 */
export async function getRecentInvoicesAction(limit: number = 10): Promise<IGetInvoicesResponse> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied('You do not have permission to manage billing');
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);
    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return {
        success: true,
        data: [],
      };
    }

    // Get customer from database
    const customer = await db.table<IStripeCustomer>('stripe_customers')
      .first();

    if (!customer) {
      return {
        success: false,
        error: 'No customer record found',
      };
    }

    // Fetch invoices from Stripe
    const stripe = await stripeService.getStripeClient();
    const invoices = await stripe.invoices.list({
      customer: customer.stripe_customer_external_id,
      limit,
    });

    const invoiceData = invoices.data.map((invoice: any) => {
      // Format period label
      const periodDate = new Date(invoice.created * 1000);
      const periodLabel = periodDate.toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric',
      });

      return {
        invoice_id: invoice.id,
        invoice_number: invoice.number,
        period_label: periodLabel,
        paid_at: invoice.status_transitions?.paid_at
          ? new Date(invoice.status_transitions.paid_at * 1000).toISOString()
          : null,
        amount: invoice.amount_paid / 100, // Convert cents to dollars
        status: invoice.status,
        invoice_pdf_url: invoice.invoice_pdf,
      };
    });

    return {
      success: true,
      data: invoiceData,
    };
  } catch (error) {
    logger.error('[getRecentInvoicesAction] Error:', error);
    return {
      success: false,
      error: 'Failed to get invoices',
    };
  }
}

/**
 * Create a Stripe Customer Portal session for updating payment method
 * Returns a URL to redirect the user to
 */
export async function createCustomerPortalSessionAction(): Promise<IUpdatePaymentMethodResponse> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('update'))) {
      return permissionDenied('You do not have permission to manage billing');
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);
    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return {
        success: false,
        error: 'Stripe billing is not configured',
      };
    }

    // Get customer from database
    const customer = await db.table<IStripeCustomer>('stripe_customers')
      .first();

    if (!customer) {
      return {
        success: false,
        error: 'No customer record found',
      };
    }

    // Create billing portal session
    const stripe = await stripeService.getStripeClient();
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: customer.stripe_customer_external_id,
      return_url: `${process.env.NEXT_PUBLIC_APP_URL}/msp/settings?tab=account`,
    });

    return {
      success: true,
      data: {
        portal_url: portalSession.url,
      },
    };
  } catch (error) {
    logger.error('[createCustomerPortalSessionAction] Error:', error);
    return {
      success: false,
      error: 'Failed to create portal session',
    };
  }
}

/**
 * Submit cancellation feedback
 * Sends feedback email to support (does NOT actually cancel the subscription)
 */
export async function sendCancellationFeedbackAction(
  reasonText: string,
  reasonCategory?: string
): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('update'))) {
      return permissionDenied('You do not have permission to cancel the subscription');
    }

    const feedbackResult = cancellationFeedbackSchema.safeParse({ reasonText, reasonCategory });

    if (!feedbackResult.success) {
      return {
        success: false,
        error: 'Invalid cancellation feedback',
      };
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);

    // Get subscription details (active, trialing, or past_due — all are cancelable)
    const subscription = await db.table<IStripeSubscription>('stripe_subscriptions')
      .whereIn('status', ['active', 'trialing', 'past_due'])
      .first();

    if (!subscription) {
      return {
        success: false,
        error: 'No active, trialing, or past due subscription found',
      };
    }

    // Get pricing info
    const price = await db.table<IStripePrice>('stripe_prices')
      .where({ stripe_price_id: subscription.stripe_price_id })
      .first();

    const monthlyCost = price ? (price.unit_amount / 100) * subscription.quantity : 0;

    // Get tenant info
    const tenant = await db.table('tenants')
      .first('client_name', 'email');

    // Import the email function dynamically
    const { sendCancellationFeedbackEmail } = await import('@alga-psa/email');

    // Send email to support
    await sendCancellationFeedbackEmail({
      tenantName: tenant?.client_name || 'Unknown',
      tenantEmail: tenant?.email || session.user.email,
      reasonText: feedbackResult.data.reasonText,
      reasonCategory: feedbackResult.data.reasonCategory,
      licenseCount: subscription.quantity,
      monthlyCost,
      cancelAt: (() => {
        const periodEnd = subscription.current_period_end;
        return periodEnd
          ? new Date(periodEnd).toLocaleDateString()
          : 'unknown';
      })(),
    });

    logger.info(
      `[sendCancellationFeedbackAction] Cancellation feedback sent for tenant ${session.user.tenant}`
    );

    return {
      success: true,
    };
  } catch (error) {
    logger.error('[sendCancellationFeedbackAction] Error:', error);
    return {
      success: false,
      error: 'Failed to send cancellation feedback',
    };
  }
}

/**
 * Cancel subscription at period end
 * Updates the subscription to cancel at the end of the current billing period
 */
export async function cancelSubscriptionAction(): Promise<ICancelSubscriptionResponse> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('delete'))) {
      return permissionDenied('You do not have permission to cancel the subscription');
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);
    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return {
        success: false,
        error: 'Stripe billing is not configured',
      };
    }

    // Get active, trialing, or past_due subscription. Trialing subs cancel just like
    // active ones via cancel_at_period_end: Stripe treats the trial as the current
    // period, so the subscription cancels at trial_end and the customer is never
    // charged. past_due subs cancel at period end too, stopping further dunning.
    const subscription = await db.table<IStripeSubscription>('stripe_subscriptions')
      .whereIn('status', ['active', 'trialing', 'past_due'])
      .first();

    if (!subscription) {
      return {
        success: false,
        error: 'No active, trialing, or past due subscription found',
      };
    }

    // Cancel subscription at period end via Stripe
    const stripe = await stripeService.getStripeClient();

    // If the subscription has an attached schedule (e.g. from a pending license decrease),
    // release it first — the schedule is irrelevant if the user is canceling entirely.
    const stripeSubscription = await stripe.subscriptions.retrieve(
      subscription.stripe_subscription_external_id
    );
    if (stripeSubscription.schedule) {
      const scheduleId = typeof stripeSubscription.schedule === 'string'
        ? stripeSubscription.schedule
        : stripeSubscription.schedule.id;
      try {
        logger.info(
          `[cancelSubscriptionAction][tenant=${session.user.tenant}] Releasing subscription schedule ${scheduleId} before cancellation`
        );
        await stripe.subscriptionSchedules.release(scheduleId);
      } catch (releaseError) {
        throw new Error(
          `Failed to release subscription schedule ${scheduleId}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`
        );
      }
    }

    const updatedSubscription = await stripe.subscriptions.update(
      subscription.stripe_subscription_external_id,
      {
        cancel_at_period_end: true,
      }
    );

    // Update local database (clear schedule metadata if present)
    const { scheduled_quantity, schedule_id, ...remainingMetadata } = subscription.metadata || {};
    await db.table<IStripeSubscription>('stripe_subscriptions')
      .where({
        stripe_subscription_id: subscription.stripe_subscription_id,
      })
      .update({
        cancel_at: updatedSubscription.cancel_at ? new Date(updatedSubscription.cancel_at * 1000).toISOString() : null,
        metadata: Object.keys(remainingMetadata).length > 0 ? remainingMetadata : null,
        updated_at: knex.fn.now(),
      });

    const cancelAtDate = new Date(updatedSubscription.cancel_at * 1000).toISOString();

    logger.info(
      `[cancelSubscriptionAction][tenant=${session.user.tenant}] Subscription ${subscription.stripe_subscription_external_id} set to cancel at period end`
    );

    // Send cancellation request received email (fire-and-forget, don't block the response)
    try {
      const tenant = await db.table('tenants')
        .select('email', 'client_name')
        .first();

      if (tenant?.email) {
        const tenantName = tenant.client_name || 'your organization';
        // Format the cancel date in the recipient's locale, not a hardcoded en-US.
        // A locale lookup must never block the cancellation email itself.
        const locale = await resolveEmailLocale(session.user.tenant, {
          email: tenant.email,
          userType: 'internal',
        }).catch(() => 'en');
        await sendCancellationRequestEmail({
          tenantName,
          recipientName: tenant.client_name || tenantName,
          recipientEmail: tenant.email,
          cancelAtDate,
          locale,
        });
        logger.info(
          `[cancelSubscriptionAction][tenant=${session.user.tenant}] Cancellation request email sent to ${tenant.email}`
        );
      } else {
        logger.warn(
          `[cancelSubscriptionAction][tenant=${session.user.tenant}] Tenant has no email on file; skipping cancellation request email`
        );
      }
    } catch (emailError) {
      // Don't fail the cancellation if email fails
      logger.error(
        `[cancelSubscriptionAction][tenant=${session.user.tenant}] Failed to send cancellation request email:`,
        emailError
      );
    }

    return {
      success: true,
      data: {
        subscription_id: subscription.stripe_subscription_external_id,
        cancel_at: cancelAtDate,
      },
    };
  } catch (error) {
    logger.error('[cancelSubscriptionAction] Error:', error);
    return {
      success: false,
      error: 'Failed to cancel subscription',
    };
  }
}

/**
 * Get count of active (non-deactivated) internal users for a tenant
 * Used for validating license reductions
 */
async function getActiveUserCount(tenantId: string): Promise<number> {
  return countLicensedInternalUsers(await getConnection(tenantId), tenantId);
}

/**
 * Reduce license count with validation
 * - Validates new quantity < current quantity
 * - Checks active user count constraint
 * - Schedules reduction at period end (Stripe handles automatically)
 */
async function reduceLicenseCount(
  tenantId: string,
  newQuantity: number
): Promise<{
  success: boolean;
  data?: {
    scheduledChange: boolean;
    effectiveDate: string;
    currentQuantity: number;
    newQuantity: number;
    creditAmount?: number;
    currency?: string;
  };
  error?: string;
  needsDeactivation?: boolean;
  activeUserCount?: number;
  requestedQuantity?: number;
}> {
  try {
    logger.info(
      `[reduceLicenseCount] Processing license reduction for tenant ${tenantId}, new quantity: ${newQuantity}`
    );

    // Validate new quantity is a positive integer
    if (!Number.isInteger(newQuantity) || newQuantity < 1) {
      return {
        success: false,
        error: 'License quantity must be a positive integer (minimum 1)',
      };
    }

    // Additional safety check for unreasonably large values
    if (newQuantity > 100000) {
      return {
        success: false,
        error: 'License quantity exceeds maximum allowed (100,000)',
      };
    }

    const knex = await getConnection(tenantId);
    const db = tenantDb(knex, tenantId);

    // Get current license count
    const tenant = await db.table('tenants')
      .first('licensed_user_count');

    if (!tenant) {
      return {
        success: false,
        error: 'Tenant not found',
      };
    }

    const currentQuantity = tenant.licensed_user_count || 0;

    // Validate this is actually a reduction
    if (newQuantity >= currentQuantity) {
      return {
        success: false,
        error: `Cannot reduce licenses. Current: ${currentQuantity}, Requested: ${newQuantity}. Use the 'Add Licenses' flow to increase licenses.`,
      };
    }

    // Check active user count
    const activeUserCount = await getActiveUserCount(tenantId);

    if (newQuantity < activeUserCount) {
      const usersToDeactivate = activeUserCount - newQuantity;
      return {
        success: false,
        error: `Cannot reduce to ${newQuantity} licenses. You have ${activeUserCount} active users. Please deactivate ${usersToDeactivate} user${usersToDeactivate > 1 ? 's' : ''} first.`,
        needsDeactivation: true,
        activeUserCount,
        requestedQuantity: newQuantity,
      };
    }

    // Use StripeService to update subscription (scheduled for period end)
    const stripeService = getStripeService();
    const result = await stripeService.updateOrCreateLicenseSubscription(tenantId, newQuantity);

    if (result.type !== 'updated') {
      return {
        success: false,
        error: 'Unexpected result from subscription update',
      };
    }

    // Get subscription details for effective date (active or trialing)
    const subscription = await db.table<IStripeSubscription>('stripe_subscriptions')
      .whereIn('status', ['active', 'trialing'])
      .first();

    if (!subscription || !subscription.current_period_end) {
      return {
        success: false,
        error: 'Could not determine effective date for license reduction',
      };
    }

    const effectiveDate = new Date(subscription.current_period_end).toISOString();

    logger.info(
      `[reduceLicenseCount] Successfully scheduled license reduction for tenant ${tenantId} from ${currentQuantity} to ${newQuantity}, effective ${effectiveDate}`
    );

    return {
      success: true,
      data: {
        scheduledChange: true,
        effectiveDate,
        currentQuantity,
        newQuantity,
      },
    };
  } catch (error) {
    logger.error('[reduceLicenseCount] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to reduce license count',
    };
  }
}

/**
 * Server action to reduce license count for the current tenant
 * Validates and schedules license reduction at period end
 */
export async function reduceLicenseCountAction(
  newQuantity: number
): Promise<{
  success: boolean;
  data?: {
    scheduledChange: boolean;
    effectiveDate: string;
    currentQuantity: number;
    newQuantity: number;
    creditAmount?: number;
    currency?: string;
  };
  error?: string;
  needsDeactivation?: boolean;
  activeUserCount?: number;
  requestedQuantity?: number;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('update'))) {
      return permissionDenied('You do not have permission to reduce license count');
    }

    logger.info(
      `[reduceLicenseCountAction] Reducing licenses for tenant ${session.user.tenant} to ${newQuantity}`
    );

    return await reduceLicenseCount(session.user.tenant, newQuantity);
  } catch (error) {
    logger.error('[reduceLicenseCountAction] Error:', error);
    return {
      success: false,
      error: 'Failed to reduce license count',
    };
  }
}

/**
 * Get scheduled license changes for the current tenant
 * Returns information about any pending license reductions
 */
export async function getScheduledLicenseChangesAction(): Promise<{
  success: boolean;
  data?: IScheduledLicenseChange | null;
  error?: string;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return {
        success: false,
        error: 'Not authenticated',
      };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied('Permission denied');
    }

    logger.info(`[getScheduledLicenseChangesAction] Getting scheduled changes for tenant ${session.user.tenant}`);

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return {
        success: true,
        data: null,
      };
    }
    const scheduledChanges = await stripeService.getScheduledLicenseChanges(session.user.tenant);

    if (!scheduledChanges) {
      return {
        success: true,
        data: null,
      };
    }

    // Convert to interface format with ISO date string
    return {
      success: true,
      data: {
        current_quantity: scheduledChanges.current_quantity,
        scheduled_quantity: scheduledChanges.scheduled_quantity,
        effective_date: scheduledChanges.effective_date.toISOString(),
        current_monthly_cost: scheduledChanges.current_monthly_cost,
        scheduled_monthly_cost: scheduledChanges.scheduled_monthly_cost,
        monthly_savings: scheduledChanges.monthly_savings,
      },
    };
  } catch (error) {
    logger.error('[getScheduledLicenseChangesAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to get scheduled license changes',
    };
  }
}

/**
 * Upgrade the tenant's subscription to a new tier.
 * Modifies the Stripe subscription items directly (no redirect to Stripe).
 */
export async function upgradeTierAction(
  targetTier: 'pro',
  interval: 'month' | 'year' = 'month'
): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to change the subscription plan' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    try {
      const result = await stripeService.upgradeTier(session.user.tenant, targetTier, interval);
      return result;
    } catch (err) {
      if (err instanceof AppleIapBillingError) {
        // UI should have routed to startIapUpgradeAction in this case, but
        // surface a clear error if someone clicked the wrong button.
        return { success: false, error: appleIapBillingActionMessage(err) };
      }
      throw err;
    }
  } catch (error) {
    logger.error('[upgradeTierAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to upgrade plan',
    };
  }
}

/**
 * Downgrade the tenant's subscription to Solo.
 * Validates active user count in the Stripe service before changing pricing.
 */
export async function downgradeTierAction(
  interval: 'month' | 'year' = 'month'
): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to change the subscription plan' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.downgradeTier(session.user.tenant, interval);
  } catch (error) {
    logger.error('[downgradeTierAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to downgrade plan',
    };
  }
}

/**
 * Create an embedded Stripe checkout session for an add-on purchase.
 */
export async function purchaseAddOnAction(
  addOn: AddOnKey,
  interval: 'month' | 'year' = 'month'
): Promise<{
  success: boolean;
  data?: {
    clientSecret: string;
    sessionId: string;
    publishableKey: string;
  };
  error?: string;
}> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to manage add-ons' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    const result = await stripeService.purchaseAddOn(session.user.tenant, addOn, interval);
    if (!result.success || !result.clientSecret || !result.sessionId) {
      return { success: false, error: result.error || 'Failed to create add-on checkout session' };
    }

    return {
      success: true,
      data: {
        clientSecret: result.clientSecret,
        sessionId: result.sessionId,
        publishableKey: await stripeService.getPublishableKey(),
      },
    };
  } catch (error) {
    logger.error('[purchaseAddOnAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to purchase add-on',
    };
  }
}

/**
 * Cancel an active add-on subscription for the current tenant.
 */
export async function cancelAddOnAction(
  addOn: AddOnKey
): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await getSession();

    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to manage add-ons' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.cancelAddOn(session.user.tenant, addOn);
  } catch (error) {
    logger.error('[cancelAddOnAction] Error:', error);
    return {
      success: false,
      error: 'Failed to cancel add-on',
    };
  }
}

/**
 * Get a preview of what upgrading to a new tier will cost.
 * Used by the UI to show a confirmation dialog before charging.
 */
export async function getUpgradePreviewAction(
  targetTier: 'pro',
  interval: 'month' | 'year' = 'month'
): Promise<{
  success: boolean;
  error?: string;
  currentMonthly?: number;
  newUserPrice?: number;
  newMonthly?: number;
  userCount?: number;
  currency?: string;
  prorationAmount?: number;
  annualAvailable?: boolean;
  annualUserPrice?: number;
  annualTotal?: number;
}> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied();
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.getUpgradePreview(session.user.tenant, targetTier, interval);
  } catch (error) {
    logger.error('[getUpgradePreviewAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to get upgrade preview',
    };
  }
}

/**
 * Switch billing interval (monthly <-> annual) at end of current period
 */
export async function switchBillingIntervalAction(
  newInterval: 'month' | 'year'
): Promise<{ success: boolean; error?: string; effectiveDate?: string }> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to change the billing interval' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.switchBillingInterval(session.user.tenant, newInterval);
  } catch (error) {
    logger.error('[switchBillingIntervalAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to switch billing interval',
    };
  }
}

/**
 * Get a preview of switching billing interval
 */
export async function getIntervalSwitchPreviewAction(
  newInterval: 'month' | 'year'
): Promise<{
  success: boolean;
  error?: string;
  currentInterval?: 'month' | 'year';
  currentTotal?: number;
  newTotal?: number;
  newUserPrice?: number;
  userCount?: number;
  effectiveDate?: string;
  savingsPercent?: number;
}> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied();
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.getIntervalSwitchPreview(session.user.tenant, newInterval);
  } catch (error) {
    logger.error('[getIntervalSwitchPreviewAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to get interval switch preview',
    };
  }
}

/**
 * Self-service Pro trial for established Solo customers.
 * Solo trial customers are blocked to prevent stacking free trials.
 */
export async function startSoloProTrialAction(): Promise<{ success: boolean; error?: string; trialEnd?: string }> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to manage the subscription' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.startSoloProTrial(session.user.tenant);
  } catch (error) {
    logger.error('[startSoloProTrialAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to start Pro trial',
    };
  }
}

// ============================================================================
// Apple IAP → Stripe transition actions
// ============================================================================

export type IapBillingContext = {
  billingSource: 'stripe' | 'apple_iap';
  iap: null | {
    originalTransactionId: string;
    status: string;
    autoRenewStatus: boolean;
    expiresAt: string | null;
    hasPendingTransition: boolean;
  };
};

/**
 * Return billing_source and IAP sub state for the session tenant. The UI
 * uses this to decide whether to show the Apple-specific upgrade flow and
 * the pending-transition banner.
 */
export async function getIapBillingContextAction(): Promise<{
  success: boolean;
  data?: IapBillingContext;
  error?: string;
}> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    if (!(await hasAccountManagementAccess('read'))) {
      return permissionDenied();
    }

    const knex = await getConnection(session.user.tenant);
    const db = tenantDb(knex, session.user.tenant);
    const tenant = await db.table('tenants')
      .first<{ billing_source: string | null }>('billing_source');

    const billingSource = (tenant?.billing_source ?? 'stripe') as 'stripe' | 'apple_iap';

    if (billingSource !== 'apple_iap') {
      return { success: true, data: { billingSource, iap: null } };
    }

    const iap = await db.table('apple_iap_subscriptions')
      .whereIn('status', ['active', 'grace_period'])
      .orderBy('created_at', 'desc')
      .first<{
        original_transaction_id: string;
        status: string;
        auto_renew_status: boolean;
        expires_at: Date | null;
        transition_stripe_subscription_external_id: string | null;
      }>(
        'original_transaction_id',
        'status',
        'auto_renew_status',
        'expires_at',
        'transition_stripe_subscription_external_id',
      );

    return {
      success: true,
      data: {
        billingSource,
        iap: iap
          ? {
              originalTransactionId: iap.original_transaction_id,
              status: iap.status,
              autoRenewStatus: iap.auto_renew_status,
              expiresAt: iap.expires_at ? new Date(iap.expires_at).toISOString() : null,
              hasPendingTransition: !!iap.transition_stripe_subscription_external_id,
            }
          : null,
      },
    };
  } catch (error) {
    logger.error('[getIapBillingContextAction] Error:', error);
    return {
      success: false,
      error: 'Failed to get billing context',
    };
  }
}

/**
 * Start an Apple IAP → Stripe transition. Returns one of:
 *   - { needsAutoRenewOff, expiresAt } — show "cancel auto-renew first" modal
 *   - { alreadyPending: true } — user already has a transition pending
 *   - { checkout: { clientSecret, sessionId, publishableKey } } — show Stripe Checkout
 *   - { error } — failed
 */
export async function startIapUpgradeAction(
  targetTier: 'pro',
  interval: 'month' | 'year' = 'month',
): Promise<{
  success: boolean;
  needsAutoRenewOff?: boolean;
  expiresAt?: string;
  alreadyPending?: boolean;
  checkout?: { clientSecret: string; sessionId: string; publishableKey: string };
  error?: string;
}> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to change the subscription plan' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    const result = await stripeService.startIapToStripeTransition(
      session.user.tenant,
      targetTier,
      interval,
    );

    switch (result.type) {
      case 'needs_auto_renew_off':
        return { success: true, needsAutoRenewOff: true, expiresAt: result.expiresAt };

      case 'already_pending':
        return { success: true, alreadyPending: true };

      case 'checkout': {
        const publishableKey = await stripeService.getPublishableKey();
        return {
          success: true,
          checkout: {
            clientSecret: result.clientSecret,
            sessionId: result.sessionId,
            publishableKey,
          },
        };
      }

      case 'error':
      default:
        return { success: false, error: (result as { error: string }).error };
    }
  } catch (error) {
    logger.error('[startIapUpgradeAction] Error:', error);
    const unverified = billingCustomerUnverifiedResult(error);
    if (unverified) return unverified;
    return {
      success: false,
      error: 'Failed to start Apple upgrade',
    };
  }
}

/**
 * Cancel a pending Apple → Stripe transition. Cancels the Stripe trial sub,
 * clears the transition pointer, and reverts tenants.plan back to solo.
 */
export async function cancelIapTransitionAction(): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const session = await getSession();
    if (!session?.user?.tenant) {
      return { success: false, error: 'Not authenticated' };
    }

    const hasPermission = await hasAccountManagementAccess('update');
    if (!hasPermission) {
      return { success: false, error: 'You do not have permission to manage the subscription' };
    }

    const stripeService = getStripeService();
    if (!(await stripeService.isConfigured())) {
      return { success: false, error: 'Stripe billing is not configured' };
    }

    return await stripeService.cancelIapToStripeTransition(session.user.tenant);
  } catch (error) {
    logger.error('[cancelIapTransitionAction] Error:', error);
    return {
      success: false,
      error: 'Failed to cancel transition',
    };
  }
}
