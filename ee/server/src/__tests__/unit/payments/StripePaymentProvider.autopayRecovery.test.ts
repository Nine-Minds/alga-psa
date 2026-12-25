import { describe, expect, it, vi } from 'vitest';
import { StripePaymentProvider, type AutopaySubmissionReservation } from '../../../lib/payments/StripePaymentProvider';

function fixture() {
  const provider = new StripePaymentProvider('tenant');
  const list = vi.fn();
  const search = vi.fn();
  const retrieve = vi.fn();
  const create = vi.fn();
  const endpoint = process.env.STRIPE_API_BASE_URL ?? 'https://api.stripe.com';
  Object.assign(provider, {
    config: { secretKey: 'sk_test_synthetic' },
    stripe: { accounts: { retrieve: async () => ({ id: 'acct_original' }) }, paymentIntents: { list, search, retrieve, create } },
  });
  const reservation: AutopaySubmissionReservation = {
    providerScope: JSON.stringify(['acct_original', 'test', endpoint]),
    reservedAt: new Date().toISOString(),
    requestFingerprint: 'synthetic',
    authorizedAt: '1700000000',
    request: {
      amount: 45_000, currency: 'USD', customerId: 'cus_original', paymentMethodId: 'pm_original',
      invoiceId: 'invoice', clientId: 'client', billingProfileId: 'profile', attemptId: 'attempt',
      idempotencyKey: 'original-key', description: 'Invoice 1',
    },
  };
  return { provider, reservation, list, search, retrieve, create };
}

describe('Stripe autopay recovery evidence', () => {
  it('requires a complete current customer list on the original account to return absence', async () => {
    const { provider, reservation, list, search } = fixture();
    list.mockResolvedValueOnce({ has_more: true, data: [] }).mockResolvedValueOnce({ has_more: false, data: [] });
    expect(await provider.observeReservedAutopayIntent(reservation, null)).toBeUndefined();
    expect(await provider.observeReservedAutopayIntent(reservation, null)).toBeNull();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_original', limit: 100 }));
    expect(search).not.toHaveBeenCalled();
    expect(await provider.observeReservedAutopayIntent({ ...reservation, providerScope: 'different-account' }, null)).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('keeps missing attempt metadata on a possible charge inconclusive', async () => {
    const { provider, reservation, list } = fixture();
    list.mockResolvedValue({ has_more: false, data: [{
      id: 'pi_without_metadata', customer: reservation.request.customerId, status: 'succeeded',
      amount: 45_000, currency: 'usd', metadata: {},
    }] });
    expect(await provider.observeReservedAutopayIntent(reservation, null)).toBeUndefined();
  });

  it('rejects competing matches and retrieves a bound intent by ID', async () => {
    const { provider, reservation, list, retrieve } = fixture();
    const intent = { id: 'pi_original', customer: reservation.request.customerId, status: 'succeeded',
      amount: 45_000, currency: 'usd', metadata: { autopay_attempt_id: 'attempt' } };
    const conflict = { ...intent, id: 'pi_conflicting' };
    const capture = vi.fn(async () => true);
    list.mockResolvedValueOnce({ has_more: true, data: [intent] })
      .mockImplementationOnce(async () => {
        expect(capture).toHaveBeenCalledExactlyOnceWith([intent]);
        return { has_more: false, data: [conflict] };
      });
    expect(await provider.observeReservedAutopayIntent(reservation, null, undefined, capture)).toBeUndefined();
    expect(capture.mock.calls).toEqual([[[intent]], [[conflict]]]);
    retrieve.mockResolvedValueOnce(intent);
    expect(await provider.observeReservedAutopayIntent(reservation, intent.id)).toEqual(intent);
    expect(retrieve).toHaveBeenCalledExactlyOnceWith(intent.id);
  });

  it.each(['repeated cursor', 'missing completion marker', 'provider error'])(
    'does not return absence or accept the first page when the next page has %s',
    async (problem) => {
      const { provider, reservation, list } = fixture();
      const intent = { id: 'pi_original', customer: reservation.request.customerId, status: 'succeeded',
        amount: 45_000, currency: 'usd', metadata: { autopay_attempt_id: 'attempt' } };
      list.mockResolvedValueOnce({ has_more: true, data: [intent] });
      if (problem === 'provider error') {
        list.mockRejectedValueOnce(new Error('Stripe page unavailable'));
        await expect(provider.observeReservedAutopayIntent(reservation, null)).rejects.toThrow('Stripe page unavailable');
      } else {
        list.mockResolvedValueOnce(problem === 'repeated cursor'
          ? { has_more: true, data: [intent] }
          : { data: [] });
        expect(await provider.observeReservedAutopayIntent(reservation, null)).toBeUndefined();
      }
      expect(list).toHaveBeenCalledTimes(2);
      expect(list.mock.calls[1][0]).toMatchObject({ starting_after: 'pi_original' });
    },
  );

  it('checks the deadline immediately before sending the bounded same-key submission', async () => {
    const { provider, reservation, create } = fixture();
    const submit = await provider.prepareSavedPaymentMethodCharge(reservation.request);
    await expect(submit(Date.now() - 1)).rejects.toThrow('submission window closed');
    expect(create).not.toHaveBeenCalled();
    create.mockResolvedValue({ id: 'pi_original', status: 'succeeded' });
    await expect(submit(Date.now() + 60_000)).resolves.toMatchObject({ paymentIntentId: 'pi_original' });
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      amount: 45_000, customer: 'cus_original', payment_method: 'pm_original', confirm: true,
    }), { idempotencyKey: 'original-key', maxNetworkRetries: 0, timeout: 30_000 });
  });
});
