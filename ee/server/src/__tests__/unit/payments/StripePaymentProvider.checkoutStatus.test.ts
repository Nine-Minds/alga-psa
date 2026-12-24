import { describe, expect, it, vi } from 'vitest';
import { StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

describe('Stripe Checkout closure evidence', () => {
  it.each([
    { sessionStatus: 'open', intentStatus: 'canceled', expected: 'pending' },
    { sessionStatus: 'complete', intentStatus: 'canceled', expected: 'cancelled' },
    { sessionStatus: 'expired', intentStatus: 'canceled', expected: 'cancelled' },
    { sessionStatus: 'complete', intentStatus: 'succeeded', expected: 'succeeded' },
  ])('reports $expected for a $sessionStatus session with a $intentStatus intent', async ({
    sessionStatus, intentStatus, expected,
  }) => {
    const retrieve = vi.fn().mockResolvedValue({
      id: 'cs_checkout',
      status: sessionStatus,
      payment_status: intentStatus === 'succeeded' ? 'paid' : 'unpaid',
      amount_total: 45_000,
      currency: 'usd',
      payment_intent: {
        id: 'pi_checkout',
        status: intentStatus,
        amount: 45_000,
        currency: 'usd',
        created: 1_750_000_000,
      },
    });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } } } });

    expect(await provider.getPaymentLinkStatus('cs_checkout')).toMatchObject({
      status: expected, paymentId: 'pi_checkout',
    });
    expect(retrieve).toHaveBeenCalledWith('cs_checkout', { expand: ['payment_intent'] });
  });

  it('withholds contradictory amount evidence for a payable Checkout session', async () => {
    const retrieve = vi.fn().mockResolvedValue({
      id: 'cs_checkout', status: 'open', payment_status: 'unpaid', amount_total: 45_000, currency: 'usd',
      payment_intent: { id: 'pi_checkout', status: 'requires_payment_method', amount: 50_000, currency: 'usd' },
    });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } } } });

    expect(await provider.getPaymentLinkStatus('cs_checkout')).toBeNull();
  });

  it.each([
    { outcome: 'exhausted empty list', data: [], hasMore: false, verified: true },
    { outcome: 'incomplete list', data: [], hasMore: true, verified: false },
    { outcome: 'possible payment', data: [{ id: 'pi_processing' }], hasMore: false, verified: false },
  ])('requires independent intent history for unused closure ($outcome)', async ({ data, hasMore, verified }) => {
    const retrieve = vi.fn().mockResolvedValue({
      id: 'cs_checkout', mode: 'payment', customer: { id: 'cus_checkout' }, created: 1_750_000_000,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    });
    const list = vi.fn().mockResolvedValue({ data, has_more: hasMore });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } }, paymentIntents: { list } } });

    expect(await provider.getVerifiedUnusedCheckout('cs_checkout')).toEqual(verified
      ? expect.objectContaining({ status: 'cancelled', paymentId: 'cs_checkout', amount: 45_000, currency: 'USD' })
      : null);
    expect(retrieve).toHaveBeenCalledExactlyOnceWith('cs_checkout', { expand: ['payment_intent', 'customer'] });
    expect(list).toHaveBeenCalledExactlyOnceWith({ customer: 'cus_checkout', created: { gte: 1_750_000_000 }, limit: 1 });
  });

  it('requires an exact payment-mode session with an existing customer and explicit null intent', async () => {
    const session = {
      id: 'cs_checkout', mode: 'payment', customer: { id: 'cus_checkout' }, created: 1_750_000_000,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    };
    const retrieve = vi.fn();
    const list = vi.fn();
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } }, paymentIntents: { list } } });

    for (const mismatch of [
      { id: 'cs_other' }, { mode: 'subscription' }, { customer: null }, { customer: 'cus_checkout' },
      { customer: { id: 'cus_checkout', deleted: true } }, { created: undefined },
      { payment_intent: undefined }, { payment_intent: 'pi_checkout' }, { status: 'open' }, { payment_status: 'paid' },
    ]) {
      retrieve.mockResolvedValueOnce({ ...session, ...mismatch });
      expect(await provider.getVerifiedUnusedCheckout('cs_checkout')).toBeNull();
    }
    expect(list).not.toHaveBeenCalled();
  });
});
