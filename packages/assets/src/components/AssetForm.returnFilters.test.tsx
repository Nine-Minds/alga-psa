/* @vitest-environment jsdom */

/**
 * `returnFilters` is the list query encoded once (what the page's search params give), and goes on
 * encoded once more. Edit save and Cancel return to the asset detail page with the Assets list's
 * `returnFilters` intact, and Back returns straight to the filtered list; create mode and the drawer callbacks are unchanged.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import AssetForm from './AssetForm';
import { assetListHref } from '../lib/returnFilters';
import { UnsavedChangesContext } from '@alga-psa/ui/context/UnsavedChangesContext';

const mockGetAsset = vi.fn();
const mockUpdateAsset = vi.fn();
const mockGetAssetTypes = vi.fn();
const mockGetVendors = vi.fn();
const mockRouterBack = vi.fn();
const mockRouterPush = vi.fn();

const mockUseFeatureFlag = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true })));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('./custody/custodyClient', () => ({ useCustodyUsers: () => [] }));
vi.mock('../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: vi.fn(async () => ({ open_checkout: null, checkouts: [] })),
  checkOutAsset: vi.fn(),
  checkInAsset: vi.fn(),
}));

vi.mock('../actions/assetActions', () => ({
  getAsset: (...args: unknown[]) => mockGetAsset(...args),
  updateAsset: (...args: unknown[]) => mockUpdateAsset(...args),
}));

vi.mock('../actions/assetNumberingActions', () => ({
  previewAssetNumber: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => <div data-testid="client-picker" />,
}));

vi.mock('../actions/clientLookupActions', () => ({
  getClientLocationsForAssets: vi.fn(async () => []),
  getClientContactsForAssets: vi.fn(async () => []),
  getVendorOptionsForAssets: (...args: unknown[]) => mockGetVendors(...args),
}));

vi.mock('../actions/assetTypeRegistryActions', () => ({
  getAssetTypes: (...args: unknown[]) => mockGetAssetTypes(...args),
}));

vi.mock('../actions/assetStatusActions', () => ({
  listAssetStatuses: vi.fn(async () => [
    { tenant: 't', status_id: 'st-active', slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0, created_at: '', updated_at: '' },
  ]),
}));

let mockSearch = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, refresh: vi.fn(), back: mockRouterBack }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, id }: any) => <a id={id} href={href}>{children}</a>,
}));

vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@radix-ui/themes', () => ({
  Text: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui', () => ({
  useClientDrawer: () => ({ openClientDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => ({}),
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let result = String(options?.defaultValue ?? key);
    for (const [k, v] of Object.entries(options ?? {})) {
      if (k !== 'defaultValue') result = result.replace(`{{${k}}}`, String(v));
    }
    return result;
  };
  return { useOptionalI18n: () => undefined, useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, id }: any) => <div id={id}>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Spinner', () => ({
  __esModule: true,
  default: () => <div data-testid="spinner" />,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div role="alert">{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, name, value, onChange, placeholder }: any) => (
    <input
      id={id}
      name={name}
      aria-label={id ?? name ?? placeholder}
      value={value ?? ''}
      onChange={onChange}
      placeholder={placeholder}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options = [], value, onValueChange, placeholder }: any) => (
    <select aria-label={id ?? placeholder} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      <option value="">{placeholder ?? 'Select option'}</option>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id }: any) => <select aria-label={id ?? 'contact-picker'} />,
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id }: any) => <input type="checkbox" id={id} aria-label={id} />,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id }: any) => <input id={id} aria-label={id} />,
}));

const TENANT = 'a0000000-0000-4000-8000-00000000000a';
const CLIENT_ID = 'b0000000-0000-4000-8000-00000000000b';
const ASSET_ID = 'f0000000-0000-4000-8000-00000000000f';
const NOW_ISO = '2026-10-09T00:00:00.000Z';

const REGISTRY = [{
  tenant: TENANT,
  type_id: 'type-unknown',
  slug: 'unknown',
  name: 'Unknown',
  icon: null,
  fields_schema: [],
  is_builtin: true,
  display_order: 0,
  created_at: NOW_ISO,
  updated_at: NOW_ISO,
}];

const asset = {
  asset_id: ASSET_ID,
  client_id: CLIENT_ID,
  asset_type: 'unknown',
  asset_tag: 'CA-001',
  name: 'Reception PC',
  status: 'active',
  location_id: null,
  location: '',
  attributes: null,
  created_at: NOW_ISO,
  updated_at: NOW_ISO,
  tenant: TENANT,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSearch = '';
  mockGetAssetTypes.mockResolvedValue(REGISTRY);
  mockGetAsset.mockResolvedValue(asset);
  mockGetVendors.mockResolvedValue([]);
  mockUpdateAsset.mockResolvedValue({ asset_id: ASSET_ID });
});

afterEach(() => {
  cleanup();
});

// A search with '%' and '&' in it must survive unchanged.
const QUERY = 'search=50%25%20%26%20a&status=active&page=3';
const FILTERS = encodeURIComponent(QUERY);
const FILTERED_DETAIL = `/msp/assets/${ASSET_ID}?returnFilters=${encodeURIComponent(FILTERS)}`;

/** The way the asset page and BackNav read the link back: Next decodes once, BackNav once more. */
const listQueryFrom = (href: string) => decodeURIComponent(new URL(href, 'http://x').searchParams.get('returnFilters')!);

describe('AssetForm returnFilters', () => {
  it('saves an edit to the detail page with returnFilters intact', async () => {
    render(<AssetForm assetId={ASSET_ID} returnFilters={FILTERS} />);
    await screen.findByLabelText('name');
    fireEvent.submit(document.getElementById('asset-edit-form')!);
    await waitFor(() => expect(mockRouterPush).toHaveBeenCalledWith(FILTERED_DETAIL));
    expect(listQueryFrom(FILTERED_DETAIL)).toBe(QUERY);
  });

  it('saves to the plain detail page when there are no returnFilters', async () => {
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    fireEvent.submit(document.getElementById('asset-edit-form')!);
    await waitFor(() => expect(mockRouterPush).toHaveBeenCalledWith(`/msp/assets/${ASSET_ID}`));
  });

  it('cancels to the detail page with returnFilters instead of router.back()', async () => {
    render(<AssetForm assetId={ASSET_ID} returnFilters={FILTERS} />);
    await screen.findByLabelText('name');
    fireEvent.click(document.getElementById('cancel-button')!);
    expect(mockRouterPush).toHaveBeenCalledWith(FILTERED_DETAIL);
    expect(mockRouterBack).not.toHaveBeenCalled();
  });

  it('still uses router.back() on cancel without returnFilters', async () => {
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    fireEvent.click(document.getElementById('cancel-button')!);
    expect(mockRouterBack).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it('drawer onCancel and onSaved win over returnFilters navigation', async () => {
    const onCancel = vi.fn();
    const onSaved = vi.fn();
    render(<AssetForm assetId={ASSET_ID} returnFilters={FILTERS} onCancel={onCancel} onSaved={onSaved} />);
    await screen.findByLabelText('name');
    fireEvent.click(document.getElementById('cancel-button')!);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();

    fireEvent.submit(document.getElementById('asset-edit-form')!);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  describe('Back control', () => {
    it('goes to the filtered Assets list in one click', async () => {
      render(<AssetForm assetId={ASSET_ID} returnFilters={FILTERS} />);
      await screen.findByLabelText('name');
      const back = document.getElementById('asset-form-back')!;
      expect(back.getAttribute('aria-label') ?? back.textContent).toMatch(/assets/i);
      fireEvent.click(back);
      expect(mockRouterPush).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).toHaveBeenCalledWith(assetListHref(FILTERS));
      expect(mockRouterPush).toHaveBeenCalledWith('/msp/assets?search=50%25%20%26%20a&status=active&page=3');
    });

    it('goes to the plain Assets list without returnFilters', async () => {
      render(<AssetForm assetId={ASSET_ID} />);
      await screen.findByLabelText('name');
      fireEvent.click(document.getElementById('asset-form-back')!);
      expect(mockRouterPush).toHaveBeenCalledWith('/msp/assets');
    });

    it('still asks the unsaved-changes guard before leaving', async () => {
      const confirmNavigation = vi.fn(() => false);
      const guard = { setHasUnsavedChanges: vi.fn(), hasAnyUnsavedChanges: () => true, confirmNavigation, unregister: vi.fn() };
      render(
        <UnsavedChangesContext.Provider value={guard}>
          <AssetForm assetId={ASSET_ID} returnFilters={FILTERS} />
        </UnsavedChangesContext.Provider>,
      );
      await screen.findByLabelText('name');
      fireEvent.click(document.getElementById('asset-form-back')!);
      expect(confirmNavigation).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).not.toHaveBeenCalled();
      (confirmNavigation.mock.calls[0] as unknown as [() => void])[0]();
      expect(mockRouterPush).toHaveBeenCalledWith('/msp/assets?search=50%25%20%26%20a&status=active&page=3');
    });
  });
});
