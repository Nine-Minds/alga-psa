/* @vitest-environment jsdom */

/**
 * S37 / F024: with `asset-checkout` on, the full asset form shows a holder field instead of the contact
 * picker and saves it through the checkout engine (check out, transfer, check in), never as
 * `contact_name_id`. With the flag off, the legacy contact picker and payload are unchanged.
 */

/**
 * (header) The edit drawer pins Save and Cancel in the drawer footer, so the form has
 * to drop its own trailing row (`hideActions`), report when it is busy
 * (`onSavingChange`) and close the drawer on Cancel (`onCancel`) rather than
 * navigating the page behind it away.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import AssetForm from './AssetForm';

const mockGetAsset = vi.fn();
const mockUpdateAsset = vi.fn();
const mockCreateAsset = vi.hoisted(() => vi.fn());
const mockRouterPush = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockGetAssetTypes = vi.fn();
const mockGetVendors = vi.fn();
const mockRouterBack = vi.fn();

const mockUseFeatureFlag = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true })));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('./custody/custodyClient', () => ({ useCustodyUsers: () => [] }));
const mockGetAssetCheckouts = vi.hoisted(() => vi.fn());
const mockCheckOutAsset = vi.hoisted(() => vi.fn());
const mockCheckInAsset = vi.hoisted(() => vi.fn());
vi.mock('../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: (...args: unknown[]) => mockGetAssetCheckouts(...args),
  checkOutAsset: (...args: unknown[]) => mockCheckOutAsset(...args),
  checkInAsset: (...args: unknown[]) => mockCheckInAsset(...args),
}));
vi.mock('./checkouts/AssetHolderField', () => ({
  AssetHolderField: ({ value, onChange, excludeAssetId }: any) => (
    <div id="asset-holder-field" data-kind={value.kind} data-id={value.id} data-exclude={excludeAssetId ?? ''}>
      <button type="button" id="pick-asset-holder" onClick={() => onChange({ kind: 'asset', id: 'dock-asset-id' })}>pick</button>
      <button type="button" id="clear-holder" onClick={() => onChange({ kind: value.kind, id: '' })}>clear</button>
    </div>
  ),
}));

vi.mock('../actions/assetActions', () => ({
  createAsset: (...args: unknown[]) => mockCreateAsset(...args),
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

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, refresh: vi.fn(), back: mockRouterBack }),
}));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, id }: any) => <a id={id} href={href}>{children}</a>,
}));

vi.mock('react-hot-toast', () => ({
  toast: { success: (...args: unknown[]) => mockToastSuccess(...args), error: (...args: unknown[]) => mockToastError(...args) },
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

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let result = String(options?.defaultValue ?? key);
    for (const [k, v] of Object.entries(options ?? {})) {
      if (k !== 'defaultValue') result = result.replace(`{{${k}}}`, String(v));
    }
    return result;
  };
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, id }: any) => <div id={id}>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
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
  mockGetAssetTypes.mockResolvedValue(REGISTRY);
  mockGetAsset.mockResolvedValue(asset);
  mockGetVendors.mockResolvedValue([]);
  mockUpdateAsset.mockResolvedValue({ asset_id: ASSET_ID });
});

afterEach(() => {
  cleanup();
});

const OPEN = {
  checkout_id: 'co-1',
  holder_kind: 'contact',
  holder_id: 'contact-1',
  holder_name: 'Hannah Holder',
  holder_client_id: CLIENT_ID,
};

function submit() {
  fireEvent.submit(document.getElementById('asset-edit-form')!);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
  mockGetAssetTypes.mockResolvedValue(REGISTRY);
  mockGetAsset.mockResolvedValue({ ...asset, contact_name_id: 'contact-1' });
  mockGetVendors.mockResolvedValue([]);
  mockUpdateAsset.mockResolvedValue({ asset_id: ASSET_ID });
  mockGetAssetCheckouts.mockResolvedValue({ open_checkout: null, checkouts: [] });
  mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-2' } });
  mockCheckInAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' } });
});
afterEach(() => {
  cleanup();
});

describe('AssetForm holder field (asset-checkout flag)', () => {
  it('flag off: keeps the contact picker, no holder field, never touches the checkout engine', async () => {
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    expect(screen.getByLabelText('asset-contact-select')).toBeTruthy();
    expect(document.getElementById('asset-holder-field')).toBeNull();
    submit();
    await waitFor(() => expect(mockUpdateAsset).toHaveBeenCalled());
    expect(mockUpdateAsset.mock.calls[0][1]).toHaveProperty('contact_name_id', 'contact-1');
    expect(mockGetAssetCheckouts).not.toHaveBeenCalled();
    expect(mockCheckOutAsset).not.toHaveBeenCalled();
    expect(mockCheckInAsset).not.toHaveBeenCalled();
  });

  it('flag on: shows the holder field instead of the contact picker, excluding the asset itself', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: OPEN, checkouts: [OPEN] });
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    await waitFor(() => expect(document.getElementById('asset-holder-field')?.getAttribute('data-id')).toBe('contact-1'));
    expect(screen.queryByLabelText('asset-contact-select')).toBeNull();
    expect(document.getElementById('asset-holder-field')?.getAttribute('data-exclude')).toBe(ASSET_ID);
  });

  it('flag on, unchanged holder: saves the asset without any checkout call or contact_name_id write', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: OPEN, checkouts: [OPEN] });
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    await waitFor(() => expect(document.getElementById('asset-holder-field')?.getAttribute('data-id')).toBe('contact-1'));
    submit();
    await waitFor(() => expect(mockUpdateAsset).toHaveBeenCalled());
    expect(mockUpdateAsset.mock.calls[0][1]).not.toHaveProperty('contact_name_id');
    expect(mockCheckOutAsset).not.toHaveBeenCalled();
    expect(mockCheckInAsset).not.toHaveBeenCalled();
  });

  it('flag on, holder changed: checks out with transfer (source manual) to the new holder', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: OPEN, checkouts: [OPEN] });
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    await waitFor(() => expect(document.getElementById('asset-holder-field')?.getAttribute('data-id')).toBe('contact-1'));
    fireEvent.click(document.getElementById('pick-asset-holder')!);
    submit();
    await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
    expect(mockCheckOutAsset).toHaveBeenCalledWith(
      ASSET_ID,
      { kind: 'asset', id: 'dock-asset-id' },
      { source: 'manual', transfer: true },
    );
    expect(mockCheckInAsset).not.toHaveBeenCalled();
    expect(mockUpdateAsset.mock.calls[0][1]).not.toHaveProperty('contact_name_id');
  });

  it('flag on, no holder yet: a chosen holder is a plain checkout (no transfer)', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    await waitFor(() => expect(mockGetAssetCheckouts).toHaveBeenCalled());
    fireEvent.click(document.getElementById('pick-asset-holder')!);
    submit();
    await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
    expect(mockCheckOutAsset.mock.calls[0][2]).toEqual({ source: 'manual', transfer: false });
  });

  it('flag on, holder cleared: checks the open checkout in, keeping the saved status', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: OPEN, checkouts: [OPEN] });
    render(<AssetForm assetId={ASSET_ID} />);
    await screen.findByLabelText('name');
    await waitFor(() => expect(document.getElementById('asset-holder-field')?.getAttribute('data-id')).toBe('contact-1'));
    fireEvent.click(document.getElementById('clear-holder')!);
    submit();
    await waitFor(() => expect(mockCheckInAsset).toHaveBeenCalledTimes(1));
    expect(mockCheckInAsset).toHaveBeenCalledWith('co-1', { status: 'active' });
    expect(mockCheckOutAsset).not.toHaveBeenCalled();
  });

  it('flag on: an engine refusal is shown and the form stays open', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockCheckOutAsset.mockResolvedValue({ actionError: 'Asset holder must belong to the same client' });
    const onSaved = vi.fn();
    render(<AssetForm assetId={ASSET_ID} onSaved={onSaved} />);
    await screen.findByLabelText('name');
    await waitFor(() => expect(mockGetAssetCheckouts).toHaveBeenCalled());
    fireEvent.click(document.getElementById('pick-asset-holder')!);
    submit();
    await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalled());
    expect(await screen.findByText(/Asset saved, but the holder was not changed/)).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
  });

  describe('create mode', () => {
    const CREATED_ID = 'c0000000-0000-4000-8000-00000000000c';

    beforeEach(() => {
      mockCreateAsset.mockResolvedValue({ ...asset, asset_id: CREATED_ID, asset_tag: 'ASSET-0007', name: 'New Dock' });
    });

    async function createWithHolder(onSaved: () => void) {
      render(<AssetForm createMode onSaved={onSaved} />);
      const name = await screen.findByLabelText('name');
      fireEvent.change(name, { target: { name: 'name', value: 'New Dock' } });
      fireEvent.click(document.getElementById('pick-asset-holder')!);
      submit();
      await waitFor(() => expect(mockCreateAsset).toHaveBeenCalledTimes(1));
    }

    it('flag on: creates the asset without contact_name_id, then checks it out to the chosen holder', async () => {
      mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
      const onSaved = vi.fn();
      await createWithHolder(onSaved);
      expect(mockCreateAsset.mock.calls[0][0]).not.toHaveProperty('contact_name_id');
      await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        CREATED_ID,
        { kind: 'asset', id: 'dock-asset-id' },
        { source: 'manual', transfer: false },
      );
      expect(mockGetAssetCheckouts).not.toHaveBeenCalled();
      expect(mockToastError).not.toHaveBeenCalled();
      await waitFor(() => expect(mockRouterPush).toHaveBeenCalledWith(`/msp/assets/${CREATED_ID}`));
      expect(onSaved).toHaveBeenCalledTimes(1);
    });

    it('flag on, engine refuses the checkout: keeps the created asset, shows holderSaveFailedCreate, still opens the asset', async () => {
      mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
      mockCheckOutAsset.mockResolvedValue({ actionError: 'Asset holder must belong to the same client' });
      const onSaved = vi.fn();
      await createWithHolder(onSaved);
      await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
      expect(String(mockToastError.mock.calls[0][0])).toBe(
        'Asset ASSET-0007 was created, but it could not be checked out: Asset holder must belong to the same client',
      );
      // The asset is kept: it is created exactly once, never deleted or re-created, and the user lands on it.
      expect(mockCreateAsset).toHaveBeenCalledTimes(1);
      expect(mockToastSuccess).toHaveBeenCalledWith('Asset ASSET-0007 created');
      await waitFor(() => expect(mockRouterPush).toHaveBeenCalledWith(`/msp/assets/${CREATED_ID}`));
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(mockCheckInAsset).not.toHaveBeenCalled();
    });
  });
});
