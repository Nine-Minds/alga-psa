// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** QuickAddProduct default asset ownership (S7 / F014, T007). */

const mocks = vi.hoisted(() => ({
  updateService: vi.fn(),
  createService: vi.fn(),
  getServiceTypesForSelection: vi.fn(),
  setServicePrices: vi.fn(),
  createServiceTypeInline: vi.fn(),
  updateServiceTypeInline: vi.fn(),
  deleteServiceTypeInline: vi.fn(),
  getDefaultBillingSettings: vi.fn(),
  getTaxRates: vi.fn(),
  getTenantTaxSettings: vi.fn(),
  getProductInventorySettings: vi.fn(),
  enableInventory: vi.fn(),
  updateInventorySettings: vi.fn(),
  setProductSerialized: vi.fn(),
  setProductKit: vi.fn(),
  listVendorProducts: vi.fn(),
  getServiceCategories: vi.fn(),
}));

vi.mock('./ProductDocumentsSection', () => ({ ProductDocumentsSection: () => null }));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  updateService: (...args: unknown[]) => mocks.updateService(...args),
  createServiceWithPricing: (...args: unknown[]) => mocks.createService(...args),
  getServiceTypesForSelection: (...args: unknown[]) => mocks.getServiceTypesForSelection(...args),
  setServicePrices: (...args: unknown[]) => mocks.setServicePrices(...args),
  createServiceTypeInline: (...args: unknown[]) => mocks.createServiceTypeInline(...args),
  updateServiceTypeInline: (...args: unknown[]) => mocks.updateServiceTypeInline(...args),
  deleteServiceTypeInline: (...args: unknown[]) => mocks.deleteServiceTypeInline(...args),
}));
vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: (...args: unknown[]) => mocks.getDefaultBillingSettings(...args),
}));
vi.mock('@alga-psa/billing/actions/taxRateActions', () => ({
  getTaxRates: (...args: unknown[]) => mocks.getTaxRates(...args),
}));
vi.mock('@alga-psa/billing/actions/taxSettingsActions', () => ({
  getTenantTaxSettings: (...args: unknown[]) => mocks.getTenantTaxSettings(...args),
}));
vi.mock('@alga-psa/billing/actions/categoryActions', () => ({
  getServiceCategories: (...args: unknown[]) => mocks.getServiceCategories(...args),
}));
vi.mock('@alga-psa/inventory/actions/productInventorySettingsActions', () => ({
  getProductInventorySettings: (...args: unknown[]) => mocks.getProductInventorySettings(...args),
  enableInventory: (...args: unknown[]) => mocks.enableInventory(...args),
  updateInventorySettings: (...args: unknown[]) => mocks.updateInventorySettings(...args),
  setProductSerialized: (...args: unknown[]) => mocks.setProductSerialized(...args),
  setProductKit: (...args: unknown[]) => mocks.setProductKit(...args),
}));
vi.mock('@alga-psa/inventory/actions/vendorProductActions', () => ({
  listVendorProducts: (...args: unknown[]) => mocks.listVendorProducts(...args),
}));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (cents: number) => `$${(cents / 100).toFixed(2)}` }),
}));
// Partial: the price/cost editors read and write minor units through
// lib/currency/rateInput, which needs core's real currency-exponent helpers.
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  CURRENCY_OPTIONS: [{ value: 'USD', label: 'USD' }],
  getCurrencySymbol: () => '$',
}));
// S41: QuickAddProduct reads the `asset-checkout` flag (Requestable toggle). Off unless a test turns it on.
const flagState = vi.hoisted(() => ({ assetCheckout: false }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (flag: string) => ({
    enabled: flag === 'asset-checkout' ? flagState.assetCheckout : false,
    loading: false,
    error: null,
  }),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  isActionMessageError: (value: any) => Boolean(value && 'actionError' in value),
  isActionPermissionError: (value: any) => Boolean(value && 'permissionError' in value),
  getErrorMessage: (value: any) => value?.actionError ?? value?.permissionError ?? 'error',
  handleError: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (_key: string, values: any = {}) =>
      String(values.defaultValue ?? '').replace(/{{(\w+)}}/g, (_m: string, key: string) => values[key]),
  }),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/EditableServiceTypeSelect', () => ({
  EditableServiceTypeSelect: ({ value, onChange, serviceTypes }: any) => (
    <select id="product-service-type" value={value} onChange={(e) => onChange(e.target.value)}>
      {(serviceTypes ?? []).map((type: { id: string; name: string }) => (
        <option key={type.id} value={type.id}>
          {type.name}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select</option>
      {options.map((option: { value: string; label: string }) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

import { QuickAddProduct } from './QuickAddProduct';


const OWNERSHIP_ID = 'quick-add-product-default-asset-ownership';
const ownershipSelect = () => document.getElementById(OWNERSHIP_ID) as HTMLSelectElement | null;

function productFixture() {
  return {
    service_id: 'prod-1', service_name: 'Existing Product', custom_service_type_id: 'st1',
    unit_of_measure: 'each', billing_method: 'usage', item_kind: 'product', is_active: true,
    is_license: false, tax_rate_id: null, default_rate: 10000,
    prices: [{ currency_code: 'USD', rate: 10000 }], cost: null, cost_currency: 'USD',
  } as any;
}

async function renderEdit(settings: any) {
  mocks.getProductInventorySettings.mockResolvedValue(settings);
  render(<QuickAddProduct isOpen onClose={vi.fn()} onProductAdded={vi.fn()} product={productFixture()} />);
  await waitFor(() => expect(document.getElementById('quick-add-product-inventory-toggle-section')).toBeTruthy());
  fireEvent.click(document.getElementById('quick-add-product-inventory-toggle-section')!);
}

describe('QuickAddProduct default asset ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDefaultBillingSettings.mockReturnValue(new Promise(() => undefined));
    mocks.getTaxRates.mockResolvedValue([]);
    mocks.getTenantTaxSettings.mockResolvedValue({ default_tax_rate_id: null, default_tax_rate: null });
    mocks.getServiceTypesForSelection.mockResolvedValue([{ id: 'st1', name: 'Standard', is_standard: false }]);
    mocks.getServiceCategories.mockResolvedValue([]);
    mocks.listVendorProducts.mockResolvedValue([]);
    mocks.updateService.mockResolvedValue({ service_id: 'prod-1' });
    mocks.setServicePrices.mockResolvedValue(undefined);
    mocks.updateInventorySettings.mockResolvedValue({});
  });
  afterEach(cleanup);

  it('shows the select only when Creates asset on delivery is on', async () => {
    await renderEdit({ track_stock: true, is_serialized: true, creates_asset_on_delivery: false });
    await waitFor(() => expect(document.getElementById('quick-add-product-inventory-toggle-section')).toBeTruthy());
    expect(ownershipSelect()).toBeNull();
    cleanup();
    await renderEdit({ track_stock: true, is_serialized: true, creates_asset_on_delivery: true });
    await waitFor(() => expect(ownershipSelect()).not.toBeNull());
    expect(Array.from(ownershipSelect()!.options).map((o) => o.value)).toEqual(['', 'client', 'msp']);
  });

  it('hydrates from saved settings and falls back to client', async () => {
    await renderEdit({ track_stock: true, creates_asset_on_delivery: true, default_asset_ownership: 'msp' });
    await waitFor(() => expect(ownershipSelect()?.value).toBe('msp'));
    cleanup();
    await renderEdit({ track_stock: true, creates_asset_on_delivery: true, default_asset_ownership: null });
    await waitFor(() => expect(ownershipSelect()?.value).toBe('client'));
  });

  it('edit mode: changing it persists default_asset_ownership', async () => {
    await renderEdit({ track_stock: true, creates_asset_on_delivery: true, default_asset_ownership: 'client' });
    await waitFor(() => expect(ownershipSelect()).not.toBeNull());
    fireEvent.change(ownershipSelect()!, { target: { value: 'msp' } });
    await waitFor(() =>
      expect(mocks.updateInventorySettings).toHaveBeenCalledWith('prod-1', { default_asset_ownership: 'msp' }),
    );
  });

  it('create mode: the chosen ownership is saved with the new product', async () => {
    mocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    mocks.createService.mockResolvedValue({ service_id: 'new-1' });
    mocks.enableInventory.mockResolvedValue({});
    render(<QuickAddProduct isOpen onClose={vi.fn()} onProductAdded={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('quick-add-product-inventory-toggle-section')).toBeTruthy());
    fireEvent.click(document.getElementById('quick-add-product-inventory-toggle-section')!);
    fireEvent.click(document.getElementById('quick-add-product-track-inventory')!);
    fireEvent.click(document.getElementById('quick-add-product-creates-asset')!);
    await waitFor(() => expect(ownershipSelect()).not.toBeNull());
    fireEvent.change(ownershipSelect()!, { target: { value: 'msp' } });
    expect(mocks.updateInventorySettings).not.toHaveBeenCalled();
    fireEvent.change(document.getElementById('quick-add-product-name')!, { target: { value: 'New Product' } });
    await waitFor(() => expect(document.getElementById('product-service-type')).toBeTruthy());
    fireEvent.change(document.getElementById('product-service-type')!, { target: { value: 'st1' } });
    await waitFor(() => expect(document.getElementById('quick-add-product-price-rate-0')).toBeTruthy());
    fireEvent.change(document.getElementById('quick-add-product-price-rate-0')!, { target: { value: '10.00' } });
    fireEvent.blur(document.getElementById('quick-add-product-price-rate-0')!);
    fireEvent.click(document.getElementById('quick-add-product-submit-button')!);
    await waitFor(() =>
      expect(mocks.updateInventorySettings).toHaveBeenCalledWith('new-1', expect.objectContaining({ default_asset_ownership: 'msp' })),
    );
  });
});
