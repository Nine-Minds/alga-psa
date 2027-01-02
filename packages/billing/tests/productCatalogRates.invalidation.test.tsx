// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyCatalogRateChange } from '@alga-psa/ui/lib/catalogRateNotifications';
import { resetProductCatalogRatesCache, useProductCatalogRates } from '../src/hooks/useProductCatalogRates';

const actions = vi.hoisted(() => ({
  revision: vi.fn(),
  rates: vi.fn(),
  cost: vi.fn(),
  session: { user: { tenant: 'tenant-a', id: 'user-a' }, session_id: 'session-a' },
}));

vi.mock('next-auth/react', async () => {
  const { createContext } = await import('react');
  return {
    SessionContext: createContext({
      get data() { return actions.session; },
      status: 'authenticated',
    }),
  };
});

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getProductCatalogRateRevision: actions.revision,
  getServiceCatalogRatesForCurrency: actions.rates,
  getServiceCatalogCostInfo: actions.cost,
}));

class MockChannel {
  static instances: MockChannel[] = [];
  onmessage?: (message: { data: unknown }) => void;
  close = vi.fn();
  postMessage = vi.fn();

  constructor(readonly name: string) {
    MockChannel.instances.push(this);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const rev = (revision: string, canViewCost = true, effectiveDate = '2026-12-27') => ({
  tenant: actions.session.user.tenant, userId: actions.session.user.id, revision, canViewCost, effectiveDate,
});
const cost = (value: number, canViewCost = true) => ({
  canViewCost, items: { product: { default_rate: 100, cost: value, cost_currency: 'USD' } },
});

beforeEach(() => {
  resetProductCatalogRatesCache();
  vi.resetAllMocks();
  MockChannel.instances = [];
  vi.stubGlobal('BroadcastChannel', MockChannel);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  actions.session = { user: { tenant: 'tenant-a', id: 'user-a' }, session_id: 'session-a' };
  actions.revision.mockImplementation(async () => rev('1'));
  actions.rates.mockResolvedValue({ product: 100 });
  actions.cost.mockResolvedValue(cost(40));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('product catalog invalidation', () => {
  it('deduplicates normalized batches and refreshes mounted and newly opened views across currencies', async () => {
    const first = renderHook(() => useProductCatalogRates('USD', ['product', 'product']));
    const second = renderHook(() => useProductCatalogRates('USD', [null, 'product']));
    const eur = renderHook(() => useProductCatalogRates('EUR', ['product']));
    await waitFor(() => expect(eur.result.current.rates.product?.cost).toBe(40));
    expect(actions.rates).toHaveBeenCalledTimes(2);
    expect(actions.cost).toHaveBeenCalledTimes(2);
    expect(first.result.current.rates.product?.currency_rate).toBe(100);
    expect(second.result.current.rates.product?.currency_rate).toBe(100);

    actions.rates.mockResolvedValue({ product: 200 });
    actions.cost.mockResolvedValue(cost(50));
    act(() => notifyCatalogRateChange('tenant-a', 'product'));
    expect(first.result.current.rates.product).toBeUndefined();
    expect(MockChannel.instances).toHaveLength(1);
    expect(MockChannel.instances[0].postMessage).toHaveBeenCalledWith({ tenant: 'tenant-a', serviceId: 'product' });
    await waitFor(() => expect(eur.result.current.rates.product?.cost).toBe(50));
    expect(actions.rates).toHaveBeenCalledTimes(4);

    const reopened = renderHook(() => useProductCatalogRates('USD', ['product']));
    expect(reopened.result.current.rates.product?.currency_rate).toBe(200);
    expect(actions.rates).toHaveBeenCalledTimes(4);
  });

  it('scopes incoming hints by tenant, never echoes them, and releases the final listener', async () => {
    const first = renderHook(() => useProductCatalogRates('USD', ['product']));
    const second = renderHook(() => useProductCatalogRates('EUR', ['product']));
    await waitFor(() => expect(second.result.current.rates.product?.currency_rate).toBe(100));
    const [channel] = MockChannel.instances;
    act(() => channel.onmessage?.({ data: { tenant: 'tenant-b' } }));
    expect(first.result.current.rates.product?.currency_rate).toBe(100);
    expect(second.result.current.rates.product?.currency_rate).toBe(100);
    expect(actions.rates).toHaveBeenCalledTimes(2);
    actions.rates.mockResolvedValue({ product: 220 });
    act(() => channel.onmessage?.({ data: { tenant: 'tenant-a' } }));
    await waitFor(() => expect(first.result.current.rates.product?.currency_rate).toBe(220));
    await waitFor(() => expect(second.result.current.rates.product?.currency_rate).toBe(220));
    expect(channel.postMessage).not.toHaveBeenCalled();
    first.unmount();
    expect(channel.close).not.toHaveBeenCalled();
    second.unmount();
    expect(channel.close).toHaveBeenCalledOnce();
  });

  it('reopens without stale prices or costs after a save with no subscribers', async () => {
    const first = renderHook(() => useProductCatalogRates('USD', ['product']));
    await waitFor(() => expect(first.result.current.rates.product?.cost).toBe(40));
    const staleStamp = first.result.current.pickerStamp;
    first.unmount();

    notifyCatalogRateChange('tenant-a', 'product');
    const openingRead = deferred<ReturnType<typeof rev>>();
    actions.revision.mockReturnValueOnce(openingRead.promise).mockResolvedValue(rev('2'));
    actions.rates.mockResolvedValue({ product: 200 });
    actions.cost.mockResolvedValue(cost(55));

    const reopened = renderHook(() => useProductCatalogRates('USD', ['product']));
    expect(reopened.result.current.rates.product).toBeUndefined();
    expect(reopened.result.current.canViewCost).toBe(false);
    act(() => reopened.result.current.prime('product', staleStamp, {
      currency_rate: 100,
    }));
    expect(reopened.result.current.rates.product).toBeUndefined();

    await act(async () => openingRead.resolve(rev('2')));
    expect(reopened.result.current.rates.product).toMatchObject({ currency_rate: 200, cost: 55 });
  });

  it('starts a fresh revision read on reopening while a pre-edit focus probe is pending', async () => {
    const first = renderHook(() => useProductCatalogRates('USD', ['product']));
    await waitFor(() => expect(first.result.current.rates.product?.cost).toBe(40));
    const oldFocusRead = deferred<ReturnType<typeof rev>>();
    actions.revision.mockClear().mockReturnValueOnce(oldFocusRead.promise);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(actions.revision).toHaveBeenCalledOnce();
    first.unmount();

    notifyCatalogRateChange('tenant-a', 'product');
    const openingRead = deferred<ReturnType<typeof rev>>();
    actions.revision.mockReturnValueOnce(openingRead.promise).mockResolvedValue(rev('2'));
    actions.rates.mockResolvedValue({ product: 200 });
    actions.cost.mockResolvedValue(cost(55));

    const reopened = renderHook(() => useProductCatalogRates('USD', ['product']));
    expect(reopened.result.current.rates.product).toBeUndefined();
    expect(actions.revision).toHaveBeenCalledTimes(2);

    await act(async () => openingRead.resolve(rev('2')));
    expect(reopened.result.current.rates.product).toMatchObject({ currency_rate: 200, cost: 55 });
    await act(async () => oldFocusRead.resolve(rev('1')));
    expect(reopened.result.current.rates.product).toMatchObject({ currency_rate: 200, cost: 55 });
    expect(actions.rates).toHaveBeenCalledTimes(2);
  });

  it.each(['browser hint', 'UTC rollover'])('ignores obsolete picker stamps and out-of-order promises after a %s', async (trigger) => {
    const old = deferred<{ product: number }>();
    const fresh = deferred<{ product: number }>();
    actions.rates.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const screen = renderHook(() => useProductCatalogRates('USD', ['product']));
    const stamp = screen.result.current.pickerStamp;
    await waitFor(() => expect(actions.rates).toHaveBeenCalledTimes(1));
    actions.cost.mockResolvedValue(cost(0, false));
    if (trigger === 'UTC rollover') {
      actions.revision.mockResolvedValue(rev('1', true, '2026-12-28'));
      await act(async () => window.dispatchEvent(new Event('focus')));
    } else {
      act(() => notifyCatalogRateChange('tenant-a', 'product'));
    }
    act(() => screen.result.current.prime('product', stamp, { currency_rate: 55 }));
    expect(screen.result.current.rates.product).toBeUndefined();
    await waitFor(() => expect(actions.rates).toHaveBeenCalledTimes(2));
    await act(async () => old.resolve({ product: 12 }));
    const other = renderHook(() => useProductCatalogRates('USD', ['product']));
    expect(actions.rates).toHaveBeenCalledTimes(2);
    await act(async () => fresh.resolve({ product: 200 }));
    expect(other.result.current.rates.product?.currency_rate).toBe(200);
    expect(screen.result.current.rates.product?.cost).toBeNull();
    expect(screen.result.current.canViewCost).toBe(false);
  });

  it('keeps refreshed prices and restricted cost visibility when older reads settle last', async () => {
    const oldPrice = deferred<{ product: number }>();
    const oldCost = deferred<ReturnType<typeof cost>>();
    actions.rates.mockReturnValueOnce(oldPrice.promise);
    actions.cost.mockReturnValueOnce(oldCost.promise);
    const screen = renderHook(() => useProductCatalogRates('USD', ['product']));
    await waitFor(() => expect(actions.cost).toHaveBeenCalledOnce());

    actions.revision.mockImplementation(async () => rev('2', false));
    actions.rates.mockResolvedValue({ product: 400 });
    actions.cost.mockResolvedValue(cost(0, false));
    act(() => notifyCatalogRateChange('tenant-a', 'product'));
    await waitFor(() => expect(screen.result.current.rates.product?.currency_rate).toBe(400));

    await act(async () => {
      oldPrice.resolve({ product: 99 });
      oldCost.resolve(cost(65));
    });
    expect(screen.result.current.rates.product).toMatchObject({ currency_rate: 400, cost: null, cost_currency: null });
    expect(screen.result.current.canViewCost).toBe(false);
  });

  it('clears unverified prices after a failed revision probe and recovers on the next focus', async () => {
    const screen = renderHook(() => useProductCatalogRates('USD', ['product']));
    await waitFor(() => expect(screen.result.current.rates.product?.currency_rate).toBe(100));
    actions.revision.mockClear().mockRejectedValue(new Error('revision unavailable'));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(screen.result.current.rates.product).toBeUndefined();
    expect(screen.result.current.canViewCost).toBe(false);
    expect(actions.revision).toHaveBeenCalledOnce();

    actions.revision.mockImplementation(async () => rev('2'));
    actions.rates.mockResolvedValue({ product: 330 });
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(screen.result.current.rates.product?.currency_rate).toBe(330);
  });

  it.each([rev('2'), rev('1', true, '2026-12-28')])(
    'rejects an inconsistent batch before retrying lookup failures on focus ($revision, $effectiveDate)',
    async (after) => {
      const old = deferred<{ product: number }>();
      actions.rates.mockReturnValueOnce(old.promise);
      const screen = renderHook(() => useProductCatalogRates('USD', ['product']));
      await waitFor(() => expect(actions.rates).toHaveBeenCalledTimes(1));
      actions.revision.mockResolvedValue(after);
      actions.rates.mockResolvedValueOnce({ actionError: 'temporarily unavailable' }).mockResolvedValue({ product: 300 });
      await act(async () => old.resolve({ product: 12 }));
      await waitFor(() => expect(actions.rates).toHaveBeenCalledTimes(2));
      expect(screen.result.current.rates.product).toBeUndefined();
      act(() => window.dispatchEvent(new Event('focus')));
      await waitFor(() => expect(screen.result.current.rates.product?.currency_rate).toBe(300));
      expect(actions.rates).toHaveBeenCalledTimes(3);
    },
  );

  it('never displays a previous session’s cost while denied lookups resolve', async () => {
    const screen = renderHook(() => useProductCatalogRates('USD', ['product']));
    await waitFor(() => expect(screen.result.current.rates.product?.cost).toBe(40));
    actions.session = { ...actions.session, session_id: 'renewed-session' };
    actions.revision.mockImplementation(async () => rev('1', false));
    actions.cost.mockResolvedValue({ permissionError: 'denied' });
    screen.rerender();
    expect(screen.result.current.rates.product).toBeUndefined();
    expect(screen.result.current.canViewCost).toBe(false);
    await waitFor(() => expect(screen.result.current.rates.product?.cost).toBeNull());
  });

  it('refreshes on the next scheduled check after a focus-triggered refresh', async () => {
    vi.useFakeTimers();
    const screen = renderHook(() => useProductCatalogRates('USD', ['product']));
    await act(async () => {});
    expect(screen.result.current.rates.product?.currency_rate).toBe(100);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    actions.revision.mockImplementation(async () => rev('2'));
    actions.rates.mockResolvedValue({ product: 200 });
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(screen.result.current.rates.product?.currency_rate).toBe(200);

    actions.revision.mockImplementation(async () => rev('3'));
    actions.rates.mockResolvedValue({ product: 300 });
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(screen.result.current.rates.product?.currency_rate).toBe(300);
  });

  it.each(['focus', 'visible probe'])('refreshes scheduled rates at UTC midnight via %s without a revision increment', async (trigger) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T23:59:10Z'));
    const serverDate = () => new Date().toISOString().slice(0, 10);
    actions.revision.mockImplementation(async () => rev('1', true, serverDate()));
    actions.rates.mockImplementation(async () => ({ product: serverDate() === '2026-12-27' ? 100 : 200 }));
    const first = renderHook(() => useProductCatalogRates('USD', ['product', 'product']));
    const second = renderHook(() => useProductCatalogRates('USD', [null, 'product']));
    const otherCurrency = renderHook(() => useProductCatalogRates('EUR', ['product']));
    await act(async () => {});
    expect(first.result.current.rates.product?.currency_rate).toBe(100);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(actions.rates).toHaveBeenCalledTimes(2);

    if (trigger === 'focus') {
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));
      await act(async () => window.dispatchEvent(new Event('focus')));
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    }
    for (const consumer of [first, second, otherCurrency]) {
      expect(consumer.result.current.rates.product?.currency_rate).toBe(200);
    }
    expect(actions.rates).toHaveBeenCalledTimes(4);
  });

  it('shares visible polling and recovers on visibility restoration without BroadcastChannel', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('BroadcastChannel', undefined);
    const first = renderHook(() => useProductCatalogRates('USD', ['product']));
    const other = renderHook(() => useProductCatalogRates('USD', ['product']));
    await act(async () => {});
    expect(first.result.current.rates.product?.currency_rate).toBe(100);
    actions.revision.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(actions.revision).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(actions.revision).toHaveBeenCalledOnce();
    expect(actions.rates).toHaveBeenCalledOnce();

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(actions.revision).toHaveBeenCalledOnce();

    actions.revision.mockImplementation(async () => rev('2'));
    actions.rates.mockResolvedValue({ product: 500 });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(other.result.current.rates.product?.currency_rate).toBe(500);
    expect(actions.rates).toHaveBeenCalledTimes(2);
    first.unmount();
    other.unmount();
    actions.revision.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(actions.revision).not.toHaveBeenCalled();
  });
});
