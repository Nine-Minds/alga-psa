// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * QuickAddProduct edit-mode coverage for the tenant default tax rate
 * (card alga-2026-0002527): a saved NULL or UUID is retained on update and the
 * inherit option is not offered while editing (edit must never silently
 * inherit).
 */

const mocks = vi.hoisted(() => ({
  updateServicePricing: vi.fn(),
  notifyRates: vi.fn(),
  createService: vi.fn(),
  getServiceTypesForSelection: vi.fn(),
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

vi.mock('@alga-psa/ui/lib/catalogRateNotifications', () => ({ useCatalogRateNotifier: () => mocks.notifyRates }));
vi.mock('./ProductDocumentsSection', () => ({ ProductDocumentsSection: () => null }));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  updateServicePricing: (...args: unknown[]) => mocks.updateServicePricing(...args),
  createServiceWithPricing: (...args: unknown[]) => mocks.createService(...args),
  getServiceTypesForSelection: (...args: unknown[]) => mocks.getServiceTypesForSelection(...args),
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
import { INHERIT_TAX_RATE_VALUE, NON_TAXABLE_VALUE } from './catalogTaxSelection';

function productFixture(taxRateId: string | null) {
  return {
    service_id: 'prod-1',
    service_name: 'Existing Product',
    custom_service_type_id: 'st1',
    unit_of_measure: 'each',
    billing_method: 'usage',
    item_kind: 'product',
    is_active: true,
    is_license: false,
    tax_rate_id: taxRateId,
    default_rate: 10000,
    prices: [{ currency_code: 'USD', rate: 10000 }],
    cost: null,
    cost_currency: 'USD',
  } as any;
}

function taxSelect(): HTMLSelectElement {
  return Array.from(document.querySelectorAll('select')).find((select) =>
    Array.from(select.options).some((option) => option.value === NON_TAXABLE_VALUE),
  ) as HTMLSelectElement;
}

async function renderEdit(product: any) {
  render(
    <QuickAddProduct isOpen onClose={vi.fn()} onProductAdded={vi.fn()} product={product} />,
  );
  await waitFor(() => expect(taxSelect()).toBeTruthy());
}

async function submitAndGetUpdatePayload(product: any) {
  await renderEdit(product);
  fireEvent.click(document.getElementById('quick-add-product-submit-button')!);
  await waitFor(() => expect(mocks.updateServicePricing).toHaveBeenCalledTimes(1));
  return mocks.updateServicePricing.mock.calls[0][1] as Record<string, unknown>;
}

describe('QuickAddProduct edit-mode tax selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Keep the default-currency fetch pending: its resolution rewrites
    // formPrices to rate 0, which would clobber the edit fixture. The edit path
    // under test does not depend on it.
    mocks.getDefaultBillingSettings.mockReturnValue(new Promise(() => undefined));
    mocks.getTaxRates.mockResolvedValue([
      { tax_rate_id: 'rate-1', region_code: 'AU-GST', description: 'GST', tax_percentage: 10, is_active: true },
    ]);
    mocks.getTenantTaxSettings.mockResolvedValue({
      default_tax_rate_id: 'rate-1',
      default_tax_rate: { region_code: 'AU-GST', description: 'GST', tax_percentage: 10 },
    });
    mocks.getServiceTypesForSelection.mockResolvedValue([{ id: 'st1', name: 'Standard', is_standard: false }]);
    mocks.getServiceCategories.mockResolvedValue([]);
    mocks.getProductInventorySettings.mockResolvedValue(null);
    mocks.listVendorProducts.mockResolvedValue([]);
    mocks.updateServicePricing.mockResolvedValue({ service_id: 'prod-1' });
  });
  afterEach(cleanup);

  it('retains a saved NULL tax rate on update and never offers inherit in edit mode', async () => {
    const payload = await submitAndGetUpdatePayload(productFixture(null));
    expect(payload.tax_rate_id).toBeNull();
    expect(
      Array.from(taxSelect().options).some((option) => option.value === INHERIT_TAX_RATE_VALUE),
    ).toBe(false);
  });

  it('opens an unpriced product with an empty price and refuses to save it at 0', async () => {
    await renderEdit({ ...productFixture(null), default_rate: null, prices: [] });
    const priceInput = document.getElementById('quick-add-product-price-rate-0') as HTMLInputElement;
    expect(priceInput.value).toBe('');

    fireEvent.click(document.getElementById('quick-add-product-submit-button')!);
    await waitFor(() => expect(screen.getByText('At least one non-zero price is required')).toBeTruthy());
    expect(mocks.updateServicePricing).not.toHaveBeenCalled();

    fireEvent.change(priceInput, { target: { value: '25' } });
    fireEvent.blur(priceInput);
    fireEvent.click(document.getElementById('quick-add-product-submit-button')!);
    await waitFor(() => expect(mocks.notifyRates).toHaveBeenCalledWith('prod-1'));
    expect(mocks.updateServicePricing).toHaveBeenCalledWith('prod-1', expect.any(Object), [{ currency_code: 'USD', rate: 2500 }]);
  });

  it('keeps the form open and sends no invalidation when the atomic save fails', async () => {
    mocks.updateServicePricing.mockResolvedValueOnce({ actionError: 'Pricing changed. Retry your edit.' });
    await renderEdit(productFixture(null));
    fireEvent.click(document.getElementById('quick-add-product-submit-button')!);
    expect(await screen.findByText('Pricing changed. Retry your edit.')).toBeTruthy();
    expect(mocks.notifyRates).not.toHaveBeenCalled();
    expect(taxSelect()).toBeTruthy();
  });

  it('retains a saved tax rate UUID on update', async () => {
    const payload = await submitAndGetUpdatePayload(productFixture('22222222-2222-4222-8222-222222222222'));
    expect(payload.tax_rate_id).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('loads legacy defaults into shared dropdowns and persists numeric asset specs without stringifying them', async () => {
    mocks.getProductInventorySettings.mockResolvedValue({
      track_stock: true, is_serialized: true, creates_asset_on_delivery: true,
      default_asset_type: 'workstation',
      default_asset_metadata: { os_type: 'Windows', storage_type: 'SSD', cpu_cores: 8, ram_gb: 32 },
    });
    mocks.updateInventorySettings.mockResolvedValue({});
    await renderEdit(productFixture(null));
    fireEvent.click(document.getElementById('quick-add-product-inventory-toggle-section')!);
    await waitFor(() => expect(screen.getByLabelText('OS type')).toHaveValue('windows'));
    expect(screen.getByLabelText('Storage type')).toHaveValue('ssd');
    expect(screen.getByLabelText('CPU cores')).toHaveValue('8');
    fireEvent.change(screen.getByLabelText('RAM (GB)'), { target: { value: '64' } });
    fireEvent.blur(screen.getByLabelText('RAM (GB)'));
    await waitFor(() => expect(mocks.updateInventorySettings).toHaveBeenCalledWith('prod-1', {
      default_asset_metadata: { os_type: 'windows', storage_type: 'ssd', cpu_cores: 8, ram_gb: 64 },
    }));
    fireEvent.change(document.getElementById('quick-add-product-default-asset-type')!, { target: { value: 'server' } });
    await waitFor(() => expect(mocks.updateInventorySettings).toHaveBeenCalledWith('prod-1', {
      default_asset_type: 'server', default_asset_metadata: null,
    }));
    expect(screen.getByLabelText('RAM (GB)')).toHaveValue('');
  });
});
