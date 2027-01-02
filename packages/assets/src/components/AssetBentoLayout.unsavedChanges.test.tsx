/* @vitest-environment jsdom */

/**
 * The edit drawer on the asset page asks before discarding unsaved edits: on close, on a view switch, on
 * in-app links and on reload. With no edits, or after a save, it acts at once.
 * Uses the real form, Drawer, provider and dialogs.
 */

import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { AssetBentoLayout } from './AssetBentoLayout';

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

// The form itself, without the `next/dynamic` loader.
vi.mock('./AssetFormClient', async () => ({ default: (await import('./AssetForm')).default }));

vi.mock('../actions/softwareActions', () => ({
  getAssetSoftwareSummary: vi.fn(async () => ({ total_installed: 0 })),
}));
vi.mock('../actions/assetGroupActions', () => ({ getAssetGroup: vi.fn(async () => null) }));
vi.mock('@alga-psa/ui/components', () => ({
  ContentCardVariantProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('./shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({ statuses: [] }),
  buildAssetStatusOptions: () => [{ value: 'active', label: 'Active' }],
}));
vi.mock('./AssetAssigneeRow', () => ({ AssetAssigneeRow: () => null }));
vi.mock('./checkouts/AssetHolderRow', () => ({ AssetHolderRow: () => null }));
vi.mock('./checkouts/AssetCheckoutsPanel', () => ({ AssetCheckoutsPanel: () => null }));
vi.mock('./custody/AssetCustodyTimelinePanel', () => ({ AssetCustodyTimelinePanel: () => null }));
vi.mock('./licenses/AssetLicenseSeatsCard', () => ({ AssetLicenseSeatsCard: () => null }));
vi.mock('./AssetSignedInUserRow', () => ({ AssetSignedInUserRow: () => null }));
vi.mock('./groups/AssetGroupDrawer', () => ({ AssetGroupDrawer: () => null }));
vi.mock('./AssetTimeline', () => ({ AssetTimeline: () => null }));
vi.mock('./panels/AssetNotesPanel', () => ({ AssetNotesPanel: () => null }));
vi.mock('./panels/CustomTypeDetailsPanel', () => ({ CustomTypeDetailsPanel: () => null }));
vi.mock('./panels/HuduDocumentationCard', () => ({ HuduDocumentationCard: () => null }));
vi.mock('./tabs/SoftwareInventoryTab', () => ({ SoftwareInventoryTab: () => <div>software view</div> }));
vi.mock('./tabs/MaintenanceSchedulesTab', () => ({ MaintenanceSchedulesTab: () => null }));
vi.mock('./tabs/RelatedAssetsTab', () => ({ RelatedAssetsTab: () => null }));
vi.mock('./tabs/DocumentsPasswordsTab', () => ({ DocumentsPasswordsTab: () => null }));
vi.mock('./tabs/ServiceHistoryTab', () => ({ ServiceHistoryTab: () => null }));
vi.mock('./AssetInventoryProvenance', () => ({ AssetInventoryProvenanceSection: () => null }));
vi.mock('./custody/CustodyCard', () => ({ CustodyCard: () => null }));
vi.mock('./warranty/WarrantyCard', () => ({ WarrantyCard: () => null }));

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
  getAssetLinkedTickets: vi.fn(async () => []),
  getAssetMaintenanceReport: vi.fn(async () => null),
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
const ASSET_ID = 'f0000000-0000-4000-8000-00000000000f';

const asset: any = {
  asset_id: ASSET_ID,
  client_id: CLIENT_ID,
  asset_type: 'unknown',
  asset_tag: 'CA-001',
  name: 'Reception PC',
  status: 'active',
  location_id: null,
  location: '',
  attributes: {},
  tenant: TENANT,
};

// jsdom has neither; the drawer and the view list use them.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
  mockGetAssetTypes.mockResolvedValue([]);
  mockGetAsset.mockResolvedValue(asset);
  mockGetVendors.mockResolvedValue([]);
  mockUpdateAsset.mockResolvedValue({ asset_id: ASSET_ID });
  mockGetCheckouts.mockResolvedValue({ open_checkout: null, checkouts: [] });
  mockCheckOutAsset.mockResolvedValue({});
  mockGetLocations.mockResolvedValue([]);
  mockGetOwnClient.mockResolvedValue(null);
});

afterEach(cleanup);

const onFocusChange = vi.fn();

function Host() {
  const [focusView, setFocusView] = useState<string | null>('edit');
  return (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <a id="sidebar-link" href="/msp/tickets">Tickets</a>
      <AssetBentoLayout
        asset={asset}
        metrics={undefined}
        rmmData={null}
        assetFacts={undefined}
        focusView={focusView}
        onFocusChange={(view) => {
          onFocusChange(view);
          setFocusView(view);
        }}
      />
    </SWRConfig>
  );
}

const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const rename = () => fireEvent.change(field('name'), { target: { value: 'Front desk PC' } });
const click = (id: string) => fireEvent.click(byId(id));
const questions = () => screen.queryAllByText('Discard unsaved changes?');
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const pressEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
const clickOverlay = () => {
  const overlay = document.querySelector('[class*="bg-black/50"]') as HTMLElement;
  fireEvent.pointerDown(overlay);
  fireEvent.pointerUp(overlay);
  fireEvent.click(overlay);
};
const pickView = (name: string) => {
  click('asset-bento-focus-view-select');
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name }));
};

/** Every way the drawer itself offers to drop the form, and where each one goes. */
const EXITS: Array<[string, () => void, string | null]> = [
  ['the X button', () => click('asset-bento-focus-close'), null],
  ['Escape', pressEscape, null],
  ['the footer Cancel', () => click('asset-bento-focus-cancel'), null],
  ['the side rail', () => click('asset-bento-focus-rail-software'), 'software'],
  ['the view select', () => pickView('Software'), 'software'],
];
const ALL_EXITS: typeof EXITS = [...EXITS, ['an overlay click', clickOverlay, null]];

/** The question is the drawer's own or the page's, depending on what asked. */
const answer = (button: 'close' | 'confirm') => {
  const target = byId(`asset-bento-focus-discard-dialog-${button}`) ?? byId(`unsaved-changes-dialog-${button}`);
  fireEvent.click(target);
};

async function openEditDrawer() {
  render(<Host />);
  await screen.findByLabelText('name');
  await settle();
}

async function save() {
  fireEvent.submit(byId('asset-edit-form'));
  await waitFor(() => expect(mockUpdateAsset).toHaveBeenCalledTimes(1));
  await settle();
}

function expectStays() {
  expect(onFocusChange).not.toHaveBeenCalled();
  expect(field('name').value).toBe('Front desk PC');
}

describe('asset edit drawer unsaved changes', () => {
  it.each(ALL_EXITS)('acts at once on %s when nothing was edited', async (_what, leave, target) => {
    await openEditDrawer();
    leave();
    await waitFor(() => expect(onFocusChange).toHaveBeenCalledWith(target));
    expect(onFocusChange).toHaveBeenCalledTimes(1);
    expect(questions()).toHaveLength(0);
  });

  it('closes another view at once from its Close button', async () => {
    await openEditDrawer();
    click('asset-bento-focus-rail-software');
    onFocusChange.mockClear();
    click('asset-bento-focus-done');
    expect(onFocusChange).toHaveBeenCalledWith(null);
    expect(questions()).toHaveLength(0);
  });

  it.each(ALL_EXITS)('asks once on %s after an edit', async (_what, leave) => {
    await openEditDrawer();
    rename();
    leave();
    await waitFor(() => expect(questions()).toHaveLength(1));
    await settle();
    expect(questions()).toHaveLength(1);
    expectStays();
  });

  it.each(ALL_EXITS)('keeps the edit on "Keep editing" after %s, and asks again', async (_what, leave) => {
    await openEditDrawer();
    rename();
    leave();
    await waitFor(() => expect(questions()).toHaveLength(1));
    answer('close');
    await waitFor(() => expect(questions()).toHaveLength(0));
    await settle();
    expectStays();
    leave();
    await waitFor(() => expect(questions()).toHaveLength(1));
    expectStays();
  });

  it.each(ALL_EXITS)('goes on "Discard" after %s', async (_what, leave, target) => {
    await openEditDrawer();
    rename();
    leave();
    await waitFor(() => expect(questions()).toHaveLength(1));
    answer('confirm');
    await waitFor(() => expect(questions()).toHaveLength(0));
    expect(onFocusChange).toHaveBeenCalledTimes(1);
    expect(onFocusChange).toHaveBeenCalledWith(target);
  });

  it.each([
    ['inside the form', 'asset-form-edit-locations', `/msp/clients/${CLIENT_ID}?panel=locations`],
    ['outside the drawer', 'sidebar-link', '/msp/tickets'],
  ])('asks on an in-app link %s', async (_where, linkId, href) => {
    await openEditDrawer();
    rename();
    click(linkId);
    expect(questions()).toHaveLength(1);
    // Above the drawer, not inside it.
    const drawer = byId('asset-edit-form').closest('[role="dialog"]')!;
    expect(drawer.contains(questions()[0])).toBe(false);
    await settle();

    pressEscape();
    await waitFor(() => expect(questions()).toHaveLength(0));
    expectStays();
    expect(mockRouterPush).not.toHaveBeenCalled();

    click(linkId);
    click('unsaved-changes-dialog-confirm');
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledWith(href);
  });

  it('holds reload and tab close only after an edit', async () => {
    await openEditDrawer();
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    rename();
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it('closes without asking after a save', async () => {
    await openEditDrawer();
    rename();
    await save();
    await waitFor(() => expect(byId('asset-edit-form')).toBeNull());
    expect(onFocusChange).toHaveBeenCalledTimes(1);
    expect(onFocusChange).toHaveBeenCalledWith(null);
    expect(questions()).toHaveLength(0);
  });

  it('stays open after a failed save, and Cancel asks', async () => {
    mockUpdateAsset.mockResolvedValue({ permissionError: 'Not allowed' });
    await openEditDrawer();
    rename();
    await save();
    expectStays();
    click('asset-bento-focus-cancel');
    expect(questions()).toHaveLength(1);
    expectStays();
  });

  it('stays open when the holder was refused, and Cancel asks', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockCheckOutAsset.mockResolvedValue({ actionError: 'Holder is inactive' });
    await openEditDrawer();
    rename();
    click('pick-holder');
    await save();
    await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
    await settle();
    expectStays();
    click('asset-bento-focus-cancel');
    expect(questions()).toHaveLength(1);
    expectStays();
  });
});
