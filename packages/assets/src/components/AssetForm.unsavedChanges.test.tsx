/* @vitest-environment jsdom */

/**
 * The edit page asks before discarding unsaved edits: on Back, Cancel, in-app links and reload. With no
 * edits, or after a save, leaving is immediate, also when the form corrected its own data while loading.
 * Uses the real provider and dialog.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import AssetForm from './AssetForm';
import { assetListHref } from '../lib/returnFilters';
import { TranslatedUnsavedChangesProvider } from '@alga-psa/ui/context/UnsavedChangesContext';

const mockGetAsset = vi.fn();
const mockUpdateAsset = vi.fn();
const mockGetAssetTypes = vi.fn();
const mockGetVendors = vi.fn();
const mockRouterBack = vi.fn();
const mockRouterPush = vi.fn();
const mockGetCheckouts = vi.fn();
const mockCheckOutAsset = vi.fn();
const mockGetLocations = vi.fn();
const mockGetOwnClient = vi.fn();
const mockMutateCache = vi.fn();

const mockUseFeatureFlag = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true })));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('./custody/custodyClient', () => ({ useCustodyUsers: () => [] }));
vi.mock('../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: (...args: unknown[]) => mockGetCheckouts(...args),
  checkOutAsset: (...args: unknown[]) => mockCheckOutAsset(...args),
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
  getClientLocationsForAssets: (...args: unknown[]) => mockGetLocations(...args),
  getClientBillingProfilesForAssets: vi.fn(async () => []),
  getTenantOwnClientForAssets: (...args: unknown[]) => mockGetOwnClient(...args),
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

vi.mock('next/navigation', () => {
  const router = {
    push: (...args: unknown[]) => mockRouterPush(...args),
    refresh: () => {},
    back: () => mockRouterBack(),
  };
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams() };
});

vi.mock('swr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('swr')>()),
  useSWRConfig: () => ({ mutate: (...args: unknown[]) => mockMutateCache(...args) }),
}));

vi.mock('./checkouts/AssetHolderField', () => ({
  AssetHolderField: ({ value, onChange }: any) => (
    <div id="asset-holder-field" data-kind={value.kind} data-id={value.id}>
      <button type="button" id="pick-holder" onClick={() => onChange({ kind: 'contact', id: 'new-holder' })}>pick</button>
    </div>
  ),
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
  useClientDrawer: () => null,
}));

vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => () => {},
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown> | string) => {
    if (typeof options === 'string') return options;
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
const OWN_CLIENT = { client_id: 'c0000000-0000-4000-8000-00000000000c', client_name: 'Our MSP' };
const ASSET_ID = 'f0000000-0000-4000-8000-00000000000f';
const NOW_ISO = '2026-10-09T00:00:00.000Z';
const FILTERS = encodeURIComponent('status=active&page=3');
const FILTERED_DETAIL = `/msp/assets/${ASSET_ID}?returnFilters=${encodeURIComponent(FILTERS)}`;

const REGISTRY = [{
  tenant: TENANT,
  type_id: 'type-unknown',
  slug: 'unknown',
  name: 'Unknown',
  icon: null,
  fields_schema: [{ key: 'rack', label: 'Rack', kind: 'text', required: false }],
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
  attributes: { rack: 'R1' },
  purchase_cost: 12500,
  created_at: NOW_ISO,
  updated_at: NOW_ISO,
  tenant: TENANT,
};

const OPEN_CHECKOUT = {
  open_checkout: {
    checkout_id: 'co-1',
    holder_kind: 'contact',
    holder_id: 'old-holder',
    holder_name: 'Dana',
    holder_client_id: CLIENT_ID,
  },
  checkouts: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
  mockGetAssetTypes.mockResolvedValue(REGISTRY);
  mockGetAsset.mockResolvedValue(asset);
  mockGetVendors.mockResolvedValue([{ vendor_id: 'vendor-1', vendor_name: 'Acme' }]);
  mockUpdateAsset.mockResolvedValue({ asset_id: ASSET_ID });
  mockGetCheckouts.mockResolvedValue({ open_checkout: null, checkouts: [] });
  mockCheckOutAsset.mockResolvedValue({});
  mockGetLocations.mockResolvedValue([]);
  mockGetOwnClient.mockResolvedValue(OWN_CLIENT);
  mockMutateCache.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const rename = (value = 'Front desk PC') => type('name', value);
const click = (id: string) => fireEvent.click(byId(id));
const back = () => click('asset-form-back');
const cancel = () => click('cancel-button');
const keepEditing = () => click('unsaved-changes-dialog-close');
const discard = () => click('unsaved-changes-dialog-confirm');
const dialog = () => screen.queryByText('Discard unsaved changes?');
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

async function renderForm(returnFilters: string | undefined = FILTERS) {
  render(
    <TranslatedUnsavedChangesProvider>
      <a id="sidebar-link" href="/msp/tickets">Tickets</a>
      <AssetForm assetId={ASSET_ID} returnFilters={returnFilters} />
    </TranslatedUnsavedChangesProvider>,
  );
  await screen.findByLabelText('name');
  await screen.findByLabelText('asset-edit-field-rack');
  await settle();
}

async function save() {
  fireEvent.submit(byId('asset-edit-form'));
  await waitFor(() => expect(mockUpdateAsset).toHaveBeenCalledTimes(1));
  await settle();
}

function expectAsks() {
  expect(dialog()).not.toBeNull();
  expect(mockRouterPush).not.toHaveBeenCalled();
  expect(mockRouterBack).not.toHaveBeenCalled();
}

function expectBackLeavesAtOnce() {
  mockRouterPush.mockClear();
  back();
  expect(dialog()).toBeNull();
  expect(mockRouterPush).toHaveBeenCalledTimes(1);
  expect(mockRouterPush).toHaveBeenCalledWith(assetListHref(FILTERS));
}

const withHolderFlag = () =>
  mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });

describe('AssetForm unsaved changes', () => {
  it('asks on Back after an edit', async () => {
    await renderForm();
    rename();
    back();
    expectAsks();
  });

  it('stays with the edit intact on "Keep editing", and asks again next time', async () => {
    await renderForm();
    rename();
    back();
    keepEditing();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(field('name').value).toBe('Front desk PC');
    back();
    expectAsks();
  });

  it('goes to the filtered list on "Discard"', async () => {
    await renderForm();
    rename();
    back();
    discard();
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledWith('/msp/assets?status=active&page=3');
  });

  it('asks on Cancel, then goes to the asset with its filters', async () => {
    await renderForm();
    rename();
    cancel();
    expectAsks();
    discard();
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledWith(FILTERED_DETAIL);
    expect(mockRouterBack).not.toHaveBeenCalled();
  });

  it('asks on Cancel without returnFilters, then goes back once', async () => {
    await renderForm('');
    rename();
    cancel();
    expectAsks();
    discard();
    expect(mockRouterBack).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it('asks on an in-app link, then follows it', async () => {
    await renderForm();
    rename();
    click('sidebar-link');
    expectAsks();
    discard();
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledWith('/msp/tickets');
  });

  it('holds reload and tab close', async () => {
    await renderForm();
    rename();
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it.each([
    ['a select', () => type('asset-vendor-select', 'vendor-1')],
    ['a custom attribute', () => type('asset-edit-field-rack', 'R2')],
    ['the purchase cost', () => type('asset-purchase-cost-input', '99.50')],
  ])('asks after editing %s', async (_what, edit) => {
    await renderForm();
    await screen.findByRole('option', { name: 'Acme' });
    edit();
    back();
    expectAsks();
  });

  it('asks after choosing a holder', async () => {
    withHolderFlag();
    await renderForm();
    click('pick-holder');
    back();
    expectAsks();
  });

  it('leaves at once from Back, Cancel and reload when nothing was edited', async () => {
    await renderForm();
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    cancel();
    expect(dialog()).toBeNull();
    expect(mockRouterPush).toHaveBeenCalledWith(FILTERED_DETAIL);
    expectBackLeavesAtOnce();
  });

  it('leaves at once when an edit is put back', async () => {
    await renderForm();
    rename();
    rename(asset.name);
    type('asset-edit-field-rack', 'R2');
    type('asset-edit-field-rack', 'R1');
    expectBackLeavesAtOnce();
  });

  it.each([
    ['no locations', []],
    ['other locations', [{ location_id: 'loc-other', location_name: 'Annex' }]],
  ])('leaves at once after loading an inactive saved location (client has %s)', async (_what, locations) => {
    mockGetAsset.mockResolvedValue({ ...asset, location_id: 'loc-gone', location: 'Old wing' });
    mockGetLocations.mockResolvedValue(locations);
    await renderForm();
    await waitFor(() => expect(field('asset-location-select').value).toBe('custom'));
    expectBackLeavesAtOnce();
  });

  it('leaves at once after an MSP-owned asset moves to the own client on load', async () => {
    mockGetAsset.mockResolvedValue({ ...asset, ownership: 'msp', contact_name_id: 'contact-1' });
    await renderForm();
    await screen.findByText(/MSP-owned assets belong to your own company/);
    await settle();
    expectBackLeavesAtOnce();
  });

  it('keeps asking when that move arrives after an edit', async () => {
    const ownClient = deferred<typeof OWN_CLIENT>();
    mockGetOwnClient.mockReturnValue(ownClient.promise);
    mockGetAsset.mockResolvedValue({ ...asset, ownership: 'msp' });
    await renderForm();
    rename();
    await act(async () => ownClient.resolve(OWN_CLIENT));
    await settle();
    rename(asset.name);
    back();
    expectAsks();
  });

  it('leaves at once when the holder arrives after the asset', async () => {
    withHolderFlag();
    const checkouts = deferred<typeof OPEN_CHECKOUT>();
    mockGetCheckouts.mockReturnValue(checkouts.promise);
    await renderForm();
    await act(async () => checkouts.resolve(OPEN_CHECKOUT));
    expect(byId('asset-holder-field').dataset.id).toBe('old-holder');
    expectBackLeavesAtOnce();
  });

  it('leaves at once when the move to the own client clears the holder', async () => {
    withHolderFlag();
    const ownClient = deferred<typeof OWN_CLIENT>();
    mockGetOwnClient.mockReturnValue(ownClient.promise);
    mockGetAsset.mockResolvedValue({ ...asset, ownership: 'msp' });
    mockGetCheckouts.mockResolvedValue(OPEN_CHECKOUT);
    await renderForm();
    expect(byId('asset-holder-field').dataset.id).toBe('old-holder');
    await act(async () => ownClient.resolve(OWN_CLIENT));
    await settle();
    expect(byId('asset-holder-field').dataset.id).toBe('');
    expectBackLeavesAtOnce();
  });

  it('does not ask after a save, even while the cache refresh is pending', async () => {
    mockMutateCache.mockReturnValue(new Promise(() => {}));
    await renderForm();
    rename();
    type('asset-edit-field-rack', 'R2');
    type('asset-purchase-cost-input', '99.50');
    await save();
    expect(mockMutateCache).toHaveBeenCalled();
    expectBackLeavesAtOnce();
  });

  it.each([
    ['a validation error', { actionError: 'Invalid', validationIssues: [{ path: ['name'], message: 'Invalid' }] }],
    ['a refused save', { permissionError: 'Not allowed' }],
  ])('still asks after %s', async (_what, result) => {
    mockUpdateAsset.mockResolvedValue(result);
    await renderForm();
    rename();
    await save();
    back();
    expectAsks();
  });

  it('still asks after an unexpected save failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUpdateAsset.mockRejectedValue(new Error('network'));
    await renderForm();
    rename();
    await save();
    back();
    expectAsks();
    vi.mocked(console.error).mockRestore();
  });

  it('still asks when the asset saved but the holder was refused', async () => {
    withHolderFlag();
    mockCheckOutAsset.mockResolvedValue({ actionError: 'Holder is inactive' });
    await renderForm();
    rename();
    click('pick-holder');
    await save();
    expect(mockCheckOutAsset).toHaveBeenCalledTimes(1);
    back();
    expectAsks();
  });

  it('does not ask after the asset and the holder both saved', async () => {
    withHolderFlag();
    mockMutateCache.mockReturnValue(new Promise(() => {}));
    await renderForm();
    click('pick-holder');
    await save();
    expectBackLeavesAtOnce();
  });
});
