import type Stripe from 'stripe';

export type BankVerificationStatus = 'pending' | 'verified' | 'failed' | 'expired';
export type StripeAchEvidence = {
  verification: BankVerificationStatus | null;
  setupIntentId: string | null;
  authorization: { mandateId: string; acceptedAt: number; acceptanceType: 'online' | 'offline' } | null;
  reason: 'bank-not-attached' | 'bank-verification-pending' | 'bank-verification-unproven' | 'bank-mandate-unusable' | null;
};

export function stripeObjectId(value: string | { id: string } | null | undefined): string | null {
  return typeof value === 'string' ? value : value?.id ?? null;
}

export function supportsStripeAchCurrency(currency: string | null | undefined): boolean {
  return currency?.toLowerCase() === 'usd';
}

export async function evaluateStripeAch(
  customerId: string,
  method: Pick<Stripe.PaymentMethod, 'id' | 'type' | 'customer' | 'us_bank_account'>,
  setupIntents: Stripe.SetupIntent[],
  retrieveMandate: (id: string) => Promise<Stripe.Mandate | null>,
): Promise<StripeAchEvidence> {
  const result: StripeAchEvidence = { verification: null, setupIntentId: null, authorization: null, reason: 'bank-verification-unproven' };
  if (method.type !== 'us_bank_account' || !method.us_bank_account) return result;
  const attached = stripeObjectId(method.customer) === customerId;
  const matching = setupIntents.filter((setup) => stripeObjectId(setup.customer) === customerId
    && stripeObjectId(setup.payment_method) === method.id && setup.payment_method_types.includes('us_bank_account')
    && !setup.on_behalf_of);
  for (const setup of matching) {
    if (setup.status === 'succeeded' && attached) {
      result.verification = 'verified';
      result.setupIntentId = setup.id;
      result.reason = 'bank-mandate-unusable';
      if (method.us_bank_account.status_details?.blocked) continue;
      const mandateId = stripeObjectId(setup.mandate);
      if (setup.usage !== 'off_session' || !mandateId) continue;
      const mandate = await retrieveMandate(mandateId);
      const acceptance = mandate?.customer_acceptance;
      if (mandate?.id === mandateId && mandate.status === 'active' && mandate.type === 'multi_use' && !mandate.on_behalf_of
        && mandate.livemode === setup.livemode && stripeObjectId(mandate.payment_method) === method.id
        && mandate.payment_method_details.type === 'us_bank_account' && acceptance
        && typeof acceptance.accepted_at === 'number' && Number.isInteger(acceptance.accepted_at) && acceptance.accepted_at > 0
        && (acceptance.type === 'online' || acceptance.type === 'offline')) {
        return { ...result, authorization: { mandateId, acceptedAt: acceptance.accepted_at, acceptanceType: acceptance.type }, reason: null };
      }
    }
  }
  if (result.verification === 'verified') return result;
  const latest = matching[0];
  if (latest && (attached || !method.customer)) {
    if (latest.status === 'requires_action' && latest.next_action?.type === 'verify_with_microdeposits') {
      return { ...result, setupIntentId: latest.id, verification: 'pending', reason: 'bank-verification-pending' };
    }
    if (latest.status === 'canceled' || latest.status === 'requires_payment_method') {
      result.verification = latest.status === 'canceled' || latest.last_setup_error?.code === 'payment_method_microdeposit_verification_timeout'
        ? 'expired' : 'failed';
      result.setupIntentId = latest.id;
    }
  }
  return attached ? result : { ...result, reason: 'bank-not-attached' };
}

export function stripeAchFields(evidence: StripeAchEvidence) {
  return {
    bank_verification_status: evidence.verification,
    stripe_setup_intent_id: evidence.setupIntentId,
    stripe_mandate_id: evidence.authorization?.mandateId ?? null,
    mandate_accepted_at: evidence.authorization ? new Date(evidence.authorization.acceptedAt * 1000) : null,
    mandate_acceptance_type: evidence.authorization?.acceptanceType ?? null,
  };
}
