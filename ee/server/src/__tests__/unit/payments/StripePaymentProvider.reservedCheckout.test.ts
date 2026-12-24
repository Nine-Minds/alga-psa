import { describe, expect, it, vi } from 'vitest';
import { StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

describe('Stripe Checkout reservation pagination', () => {
  const reservationId = 'reservation';
  const params = { customer: 'cus_checkout', expires_at: 1, metadata: { psa_checkout_reservation: reservationId } };
  const match = {
    id: 'cs_match', customer: params.customer, metadata: params.metadata,
    payment_intent: { id: 'pi_checkout', status: 'processing' },
  };

  function fixture() {
    const provider = new StripePaymentProvider('tenant_1');
    const create = vi.fn();
    const list = vi.fn();
    const observe = vi.fn();
    Object.assign(provider, { stripe: {
      customers: { retrieve: vi.fn().mockResolvedValue({ id: params.customer }) },
      checkout: { sessions: { create, list } },
    } });
    return {
      create, list, observe,
      lookup: () => provider.submitReservedCheckout(params, reservationId, true, observe),
    };
  }

  it('awaits the positive observation before reading a page that fails', async () => {
    const { create, list, observe, lookup } = fixture();
    const saved = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    observe.mockImplementation(async () => {
      observed.resolve();
      await saved.promise;
    });
    list.mockResolvedValueOnce({ data: [match], has_more: true })
      .mockRejectedValueOnce(new Error('second page unavailable'));

    const result = expect(lookup()).rejects.toThrow('second page unavailable');
    try {
      await Promise.race([observed.promise, result]);
      expect(observe).toHaveBeenCalledExactlyOnceWith(match);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      saved.resolve();
      await result;
    }
    expect(list).toHaveBeenLastCalledWith({ customer: params.customer, limit: 100, starting_after: match.id });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects duplicate matches after reporting the separately observed payments', async () => {
    const { list, observe, lookup } = fixture();
    const duplicate = { ...match, id: 'cs_duplicate', payment_intent: { id: 'pi_duplicate', status: 'processing' } };
    list.mockResolvedValueOnce({ data: [match], has_more: true })
      .mockResolvedValueOnce({ data: [duplicate], has_more: false });
    await expect(lookup()).rejects.toThrow('Ambiguous Stripe Checkout reservation lookup');
    expect(observe.mock.calls).toEqual([[match], [duplicate]]);
  });

  it.each([
    { ...match, customer: 'cus_wrong' },
    { ...match, metadata: { ...params.metadata, payment_link_id: 'other-reservation' } },
  ])('rejects a matching identifier with contradictory ownership (%j)', async (candidate) => {
    const { list, observe, lookup } = fixture();
    list.mockResolvedValueOnce({ data: [candidate], has_more: true });
    await expect(lookup()).rejects.toThrow('does not match the reservation');
    expect(observe).not.toHaveBeenCalled();
  });

  it('captures the create response before retrieving a newer snapshot that omits the intent', async () => {
    const provider = new StripePaymentProvider('tenant_1');
    const observe = vi.fn();
    const finalSnapshot = { ...match, payment_intent: null };
    const retrieve = vi.fn(async () => {
      expect(observe).toHaveBeenCalledExactlyOnceWith(match);
      return finalSnapshot;
    });
    const create = vi.fn().mockResolvedValue(match);
    Object.assign(provider, { stripe: { checkout: { sessions: { create, retrieve } } } });

    const request = { ...params, expires_at: Math.floor(Date.now() / 1000) + 600 };
    expect(await provider.submitReservedCheckout(request, reservationId, false, observe)).toEqual(finalSnapshot);
    expect(create).toHaveBeenCalledExactlyOnceWith(request, { idempotencyKey: `invoice-checkout:${reservationId}` });
    expect(retrieve).toHaveBeenCalledExactlyOnceWith(match.id);
  });

  it('requires a complete empty search to establish absence', async () => {
    const { list, observe, lookup } = fixture();
    list.mockResolvedValueOnce({ data: [{ id: 'cs_other' }], has_more: true })
      .mockResolvedValueOnce({ data: [], has_more: false });
    expect(await lookup()).toBeNull();
    expect(observe).not.toHaveBeenCalled();
    list.mockResolvedValueOnce({ data: [], has_more: true });
    await expect(lookup()).rejects.toThrow('Incomplete Stripe Checkout reservation lookup');
  });
});
