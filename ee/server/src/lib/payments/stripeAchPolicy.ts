import type Stripe from 'stripe';

export function classifyStripeAchFailure(code?: string | null, disputeReason?: string | null) {
  switch ((disputeReason ?? code)?.toLowerCase()) {
    case 'r01':
    case 'r09':
    case 'insufficient_funds':
      return { code: 'ach_insufficient_funds', message: 'The bank reported insufficient funds. Arrange payment with the client before collecting again.', park: false };
    case 'r02':
    case 'account_closed':
    case 'bank_account_closed':
      return { code: 'ach_account_closed', message: 'The bank account is closed. Ask the client to add a replacement payment method.', park: true };
    case 'r05':
    case 'r07':
    case 'r08':
    case 'r10':
    case 'r11':
    case 'r29':
    case 'r31':
    case 'unauthorized':
    case 'fraudulent':
    case 'debit_not_authorized':
    case 'mandate_invalid':
    case 'payment_method_mandate_invalid':
      return { code: 'ach_unauthorized', message: 'The debit authorization is unusable. Ask the client to authorize a bank account or add a replacement method.', park: true };
    case 'r03':
    case 'r04':
    case 'r16':
    case 'r20':
    case 'bank_account_frozen':
    case 'bank_account_invalid_details':
    case 'bank_account_unusable':
    case 'incorrect_account_details':
    case 'no_account':
    case 'invalid_account_number':
    case 'account_frozen':
    case 'bank_account_restricted':
      return { code: 'ach_account_unusable', message: 'The bank declined debits from this account. Ask the client to add a replacement payment method.', park: true };
    default:
      return { code: 'ach_return_review', message: 'Stripe did not provide a recognized bank response. Review the payment in Stripe before collecting again.', park: true };
  }
}

export function stripeAchFailureCode(intent: Stripe.PaymentIntent, charge?: Stripe.Charge) {
  // The code fields are provider-specific. Some failures only expose a generic error,
  // so keep the original sanitized code alongside our classification for review.
  return intent.last_payment_error?.payment_method?.us_bank_account?.status_details?.blocked?.network_code
    ?? intent.last_payment_error?.network_decline_code ?? charge?.failure_code ?? intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? null;
}

export function safeStripeFailureCode(code?: string | null): string | null {
  return code && /^[a-z0-9_]{1,90}$/i.test(code) ? code : null;
}
