import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import { evaluateStripeAch, stripeAchFields } from '../../../lib/payments/stripeAchEligibility';
import { classifyStripeAchFailure, stripeAchFailureCode } from '../../../lib/payments/stripeAchPolicy';
import { buildAutopayPaymentIntentRequest } from '../../../lib/payments/stripeAutopayParams';

const method = { id: 'pm_bank', type: 'us_bank_account', customer: 'cus_client',
  us_bank_account: { last4: '1234', bank_name: 'Test Bank', status_details: null } } as Stripe.PaymentMethod;
const setup = { id: 'seti_bank', customer: 'cus_client', payment_method: 'pm_bank', payment_method_types: ['us_bank_account'],
  status: 'succeeded', usage: 'off_session', mandate: 'mandate_bank', livemode: false, on_behalf_of: null } as Stripe.SetupIntent;
const mandate = { id: 'mandate_bank', payment_method: 'pm_bank', status: 'active', type: 'multi_use',
  payment_method_details: { type: 'us_bank_account' }, livemode: false,
  customer_acceptance: { type: 'offline', accepted_at: 1700000000 } } as Stripe.Mandate;

describe('Stripe ACH authorization', () => {
  it('accepts a verified SetupIntent and linked active multi-use mandate, retaining only safe fields', async () => {
    const lookup = vi.fn(async () => mandate);
    const evidence = await evaluateStripeAch('cus_client', method, [setup], lookup);
    expect(lookup).toHaveBeenCalledWith('mandate_bank');
    expect(evidence).toMatchObject({ verification: 'verified', reason: null,
      authorization: { mandateId: 'mandate_bank', acceptedAt: 1700000000, acceptanceType: 'offline' } });
    expect(stripeAchFields(evidence)).toEqual({ bank_verification_status: 'verified', stripe_setup_intent_id: 'seti_bank',
      stripe_mandate_id: 'mandate_bank', mandate_accepted_at: new Date(1700000000000), mandate_acceptance_type: 'offline' });
  });

  it('models microdeposit verification before attachment and accepts the same setup once verified', async () => {
    const lookup = vi.fn(async () => mandate);
    const pending = { ...setup, status: 'requires_action', next_action: { type: 'verify_with_microdeposits' } } as Stripe.SetupIntent;
    expect(await evaluateStripeAch('cus_client', { ...method, customer: null }, [pending], lookup))
      .toMatchObject({ verification: 'pending', reason: 'bank-verification-pending', authorization: null });
    expect(lookup).not.toHaveBeenCalled();
    expect(await evaluateStripeAch('cus_client', method, [setup], lookup)).toMatchObject({ verification: 'verified', reason: null });
  });

  it.each([['canceled', 'expired'], ['requires_payment_method', 'failed']] as const)('records %s verification', async (status, verification) => {
    expect(await evaluateStripeAch('cus_client', method, [{ ...setup, status }], async () => mandate))
      .toMatchObject({ verification, authorization: null });
  });

  it.each([
    null,
    { ...mandate, status: 'inactive' },
    { ...mandate, status: 'pending' },
    { ...mandate, type: 'single_use' },
    { ...mandate, payment_method: 'pm_other' },
    { ...mandate, on_behalf_of: 'acct_other' },
    { ...mandate, livemode: true },
    { ...mandate, customer_acceptance: { type: 'online', accepted_at: 0 } },
  ])('excludes an unprovable mandate', async (candidate) => {
    expect(await evaluateStripeAch('cus_client', method, [setup], async () => candidate as Stripe.Mandate | null))
      .toMatchObject({ verification: 'verified', reason: 'bank-mandate-unusable', authorization: null });
  });

  it('excludes on-session consent, mismatched SetupIntent customer, and detached methods', async () => {
    const lookup = vi.fn(async () => mandate);
    expect(await evaluateStripeAch('cus_client', method, [{ ...setup, usage: 'on_session' }], lookup))
      .toMatchObject({ reason: 'bank-mandate-unusable' });
    expect(await evaluateStripeAch('cus_client', method, [{ ...setup, customer: 'cus_other' }], lookup))
      .toMatchObject({ reason: 'bank-verification-unproven' });
    expect(await evaluateStripeAch('cus_client', { ...method, customer: null }, [setup], lookup))
      .toMatchObject({ reason: 'bank-not-attached' });
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('Stripe ACH debit request and return policy', () => {
  it('sends an off-session intent with the explicit mandate and rejects a non-USD debit', () => {
    const request = { amount: 100, currency: 'USD', customerId: 'cus_client', paymentMethodId: 'pm_bank',
      invoiceId: 'invoice', clientId: 'client', billingProfileId: 'profile', attemptId: 'attempt', idempotencyKey: 'key', description: 'Invoice fixture',
      achMandateId: 'mandate_bank' };
    expect(buildAutopayPaymentIntentRequest('tenant', request)).toMatchObject({
      params: { currency: 'usd', off_session: true, confirm: true, mandate: 'mandate_bank', payment_method_types: ['us_bank_account'] },
      options: { idempotencyKey: 'key' },
    });
    expect(() => buildAutopayPaymentIntentRequest('tenant', { ...request, currency: 'EUR' })).toThrow('USD');
    expect(buildAutopayPaymentIntentRequest('tenant', { ...request, achMandateId: undefined, currency: 'EUR' }).params)
      .toMatchObject({ currency: 'eur' });
  });

  it.each([
    ['R01', 'ach_insufficient_funds', false], ['insufficient_funds', 'ach_insufficient_funds', false],
    ['R02', 'ach_account_closed', true], ['bank_account_closed', 'ach_account_closed', true],
    ['R10', 'ach_unauthorized', true], ['debit_not_authorized', 'ach_unauthorized', true],
    ['unknown', 'ach_return_review', true],
  ])('classifies %s without inheriting card retry behavior', (code, expected, park) => {
    expect(classifyStripeAchFailure(code)).toMatchObject({ code: expected, park });
  });

  it('reads normalized Stripe failure codes and preserves a raw network code when supplied', () => {
    expect(stripeAchFailureCode({ last_payment_error: { code: 'bank_account_closed' } } as unknown as Stripe.PaymentIntent))
      .toBe('bank_account_closed');
    expect(stripeAchFailureCode({ last_payment_error: { code: 'debit_not_authorized', network_decline_code: 'R10' } } as Stripe.PaymentIntent))
      .toBe('R10');
    expect(classifyStripeAchFailure(null, 'insufficient_funds').park).toBe(false);
  });
});
