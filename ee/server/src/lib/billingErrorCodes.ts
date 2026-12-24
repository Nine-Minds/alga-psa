/**
 * Billing action failures the screens name, shared by the server actions and the
 * browser. `billing_customer_unverified`: the workspace's Stripe customer could not
 * be verified as its own, so every billing call refuses until support links it.
 * Retrying cannot help.
 */
export const BILLING_CUSTOMER_UNVERIFIED = 'billing_customer_unverified' as const;

/** A license preview found no subscription to change: the purchase goes to checkout instead. */
export const NO_EXISTING_SUBSCRIPTION = 'no_existing_subscription' as const;

/** msp/licensing key of the message shown for BILLING_CUSTOMER_UNVERIFIED. */
export const BILLING_CUSTOMER_UNVERIFIED_KEY = 'billingErrors.customerUnverified' as const;

export interface BillingCustomerUnverifiedResult {
  success: false;
  error: typeof BILLING_CUSTOMER_UNVERIFIED;
  errorCode: typeof BILLING_CUSTOMER_UNVERIFIED;
  errorKey: typeof BILLING_CUSTOMER_UNVERIFIED_KEY;
}

export function isBillingCustomerUnverified(result: unknown): boolean {
  return !!result && typeof result === 'object'
    && (result as { errorCode?: unknown }).errorCode === BILLING_CUSTOMER_UNVERIFIED;
}
