import type Stripe from 'stripe';
import type { ChargeSavedPaymentMethodRequest } from '@alga-psa/types';
import type { SavedPaymentMethodChargeResult } from '@alga-psa/types';

import { supportsStripeAchCurrency } from './stripeAchEligibility';

/** Stripe client initialization or request construction failed before submission. */
export class StripeAutopayPreparationError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Stripe autopay preparation failed', { cause });
    this.name = 'StripeAutopayPreparationError';
  }
}

export function buildAutopayPaymentIntentRequest(tenantId: string, request: ChargeSavedPaymentMethodRequest & { achMandateId?: string }): {
  params: Stripe.PaymentIntentCreateParams;
  options: Stripe.RequestOptions;
} {
  if (request.achMandateId && !supportsStripeAchCurrency(request.currency)) throw new Error('US bank accounts require a USD invoice');
  return {
    params: {
      amount: request.amount,
      currency: request.currency.toLowerCase(),
      customer: request.customerId,
      payment_method: request.paymentMethodId,
      off_session: true,
      ...(request.achMandateId ? { mandate: request.achMandateId, payment_method_types: ['us_bank_account'] } : {}),
      confirm: true,
      metadata: {
        tenant_id: tenantId,
        invoice_id: request.invoiceId,
        client_id: request.clientId,
        billing_profile_id: request.billingProfileId,
        autopay_attempt_id: request.attemptId,
      },
      description: request.description,
    },
    options: { idempotencyKey: request.idempotencyKey },
  };
}

export function mapStripeAutopayError(error: { type?: string; code?: string; declineCode?: string; message?: string; paymentIntentId?: string }): SavedPaymentMethodChargeResult | null {
  if (error.type !== 'StripeCardError' && error.code !== 'authentication_required') return null;
  return {
    status: error.code === 'authentication_required' ? 'requires_action' : 'failed',
    paymentIntentId: error.paymentIntentId ?? '',
    failureCode: error.code,
    declineCode: error.declineCode,
    message: error.message,
  };
}
