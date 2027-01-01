/**
 * What a license order's checkout session says. Shared by the payments webhook
 * and the Enterprise sweep so both issue on the same terms and under the same
 * issuance id.
 */
// LEVERAGE: boundary appliance-license — checkout session parsing for license issuance; belongs in ee/server/src/lib/licensing with the webhook's license handler
import type Stripe from 'stripe';

/** A license is issued only once payment is confirmed. */
export function isCheckoutPaymentConfirmed(session: Pick<Stripe.Checkout.Session, 'payment_status'>): boolean {
  return session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
}

export interface LicenseCheckoutOrder {
  submissionId: string;
  tier: 'pro';
  seats?: number;
  transport: string;
  stripeSubId: string;
  /** Keys the issuance workflow id. */
  paymentIntentId: string;
}

/** The sweep reads sessions with these expanded; the issuance id must be built from plain ids. */
const idOf = (value: string | { id: string } | null | undefined): string | undefined =>
  typeof value === 'string' ? value : value?.id;

/** Null when the session does not carry what issuance needs. */
export function readLicenseCheckoutOrder(session: Stripe.Checkout.Session): LicenseCheckoutOrder | null {
  const metadata = session.metadata ?? {};
  const submissionId = metadata.service_request_submission_id;
  // Preserve orders created before Premium was retired without allowing the
  // legacy value into the active appliance-license model.
  const tier = metadata.tier === 'premium' ? 'pro' : metadata.tier;
  const transport = metadata.transport;
  if (!submissionId || tier !== 'pro' || !transport) return null;

  return {
    submissionId,
    tier,
    seats: metadata.seats ? parseInt(metadata.seats, 10) : undefined,
    transport,
    stripeSubId: idOf(session.subscription) || session.id,
    paymentIntentId: idOf(session.payment_intent) || session.id,
  };
}
