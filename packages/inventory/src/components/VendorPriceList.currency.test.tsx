/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IVendor } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  listVendorProducts: vi.fn(),
  upsertVendorProduct: vi.fn(),
  listInventoryProducts: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('../actions', () => ({
  listVendorProducts: (...args: unknown[]) => mocks.listVendorProducts(...args),
  upsertVendorProduct: (...args: unknown[]) => mocks.upsertVendorProduct(...args),
  listInventoryProducts: (...args: unknown[]) => mocks.listInventoryProducts(...args),
  deleteVendorProduct: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: (...args: unknown[]) => mocks.toastError(...args) },
}));

const stableT = (key: string, fallback?: string | Record<string, unknown>) =>
  typeof fallback === 'string' ? fallback : key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: stableT }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div role="dialog">{children}</div> : null),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) => (
    <select id={id} data-testid={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="" />
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: ({ id, value, onValueChange }: any) => (
    <select data-testid={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      {['', 'USD', 'EUR', 'GBP', 'JPY', 'CHF'].map((code) => <option key={code} value={code}>{code}</option>)}
    </select>
  ),
}));

import { VendorPriceList } from './VendorPriceList';

const vendor = { vendor_id: 'vendor-a', vendor_name: 'Vendor A' } as IVendor;
const otherVendor = { vendor_id: 'vendor-b', vendor_name: 'Vendor B' } as IVendor;
const offer = (service_id: string, cost_currency: string, unit_cost: number | null = 100) => ({
  service_id, cost_currency, unit_cost, service_name: `Offer ${service_id}`, sku: null,
  vendor_sku: null, lead_time_days: null, is_preferred: false, updated_at: '2026-01-01T00:00:00Z',
});

const currencyField = () => screen.getByTestId('vendor-offer-currency') as HTMLSelectElement;
const pickProduct = (id: string) => fireEvent.change(screen.getByTestId('vendor-offer-product'), { target: { value: id } });
const pickCurrency = (code: string) => fireEvent.change(currencyField(), { target: { value: code } });
const typeCost = (text: string) => fireEvent.change(document.getElementById('vendor-offer-cost')!, { target: { value: text } });
const save = () => fireEvent.click(document.getElementById('vendor-offer-save')!);
const productsLoaded = () => screen.findByRole('option', { name: 'new' });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listVendorProducts.mockResolvedValue([]);
  mocks.upsertVendorProduct.mockResolvedValue({});
  mocks.listInventoryProducts.mockResolvedValue(
    ['new', 'chf', 'eur-1', 'eur-2'].map((id) => ({ service_id: id, service_name: id, sku: null })),
  );
});
afterEach(cleanup);

function renderList(defaultCurrencyCode: string | null = 'GBP') {
  return render(<VendorPriceList vendor={vendor} onClose={() => {}} defaultCurrencyCode={defaultCurrencyCode} />);
}

const priced = [offer('chf', 'CHF'), offer('eur-1', 'EUR'), offer('eur-2', 'EUR')];

describe('VendorPriceList currency', () => {
  it('shows the selected entry currency, else the vendor currency', async () => {
    mocks.listVendorProducts.mockResolvedValue(priced);
    renderList();
    await productsLoaded();
    await waitFor(() => expect(currencyField().value).toBe('EUR'));
    pickProduct('chf');
    expect(currencyField().value).toBe('CHF');
    pickProduct('new');
    expect(currencyField().value).toBe('EUR');
  });

  it('falls back to the tenant currency when nothing is priced', async () => {
    mocks.listVendorProducts.mockResolvedValue([offer('chf', 'CHF', null)]);
    renderList('GBP');
    await waitFor(() => expect(currencyField().value).toBe('GBP'));
  });

  it('is blank with no source, and blocks the save', async () => {
    renderList(null);
    await productsLoaded();
    pickProduct('new');
    typeCost('12');
    expect(currencyField().value).toBe('');
    const costSign = document.getElementById('vendor-offer-cost')!.parentElement!;
    expect(costSign.textContent).toBe('¤');
    save();
    expect(mocks.toastError).toHaveBeenCalledWith('Choose a currency for this price list entry.');
    expect(mocks.upsertVendorProduct).not.toHaveBeenCalled();
  });

  it('scales the cost by the shown zero-decimal currency', async () => {
    mocks.listVendorProducts.mockResolvedValue([offer('eur-1', 'JPY')]);
    renderList();
    await waitFor(() => expect(currencyField().value).toBe('JPY'));
    await productsLoaded();
    pickProduct('new');
    typeCost('500');
    save();
    await waitFor(() => expect(mocks.upsertVendorProduct).toHaveBeenCalledWith(
      expect.objectContaining({ unit_cost: 500, cost_currency: 'JPY' }),
    ));
  });

  it('does not guess while the price list is loading, and keeps a picked currency when it arrives', async () => {
    const pending = deferred<unknown[]>();
    mocks.listVendorProducts.mockReturnValue(pending.promise);
    renderList('GBP');
    await productsLoaded();
    pickProduct('new');
    expect(currencyField().value).toBe('');
    save();
    expect(mocks.upsertVendorProduct).not.toHaveBeenCalled();

    pickCurrency('USD');
    pending.resolve(priced);
    await screen.findByText('Offer chf');
    expect(currencyField().value).toBe('USD');
    pickProduct('chf');
    expect(currencyField().value).toBe('USD');
  });

  it('requires a pick when the price list fails to load', async () => {
    mocks.listVendorProducts.mockRejectedValue(new Error('offline'));
    renderList('GBP');
    await productsLoaded();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('offline'));
    pickProduct('new');
    save();
    expect(mocks.upsertVendorProduct).not.toHaveBeenCalled();
    pickCurrency('USD');
    save();
    await waitFor(() => expect(mocks.upsertVendorProduct).toHaveBeenCalledWith(expect.objectContaining({ cost_currency: 'USD' })));
  });

  it('forgets the pick after a save', async () => {
    mocks.listVendorProducts.mockResolvedValue(priced);
    renderList();
    await productsLoaded();
    pickProduct('new');
    pickCurrency('USD');
    save();
    await waitFor(() => expect(currencyField().value).toBe('EUR'));
    expect(mocks.upsertVendorProduct).toHaveBeenCalledWith(expect.objectContaining({ cost_currency: 'USD' }));
  });

  it('forgets the pick when the vendor changes', async () => {
    mocks.listVendorProducts.mockImplementation(async ({ vendor_id }: { vendor_id: string }) =>
      vendor_id === 'vendor-a' ? priced : [offer('chf', 'CHF')]);
    const view = renderList();
    await productsLoaded();
    pickCurrency('USD');
    view.rerender(<VendorPriceList vendor={otherVendor} onClose={() => {}} defaultCurrencyCode="GBP" />);
    await waitFor(() => expect(currencyField().value).toBe('CHF'));
  });

  it('editing an entry shows that entry currency, scaled by it', async () => {
    mocks.listVendorProducts.mockResolvedValue([...priced, offer('new', 'JPY', 700)]);
    renderList();
    await screen.findByText('Offer new');
    await productsLoaded();
    pickCurrency('USD');
    fireEvent.click(document.getElementById('vendor-offer-edit-new')!);
    expect(currencyField().value).toBe('JPY');
    save();
    await waitFor(() => expect(mocks.upsertVendorProduct).toHaveBeenCalledWith(
      expect.objectContaining({ unit_cost: 700, cost_currency: 'JPY' }),
    ));
  });
});
