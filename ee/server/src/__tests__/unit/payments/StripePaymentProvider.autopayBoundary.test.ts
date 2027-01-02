import { describe, expect, it, vi } from 'vitest';
import { StripeAchSubmissionRejected } from '../../../lib/payments/stripeAchPolicy';
import { StripeAutopayPreparationError } from '../../../lib/payments/stripeAutopayParams';
import { StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

/** The real provider over a stubbed Stripe client: the integration suites mock the provider itself. */
function providerWith(intents: { retrieve?: unknown; search?: unknown[] }) {
  const paymentIntents = {
    retrieve: vi.fn(async () => intents.retrieve),
    search: vi.fn(async () => ({ data: intents.search ?? [] })),
  };
  const provider = new StripePaymentProvider('tenant-1');
  Object.assign(provider, { stripe: { paymentIntents } });
  return { provider, paymentIntents };
}

const intent = { id: 'pi_1', metadata: { autopay_attempt_id: 'attempt-1' } };
const query = { query: "metadata['autopay_attempt_id']:'attempt-1'", limit: 1 };

describe('StripePaymentProvider attempt intent lookup', () => {
  it('reads a known intent by ID and rejects one that belongs to another attempt', async () => {
    const { provider, paymentIntents } = providerWith({ retrieve: intent });
    await expect(provider.retrieveAttemptPaymentIntent('attempt-1', 'pi_1')).resolves.toBe(intent);
    await expect(provider.retrieveAttemptPaymentIntent('attempt-2', 'pi_1')).resolves.toBeNull();
    expect(paymentIntents.retrieve).toHaveBeenCalledWith('pi_1');
    expect(paymentIntents.search).not.toHaveBeenCalled();
  });

  it('searches by attempt metadata when no intent ID was stored', async () => {
    const { provider, paymentIntents } = providerWith({ search: [intent] });
    await expect(provider.retrieveAttemptPaymentIntent('attempt-1')).resolves.toBe(intent);
    // Card recovery asks for a second match so duplicate intents are never treated as one.
    expect(paymentIntents.search).toHaveBeenCalledWith({ ...query, limit: 2 });
    expect(paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it('searches for a bank debit with the reconciliation client', async () => {
    const provider = new StripePaymentProvider('tenant-1');
    const search = vi.fn(async () => ({ data: [] }));
    Object.assign(provider, { reconciliationStripe: Promise.resolve({ paymentIntents: { search } }) });
    await expect(provider.retrieveAchAttemptPaymentIntent('attempt-1')).resolves.toBeNull();
    expect(search).toHaveBeenCalledWith(query);
  });
});

const charge = { amount: 5000, currency: 'USD', customerId: 'cus_1', paymentMethodId: 'pm_1', invoiceId: 'invoice-1',
  clientId: 'client-1', billingProfileId: 'profile-1', attemptId: 'attempt-1', idempotencyKey: 'key-1', description: 'Invoice 1' };

describe('StripePaymentProvider auto-pay submission boundary', () => {
  function chargeable(create = vi.fn(async () => ({ id: 'pi_1', status: 'processing' }))) {
    const provider = new StripePaymentProvider('tenant-1');
    Object.assign(provider, { stripe: { paymentIntents: { create } } });
    return { provider, create };
  }

  it('sends nothing when the amount check refuses', async () => {
    const { provider, create } = chargeable();
    await expect(provider.chargeSavedPaymentMethod(charge, async () => null)).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('reports failures before submission by payment type', async () => {
    const { provider, create } = chargeable();
    await expect(provider.chargeSavedPaymentMethod(charge, async () => { throw new Error('unavailable'); }))
      .rejects.toBeInstanceOf(StripeAutopayPreparationError);
    await expect(provider.chargeSavedPaymentMethod({ ...charge, currency: 'EUR', achMandateId: 'mandate_1' }))
      .rejects.toBeInstanceOf(StripeAchSubmissionRejected);
    expect(create).not.toHaveBeenCalled();
  });

  it('submits a bank debit without network retries', async () => {
    const { provider, create } = chargeable();
    await provider.chargeSavedPaymentMethod({ ...charge, achMandateId: 'mandate_1' });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ mandate: 'mandate_1' }),
      { idempotencyKey: 'key-1', maxNetworkRetries: 0 });
  });
});
