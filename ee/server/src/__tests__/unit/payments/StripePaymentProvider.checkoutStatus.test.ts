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

});
