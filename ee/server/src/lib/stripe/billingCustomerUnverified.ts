import { StripeOwnershipError } from './stripeCustomerOwnership';
import {
  BILLING_CUSTOMER_UNVERIFIED,
  BILLING_CUSTOMER_UNVERIFIED_KEY,
  type BillingCustomerUnverifiedResult,
} from '../billingErrorCodes';

/**
 * The action result for a refused Stripe customer, or null for any other error.
 * Carries a code and a translation key only: never the error's detail or
 * candidate ids, which name other tenants' Stripe customers and stay in the
 * server log getOrImportCustomer already wrote.
 */
export function billingCustomerUnverifiedResult(error: unknown): BillingCustomerUnverifiedResult | null {
  if (!(error instanceof StripeOwnershipError)) return null;
  return {
    success: false,
    error: BILLING_CUSTOMER_UNVERIFIED,
    errorCode: BILLING_CUSTOMER_UNVERIFIED,
    errorKey: BILLING_CUSTOMER_UNVERIFIED_KEY,
  };
}
