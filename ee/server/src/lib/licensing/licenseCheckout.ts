/**
 * How the payment for a license checkout stands, as the sweep and the operator
 * script read it.
 */
import type Stripe from 'stripe';
import { isCheckoutPaymentConfirmed } from '@alga-psa/integrations/lib/licenseCheckoutSession';

export type LicenseCheckoutState = 'open' | 'expired' | 'paid' | 'payment_failed' | 'processing';

/** The PaymentIntent behind a one-off checkout, and behind a subscription's first invoice. */
const EXPAND_PAYMENT = ['payment_intent', 'invoice.payment_intent', 'subscription.latest_invoice.payment_intent'];

/** The paths as API version 2024-12-18.acacia has them; the installed SDK's types are newer. */
interface ExpandedInvoice {
  payment_intent?: Stripe.PaymentIntent | string | null;
}
interface ExpandedCheckout {
  payment_intent?: Stripe.PaymentIntent | string | null;
  invoice?: ExpandedInvoice | string | null;
  subscription?: { latest_invoice?: ExpandedInvoice | string | null } | string | null;
}

const expanded = <T extends object>(value: T | string | null | undefined): T | undefined =>
  value && typeof value === 'object' ? value : undefined;

function paymentIntentStatus(session: Stripe.Checkout.Session): string | undefined {
  const checkout = session as unknown as ExpandedCheckout;
  if (session.mode === 'payment') return expanded(checkout.payment_intent)?.status;
  if (session.mode !== 'subscription') return undefined;
  const invoice = expanded(checkout.invoice) ?? expanded(expanded(checkout.subscription)?.latest_invoice);
  return expanded(invoice?.payment_intent)?.status;
}

function checkoutState(session: Stripe.Checkout.Session): LicenseCheckoutState {
  if (session.status === 'expired') return 'expired';
  if (session.status !== 'complete') return 'open';
  if (isCheckoutPaymentConfirmed(session)) return 'paid';
  // A completed checkout can still be waiting for its money. Only a PaymentIntent that
  // says so ends the wait; anything missing or unrecognised stays open to change.
  const status = paymentIntentStatus(session);
  return status === 'requires_payment_method' || status === 'canceled' ? 'payment_failed' : 'processing';
}

export async function retrieveLicenseCheckout(
  stripe: Stripe,
  sessionId: string,
  requestOptions?: Stripe.RequestOptions
): Promise<{ session: Stripe.Checkout.Session; state: LicenseCheckoutState }> {
  const session = requestOptions
    ? await stripe.checkout.sessions.retrieve(sessionId, { expand: EXPAND_PAYMENT }, requestOptions)
    : await stripe.checkout.sessions.retrieve(sessionId, { expand: EXPAND_PAYMENT });
  return { session, state: checkoutState(session) };
}
