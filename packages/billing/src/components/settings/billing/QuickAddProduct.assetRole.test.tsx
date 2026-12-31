// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

/** QuickAddProduct asset_role persistence and serialized hint (S20 / F054). */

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
      {options.map((option: { value: string; label: string }) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

import { QuickAddProduct } from './QuickAddProduct';

const ROLE_SELECT_ID = 'quick-add-product-asset-role';
const roleSelect = () => document.getElementById(ROLE_SELECT_ID) as HTMLSelectElement | null;

function productFixture() {
  return {
    service_id: 'prod-role-1',
    service_name: 'USB-C Dock',
    custom_service_type_id: 'st1',
    unit_of_measure: 'each',
    billing_method: 'usage',
    item_kind: 'product',
    is_active: true,
    is_license: false,
    tax_rate_id: null,
    default_rate: 5000,
    prices: [{ currency_code: 'USD', rate: 5000 }],
    cost: null,
    cost_currency: 'USD',
  } as any;
}

async function renderEdit(settings: any) {
  mocks.getProductInventorySettings.mockResolvedValue(settings);
  render(<QuickAddProduct isOpen onClose={vi.fn()} onProductAdded={vi.fn()} product={productFixture()} />);
  await waitFor(() => expect(document.getElementById('quick-add-product-inventory-toggle-section')).toBeTruthy());
  fireEvent.click(document.getElementById('quick-add-product-inventory-toggle-section')!);
}

describe('QuickAddProduct asset role (F054)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDefaultBillingSettings.mockReturnValue(new Promise(() => undefined));
    mocks.getTaxRates.mockResolvedValue([]);
    mocks.getTenantTaxSettings.mockResolvedValue({ default_tax_rate_id: null, default_tax_rate: null });
    mocks.getServiceTypesForSelection.mockResolvedValue([{ id: 'st1', name: 'Hardware', is_standard: false }]);
    mocks.getServiceCategories.mockResolvedValue([]);
    mocks.listVendorProducts.mockResolvedValue([]);
    mocks.updateService.mockResolvedValue({ service_id: 'prod-role-1' });
    mocks.setServicePrices.mockResolvedValue(undefined);
    mocks.updateInventorySettings.mockResolvedValue({});
    flagState.assetCheckout = false;
  });
  afterEach(cleanup);

  it('hydrates asset_role in edit mode and persists changes immediately', async () => {
    await renderEdit({ track_stock: true, is_serialized: false, asset_role: 'accessory' });
    await waitFor(() => expect(roleSelect()?.value).toBe('accessory'));
    expect(Array.from(roleSelect()!.options).map((o) => o.value)).toEqual([
      'none',
      'accessory',
      'consumable',
      'component',
    ]);
    expect(roleSelect()?.closest('[data-form-field]')?.querySelector('[data-field-help]')).toBeNull();

    fireEvent.change(roleSelect()!, { target: { value: 'component' } });
    await waitFor(() =>
      expect(mocks.updateInventorySettings).toHaveBeenCalledWith('prod-role-1', { asset_role: 'component' }),
    );
  });

  it('shows a helper note when is_serialized is enabled alongside a non-none asset_role', async () => {
    await renderEdit({ track_stock: true, is_serialized: true, asset_role: 'accessory' });
    await waitFor(() => expect(roleSelect()?.value).toBe('accessory'));
    const field = roleSelect()!.closest('[data-form-field]')!;
    expect(field.querySelector('[data-field-help]')).toBeTruthy();
    expect(field.textContent).toContain('only supported for non-serialized products');
  });

  it('passes chosen asset_role to enableInventory in create mode', async () => {
    mocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    mocks.createService.mockResolvedValue({ service_id: 'new-acc-1' });
    mocks.enableInventory.mockResolvedValue({});

    render(<QuickAddProduct isOpen onClose={vi.fn()} onProductAdded={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('quick-add-product-inventory-toggle-section')).toBeTruthy());
    fireEvent.click(document.getElementById('quick-add-product-inventory-toggle-section')!);
    fireEvent.click(document.getElementById('quick-add-product-track-inventory')!);
    await waitFor(() => expect(roleSelect()).not.toBeNull());
    fireEvent.change(roleSelect()!, { target: { value: 'consumable' } });
    expect(mocks.updateInventorySettings).not.toHaveBeenCalled();

    fireEvent.change(document.getElementById('quick-add-product-name')!, { target: { value: 'Toner Cartridge' } });
    await waitFor(() => expect(document.getElementById('product-service-type')).toBeTruthy());
    fireEvent.change(document.getElementById('product-service-type')!, { target: { value: 'st1' } });
    await waitFor(() => expect(document.getElementById('quick-add-product-price-rate-0')).toBeTruthy());
    fireEvent.change(document.getElementById('quick-add-product-price-rate-0')!, { target: { value: '25.00' } });
    fireEvent.blur(document.getElementById('quick-add-product-price-rate-0')!);
    fireEvent.click(document.getElementById('quick-add-product-submit-button')!);
    fireEvent.submit(document.getElementById('quick-add-product-form')!);
    expect(mocks.createService).toHaveBeenCalledTimes(1);

    await waitFor(() =>
      expect(mocks.enableInventory).toHaveBeenCalledWith(
        'new-acc-1',
        expect.objectContaining({ asset_role: 'consumable' }),
      ),
    );
  });

  it('S41: with asset-checkout off the Requestable toggle is not offered', async () => {
    await renderEdit({ track_stock: true, is_serialized: false, asset_role: 'accessory', requestable: false });
    await waitFor(() => expect(roleSelect()?.value).toBe('accessory'));
    expect(document.getElementById('quick-add-product-requestable')).toBeNull();
  });

  it('S41: with asset-checkout on the Requestable toggle hydrates and persists', async () => {
    flagState.assetCheckout = true;
    await renderEdit({ track_stock: true, is_serialized: false, asset_role: 'accessory', requestable: false });
    await waitFor(() => expect(document.getElementById('quick-add-product-requestable')).not.toBeNull());
    const toggle = document.getElementById('quick-add-product-requestable') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(mocks.updateInventorySettings).toHaveBeenCalledWith('prod-role-1', { requestable: true }),
    );
  });
});
