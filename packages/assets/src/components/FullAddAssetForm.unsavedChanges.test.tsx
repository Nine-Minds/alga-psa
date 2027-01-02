/* @vitest-environment jsdom */

/**
 * The new asset page asks before discarding what was entered: on Back, Cancel, in-app links and reload.
 * Untouched, or after a create, leaving is immediate. Uses the real provider and dialog.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import FullAddAssetForm from './FullAddAssetForm';

const mockCreateAsset = vi.fn();
const mockGetAssetTypes = vi.fn();
const mockGetVendors = vi.fn();
const mockRouterBack = vi.fn();
const mockRouterPush = vi.fn();
const mockGetCheckouts = vi.fn();
const mockCheckOutAsset = vi.fn();
const mockGetLocations = vi.fn();
const mockGetOwnClient = vi.fn();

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
  createAsset: (...args: unknown[]) => mockCreateAsset(...args),
}));

vi.mock('../actions/assetNumberingActions', () => ({
  previewAssetNumber: vi.fn(async () => ({ tag: 'CA-002' })),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ selectedClientId, onSelect }: any) => (
    <button type="button" id="pick-client" data-client={selectedClientId ?? ''} onClick={() => onSelect(CLIENT_ID)}>client</button>
  ),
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
  Checkbox: ({ id, checked, onChange }: any) => (
    <input type="checkbox" id={id} aria-label={id} checked={checked ?? false} onChange={onChange} />
  ),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id }: any) => <input id={id} aria-label={id} />,
}));

const CLIENT_ID = 'b0000000-0000-4000-8000-00000000000b';
const NEW_ID = 'f0000000-0000-4000-8000-00000000000f';

const REGISTRY = [{
  type_id: 'type-unknown',
  slug: 'unknown',
  name: 'Unknown',
  icon: null,
  fields_schema: [{ key: 'rack', label: 'Rack', kind: 'text', required: false }],
  is_builtin: true,
  display_order: 0,
}];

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
  mockGetVendors.mockResolvedValue([{ vendor_id: 'vendor-1', vendor_name: 'Acme' }]);
  mockCreateAsset.mockResolvedValue({ asset_id: NEW_ID, asset_tag: 'CA-002' });
  mockCheckOutAsset.mockResolvedValue({});
  mockGetLocations.mockResolvedValue([]);
  mockGetOwnClient.mockResolvedValue(null);
});

afterEach(cleanup);

const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const rename = (value = 'Front desk PC') => type('name', value);
const click = (id: string) => fireEvent.click(byId(id));
const back = () => click('back-navigation-button');
const cancel = () => click('cancel-button');
const followLink = () => click('sidebar-link');
const question = () => screen.queryByText('Discard unsaved changes?');
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});
const withHolderFlag = () =>
  mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });

async function renderPage() {
  render(
    <>
      <a id="sidebar-link" href="/msp/tickets">Tickets</a>
      <FullAddAssetForm />
    </>,
  );
  await screen.findByLabelText('name');
  await screen.findByLabelText('asset-edit-field-rack');
  await screen.findByRole('option', { name: 'Acme' });
  await settle();
}

async function create() {
  fireEvent.submit(byId('asset-edit-form'));
  await waitFor(() => expect(mockCreateAsset).toHaveBeenCalledTimes(1));
  await settle();
}

/** Client, name and some values that carry over to the next asset. */
function fillIn() {
  click('pick-client');
  rename();
  type('asset-vendor-select', 'vendor-1');
  type('asset-order-number-input', 'PO-7');
}

function expectAsks() {
  expect(question()).not.toBeNull();
  expect(mockRouterPush).not.toHaveBeenCalled();
  expect(mockRouterBack).not.toHaveBeenCalled();
}

function expectBackLeavesAtOnce() {
  mockRouterPush.mockClear();
  back();
  expect(question()).toBeNull();
  expect(mockRouterPush).toHaveBeenCalledTimes(1);
  expect(mockRouterPush).toHaveBeenCalledWith('/msp/assets');
}

function reloadIsHeld() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('new asset page unsaved changes', () => {
  it('leaves at once from Back, Cancel and reload when untouched', async () => {
    await renderPage();
    expect(reloadIsHeld()).toBe(false);
    cancel();
    expect(question()).toBeNull();
    expect(mockRouterBack).toHaveBeenCalledTimes(1);
    expectBackLeavesAtOnce();
  });

  it.each([
    ['Back', back, () => expect(mockRouterPush.mock.calls).toEqual([['/msp/assets']])],
    ['Cancel', cancel, () => {
      expect(mockRouterBack).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).not.toHaveBeenCalled();
    }],
    ['an in-app link', followLink, () => expect(mockRouterPush.mock.calls).toEqual([['/msp/tickets']])],
  ])('asks on %s after typing a name, and goes on "Discard"', async (_what, leave, expectGone) => {
    await renderPage();
    rename();
    leave();
    expectAsks();
    click('unsaved-changes-dialog-close');
    await waitFor(() => expect(question()).toBeNull());
    expect(field('name').value).toBe('Front desk PC');
    leave();
    expectAsks();
    click('unsaved-changes-dialog-confirm');
    expectGone();
  });

  it('holds reload and tab close after typing a name', async () => {
    await renderPage();
    rename();
    expect(reloadIsHeld()).toBe(true);
  });

  it.each([
    ['only a client was chosen', () => click('pick-client')],
    ['only a custom field was filled', () => type('asset-edit-field-rack', 'R1')],
    ['only a holder was chosen', () => click('pick-holder')],
  ])('asks when %s', async (_what, edit) => {
    withHolderFlag();
    await renderPage();
    edit();
    back();
    expectAsks();
  });

  it('leaves at once when a value is cleared again and only the checkboxes were toggled', async () => {
    await renderPage();
    rename();
    rename('');
    type('asset-edit-field-rack', 'R1');
    type('asset-edit-field-rack', '');
    click('asset-auto-number');
    click('asset-add-another');
    expectBackLeavesAtOnce();
  });

  it('counts a typed tag only while automatic tagging is off', async () => {
    await renderPage();
    click('asset-auto-number');
    type('asset_tag', 'MAN-1');
    back();
    expectAsks();
    click('unsaved-changes-dialog-close');
    await waitFor(() => expect(question()).toBeNull());
    click('asset-auto-number');
    expectBackLeavesAtOnce();
  });

  it('does not ask right after "Save and add another", and keeps the carried-over values', async () => {
    await renderPage();
    click('asset-add-another');
    fillIn();
    await create();
    expect(field('name').value).toBe('');
    expect(byId('pick-client').dataset.client).toBe(CLIENT_ID);
    expect(field('asset-vendor-select').value).toBe('vendor-1');
    expect(field('asset-order-number-input').value).toBe('PO-7');
    expect(reloadIsHeld()).toBe(false);
    expectBackLeavesAtOnce();
  });

  it('asks again once the next asset is named', async () => {
    await renderPage();
    click('asset-add-another');
    fillIn();
    await create();
    rename('Second PC');
    back();
    expectAsks();
  });

  it.each([
    ['vendor', 'asset-vendor-select', ''],
    ['order number', 'asset-order-number-input', 'PO-8'],
  ])('keeps the %s as changed while that save is running, and asks', async (_what, label, value) => {
    const pending = deferred<{ asset_id: string; asset_tag: string }>();
    mockCreateAsset.mockReturnValue(pending.promise);
    await renderPage();
    click('asset-add-another');
    fillIn();
    await create();
    type(label, value);
    await act(async () => pending.resolve({ asset_id: NEW_ID, asset_tag: 'CA-002' }));
    await settle();
    expect(field('name').value).toBe('');
    expect(field(label).value).toBe(value);
    back();
    expectAsks();
  });

  it.each([
    ['a refused create', () => mockCreateAsset.mockResolvedValue({ permissionError: 'Not allowed' })],
    ['an invalid create', () => mockCreateAsset.mockResolvedValue({
      actionError: 'Invalid',
      validationIssues: [{ path: ['name'], message: 'Invalid' }],
    })],
    ['an unexpected failure', () => mockCreateAsset.mockRejectedValue(new Error('network'))],
  ])('still asks after %s', async (_what, fail) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fail();
    await renderPage();
    click('asset-add-another');
    fillIn();
    await create();
    back();
    expectAsks();
    error.mockRestore();
  });

  it('goes to the new asset after a plain create, without asking afterwards', async () => {
    await renderPage();
    fillIn();
    await create();
    expect(question()).toBeNull();
    expect(mockRouterPush.mock.calls).toEqual([[`/msp/assets/${NEW_ID}`]]);
    expectBackLeavesAtOnce();
  });

  it('does not ask after a create whose holder was refused', async () => {
    withHolderFlag();
    mockCheckOutAsset.mockResolvedValue({ actionError: 'Holder is inactive' });
    await renderPage();
    click('asset-add-another');
    fillIn();
    click('pick-holder');
    await create();
    expect(mockCheckOutAsset).toHaveBeenCalledTimes(1);
    expectBackLeavesAtOnce();
  });
});
