import { describe, expect, it, vi } from 'vitest';
import { StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

describe('Stripe Checkout closure evidence', () => {
  it.each([
    { sessionStatus: 'open', intentStatus: 'canceled', expected: 'cancelled' },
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

  it.each(['amount', 'currency'] as const)('isolates contradictory %s evidence to protected verification', async (field) => {
    const retrieve = vi.fn().mockResolvedValue({
      id: 'cs_checkout', status: 'open', payment_status: 'unpaid', amount_total: 45_000, currency: 'usd',
      payment_intent: {
        id: 'pi_checkout', status: 'requires_payment_method',
        amount: field === 'amount' ? 50_000 : 45_000, currency: field === 'currency' ? 'eur' : 'usd',
      },
    });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } } } });

    const capture = vi.fn();
    expect(await provider.getProtectedCheckoutStatus('cs_checkout', capture)).toBeNull();
    expect(capture).toHaveBeenCalledExactlyOnceWith(await retrieve.mock.results[0]!.value, undefined);
    expect(await provider.getPaymentLinkStatus('cs_checkout')).toMatchObject({
      paymentId: 'pi_checkout', status: 'requires_action',
      amount: field === 'amount' ? 50_000 : 45_000, currency: field === 'currency' ? 'EUR' : 'USD',
    });
  });

  it.each([
    { outcome: 'exhausted empty list', data: [], hasMore: false, verified: true },
    { outcome: 'incomplete list', data: [], hasMore: true, verified: false },
    { outcome: 'possible payment', data: [{ id: 'pi_processing' }], hasMore: false, verified: false },
  ])('requires independent intent history for unused closure ($outcome)', async ({ data, hasMore, verified }) => {
    const retrieve = vi.fn().mockResolvedValue({
      id: 'cs_checkout', mode: 'payment', customer: { id: 'cus_checkout' }, created: 1_750_000_000, expires_at: 1_750_086_400,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    });
    const list = vi.fn().mockResolvedValue({ data, has_more: hasMore });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } }, paymentIntents: { list } } });

    expect(await provider.getVerifiedUnusedCheckout('cs_checkout')).toEqual(verified
      ? expect.objectContaining({ status: 'cancelled', paymentId: 'cs_checkout', amount: 45_000, currency: 'USD' })
      : null);
    expect(retrieve).toHaveBeenCalledExactlyOnceWith('cs_checkout', { expand: ['payment_intent', 'customer'] });
    expect(list).toHaveBeenCalledExactlyOnceWith({ customer: 'cus_checkout', created: { gte: 1_750_000_000, lte: 1_750_086_400 }, limit: 100 });
  });

  it('excludes only payments attributed to another invoice and checks every page', async () => {
    const customer = 'cus_checkout';
    const created = 1_750_000_000;
    const expiresAt = created + 86_400;
    const retrieve = vi.fn().mockResolvedValue({
      id: 'cs_checkout', mode: 'payment', customer: { id: customer }, created, expires_at: expiresAt,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    });
    const other = { id: 'pi_other', customer, created: expiresAt, status: 'succeeded', amount: 45_000, currency: 'usd' };
    const candidate = { ...other, id: 'pi_candidate', created };
    const list = vi.fn().mockImplementation(({ starting_after }) => starting_after
      ? { data: [candidate], has_more: false }
      : { data: [other], has_more: true });
    const association = (paymentIntent: string) => ({
      id: 'cs_other', customer, payment_intent: paymentIntent, mode: 'payment', status: 'complete', payment_status: 'paid',
    });
    const sessions = vi.fn().mockImplementation(({ payment_intent }) => ({
      data: [association(payment_intent)], has_more: false,
    }));
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve, list: sessions } }, paymentIntents: { list } } });

    const verify = () => provider.getVerifiedUnusedCheckout('cs_checkout', undefined, undefined, {
      capture: async (entry) => entry.associationVerified && entry.checkout?.id === 'cs_other' ? 'other' : 'uncertain',
    });
    expect(await provider.getVerifiedUnusedCheckout('cs_checkout')).toBeNull();
    expect(await verify()).toMatchObject({ paymentId: 'cs_checkout' });
    expect(list).toHaveBeenLastCalledWith({
      customer, created: { gte: created, lte: expiresAt }, limit: 100, starting_after: other.id,
    });
    expect(sessions).toHaveBeenLastCalledWith({ payment_intent: candidate.id, limit: 1 });

    for (const result of [
      { data: [], has_more: false },
      { data: [{ id: 'cs_checkout', customer, payment_intent: candidate.id }], has_more: false },
      { data: [{ id: 'cs_other', customer, payment_intent: 'pi_wrong' }], has_more: false },
      { data: [{ id: 'cs_other', customer, payment_intent: candidate.id }], has_more: true },
    ]) {
      sessions.mockResolvedValueOnce({ data: [association(other.id)], has_more: false })
        .mockResolvedValueOnce(result);
      expect(await verify()).toBeNull();
    }
    list.mockResolvedValue({ data: [other], has_more: true });
    expect(await verify()).toBeNull();
  });

  it.each(['empty continuation', 'repeated intent'])('rejects cancellation when history contains %s', async (scenario) => {
    const customer = 'cus_checkout';
    const created = 1_750_000_000;
    const session = {
      id: 'cs_checkout', mode: 'payment', customer: { id: customer }, created, expires_at: created + 86_400,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    };
    const intent = { id: 'pi_cancelled', customer, created, status: 'canceled', amount: 45_000, currency: 'usd' };
    const retrieve = vi.fn().mockResolvedValue(session);
    const list = vi.fn().mockResolvedValueOnce({ data: [intent], has_more: true }).mockResolvedValueOnce(
      scenario === 'empty continuation' ? { data: [], has_more: true } : { data: [intent], has_more: false },
    );
    const sessions = vi.fn().mockResolvedValue({
      data: [{ ...session, customer, payment_intent: intent.id }], has_more: false,
    });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve, list: sessions } }, paymentIntents: { list } } });

    expect(await provider.getVerifiedUnusedCheckout(session.id)).toBeNull();
    expect(list).toHaveBeenLastCalledWith({
      customer, created: { gte: created, lte: session.expires_at }, limit: 100, starting_after: intent.id,
    });
  });

  it.each(['expanded session', 'customer history'])('returns processing evidence during unused verification from %s', async (source) => {
    const customer = 'cus_checkout';
    const created = 1_750_000_000;
    const session = {
      id: 'cs_checkout', mode: 'payment', customer: { id: customer }, created, expires_at: created + 86_400,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    };
    const intent = { id: 'pi_checkout', customer, created, status: 'processing', amount: 45_000, currency: 'usd' };
    const retrieve = vi.fn().mockResolvedValue(source === 'expanded session' ? { ...session, payment_intent: intent } : session);
    const paymentIntents = vi.fn().mockResolvedValue({ data: [intent], has_more: false });
    const list = vi.fn().mockResolvedValue({
      data: [{ ...session, customer, payment_intent: intent.id }], has_more: false,
    });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve, list } }, paymentIntents: { list: paymentIntents } } });

    expect(await provider.getVerifiedUnusedCheckout(session.id)).toMatchObject({
      paymentId: intent.id, status: 'processing', checkout: { sessionId: session.id, intentStatus: 'processing' },
    });
    expect(paymentIntents).toHaveBeenCalledTimes(source === 'customer history' ? 1 : 0);
  });

  it.each(['same page', 'next page', 'failed next page'])('captures exact history associations before continuing (%s)', async (scenario) => {
    const customer = 'cus_checkout';
    const created = 1_750_000_000;
    const session = {
      id: 'cs_checkout', mode: 'payment', customer: { id: customer }, created, expires_at: created + 600,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    };
    const original = { id: 'pi_original', customer, status: 'canceled', amount: 45_000, currency: 'usd' };
    const competing = { ...original, id: 'pi_competing', status: 'processing' };
    const processed: string[] = [];
    const capture = vi.fn(async (candidate) => { processed.push(candidate.payment_intent.id); });
    const complete = vi.fn();
    const list = vi.fn().mockImplementation(async ({ starting_after }) => {
      if (starting_after) {
        expect(processed).toEqual([original.id]);
        if (scenario === 'failed next page') throw new Error('Stripe unavailable');
        return { data: [competing], has_more: false };
      }
      return scenario === 'same page'
        ? { data: [original, competing], has_more: false }
        : { data: [original], has_more: true };
    });
    const sessions = vi.fn().mockImplementation(async ({ payment_intent }) => {
      if (payment_intent === competing.id) expect(processed).toEqual([original.id]);
      return { data: [{ ...session, customer, payment_intent }], has_more: false };
    });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: {
      checkout: { sessions: { retrieve: vi.fn().mockResolvedValue(session), list: sessions } },
      paymentIntents: { list },
    } });

    expect(await provider.getVerifiedUnusedCheckout(session.id, capture, complete)).toBeNull();
    expect(processed).toEqual(scenario === 'failed next page' ? [original.id] : [original.id, competing.id]);
    expect(complete).toHaveBeenCalledTimes(scenario === 'failed next page' ? 0 : 1);
  });

  it.each(['exhausted', 'wrong amount', 'wrong currency', 'incomplete', 'failed'])(
    'requires exhaustive matching history for a posted payment (%s)', async (scenario) => {
      const customer = 'cus_checkout';
      const intent = { id: 'pi_paid', customer, status: 'succeeded', amount: 15_000, currency: 'usd' };
      const session = {
        id: 'cs_checkout', mode: 'payment', customer: { id: customer }, created: 1_750_000_000,
        expires_at: 1_750_086_400, status: 'complete', payment_status: 'paid', payment_intent: intent,
        amount_total: intent.amount, currency: intent.currency,
      };
      const list = vi.fn().mockResolvedValueOnce({ data: [intent], has_more: true });
      if (scenario === 'failed') list.mockRejectedValueOnce(new Error('Stripe unavailable'));
      else list.mockResolvedValueOnce({ data: [], has_more: scenario === 'incomplete' });
      const associations = vi.fn().mockResolvedValue({
        data: [{
          ...session, customer, payment_intent: intent.id,
          amount_total: scenario === 'wrong amount' ? 50_000 : session.amount_total,
          currency: scenario === 'wrong currency' ? 'eur' : session.currency,
        }],
        has_more: false,
      });
      const provider = new StripePaymentProvider('tenant_1');
      Object.assign(provider, { stripe: {
        checkout: { sessions: { retrieve: vi.fn().mockResolvedValue(session), list: associations } },
        paymentIntents: { list },
      } });
      const exhausted = vi.fn();
      const result = await provider.getVerifiedUnusedCheckout(session.id, vi.fn(), exhausted, {
        paid: { amount: intent.amount, currency: 'USD' },
      });

      if (scenario === 'exhausted') {
        expect(result).toMatchObject({ status: 'succeeded', paymentId: intent.id });
        expect(exhausted).toHaveBeenCalledOnce();
      } else {
        expect(result).toBeNull();
        expect(exhausted).not.toHaveBeenCalled();
      }
    },
  );

  it('requires an exact payment-mode session with an existing customer and explicit null intent', async () => {
    const session = {
      id: 'cs_checkout', mode: 'payment', customer: { id: 'cus_checkout' }, created: 1_750_000_000, expires_at: 1_750_086_400,
      status: 'expired', payment_status: 'unpaid', payment_intent: null, amount_total: 45_000, currency: 'usd',
    };
    const retrieve = vi.fn();
    const list = vi.fn();
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { retrieve } }, paymentIntents: { list } } });

    for (const mismatch of [
      { id: 'cs_other' }, { mode: 'subscription' }, { customer: null }, { customer: 'cus_checkout' },
      { customer: { id: 'cus_checkout', deleted: true } }, { created: undefined },
      { expires_at: undefined }, { expires_at: 1_749_999_999 }, { expires_at: 1_750_000_000.5 },
      { payment_intent: undefined }, { payment_intent: 'pi_checkout' }, { status: 'open' }, { payment_status: 'paid' },
    ]) {
      retrieve.mockResolvedValueOnce({ ...session, ...mismatch });
      expect(await provider.getVerifiedUnusedCheckout('cs_checkout')).toBeNull();
    }
    expect(list).not.toHaveBeenCalled();
  });
});

describe('Stripe Checkout expiration response', () => {
  const unexpired = () => {
    const expire = vi.fn().mockResolvedValue({ id: 'cs_checkout', status: 'complete', payment_intent: null });
    const provider = new StripePaymentProvider('tenant_1');
    Object.assign(provider, { stripe: { checkout: { sessions: { expire } } } });
    return provider;
  };

  it('is ignored for an ordinary link', async () => {
    await expect(unexpired().expirePaymentLink('cs_checkout')).resolves.toBeUndefined();
  });

  it('is refused when payment verification is required', async () => {
    await expect(unexpired().expirePaymentLink('cs_checkout', { requirePaymentVerification: true }))
      .rejects.toThrow('did not confirm expiration');
  });
});
