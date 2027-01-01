/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S37 / F025: with `asset-checkout` on the drawer's "Assigned to" row becomes a "Held by" row that
 * renders the shared holder chip for every holder kind. With the flag off the legacy row and
 * `contact_name` text are unchanged.
 */

const mockUseFeatureFlag = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true })));
const mockGetAssetCheckouts = vi.hoisted(() => vi.fn());
const mockGetAssetTypes = vi.hoisted(() => vi.fn(async () => [
  { slug: 'door_access', name: 'Door Access', is_builtin: false },
]));

vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: mockGetAssetTypes }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: (...args: unknown[]) => mockGetAssetCheckouts(...args),
}));
vi.mock('../actions/remoteAccessLinkActions', () => ({ hasRemoteAccessLinks: vi.fn(async () => false) }));
vi.mock('../actions/assetActionErrors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../actions/assetActionErrors')>()),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('@alga-psa/ui', () => ({
  useClientDrawer: () => null,
  useContactDrawer: () => null,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_, name) => String(options?.[name]));
  const value = { t };
  return { useTranslation: () => value };
});
vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({ useRegisterUIComponent: () => vi.fn() }));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({ withDataAutomationId: () => ({}) }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ children, isOpen }: any) => (isOpen ? <div>{children}</div> : null),
  DrawerHeader: ({ title, back, media, badges, actions }: any) => (
    <div>{back}{media}<h2>{title}</h2>{badges}{actions}</div>
  ),
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('./shared/useAssetStatusOptions', () => ({ useAssetStatusRegistry: () => ({ statuses: [] }) }));
vi.mock('./AssetDocuments', () => ({ default: () => null }));
vi.mock('./panels/CustomTypeDetailsPanel', () => ({ CustomTypeDetailsPanel: () => null }));
vi.mock('./CreateTicketFromAssetButton', () => ({ default: () => null }));
vi.mock('./DeleteAssetButton', () => ({ default: () => null }));
vi.mock('./RemoteAccessButton', () => ({ RemoteAccessButton: () => null }));
vi.mock('./AssetAlertsSection', () => ({ AssetAlertsSection: () => null }));
vi.mock('./AssetPatchStatusSection', () => ({ AssetPatchStatusSection: () => null }));
vi.mock('./AssetTimeline', () => ({ AssetTimeline: () => null }));
vi.mock('./AssetSoftwareInventory', () => ({ AssetSoftwareInventory: () => null }));

import { AssetDetailDrawerClient } from './AssetDetailDrawerClient';

const ASSET_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const asset: any = {
  asset_id: ASSET_ID,
  tenant: 't',
  client_id: CLIENT_ID,
  client: { client_id: CLIENT_ID, client_name: 'Acme Corp' },
  asset_type: 'unknown',
  asset_tag: 'LAP-1',
  name: 'Loaner Laptop',
  status: 'active',
  contact_name_id: 'c-1',
  contact_name: 'Legacy Contact',
  created_at: '2026-10-01T00:00:00.000Z',
  updated_at: '2026-10-01T00:00:00.000Z',
};

function open(kind: string, id: string, name: string | null, clientId: string | null = CLIENT_ID) {
  return {
    open_checkout: { checkout_id: 'co-1', holder_kind: kind, holder_id: id, holder_name: name, holder_client_id: clientId },
    checkouts: [],
  };
}

function renderDrawer(drawerAsset = asset) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AssetDetailDrawerClient
        isOpen
        selectedAssetId={ASSET_ID}
        activeTab={'Overview' as any}
        asset={drawerAsset}
        onClose={vi.fn()}
        onTabChange={vi.fn()}
      />
    </SWRConfig>,
  );
}

describe('AssetDetailDrawerClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
  });
  afterEach(cleanup);

  it('preserves the registered custom type name in the overview header', async () => {
    renderDrawer({ ...asset, asset_type: 'door_access' });
    expect(await screen.findByText('Asset tag LAP-1 • Door Access')).toBeInTheDocument();
  });

  it('shows built-in types without requesting the registry', () => {
    renderDrawer({ ...asset, asset_type: 'network_device' });
    expect(screen.getByText('Asset tag LAP-1 • Network device')).toBeInTheDocument();
    expect(mockGetAssetTypes).not.toHaveBeenCalled();
  });

  it('flag off: shows "Assigned to" with the legacy contact name and never reads checkouts', () => {
    renderDrawer();
    expect(screen.getByText('Assigned to')).toBeInTheDocument();
    expect(screen.getByText('Legacy Contact')).toBeInTheDocument();
    expect(screen.queryByText('Held by')).toBeNull();
    expect(mockGetAssetCheckouts).not.toHaveBeenCalled();
    expect(document.querySelector('[data-holder-kind]')).toBeNull();
  });

  const cases: Array<[string, string, string]> = [
    ['contact', 'Hannah Holder', '/msp/contacts/'],
    ['asset', 'Docking Laptop', '/msp/assets/'],
    ['client', 'Acme Corp', '/msp/clients/'],
    ['location', 'Main Office', '/msp/clients/'],
    ['user', 'Una User', ''],
  ];

  it.each(cases)('flag on: renders the %s holder as a chip with its resolved name', async (kind, name, hrefPrefix) => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    const holderId = '33333333-3333-4333-8333-333333333333';
    mockGetAssetCheckouts.mockResolvedValue(open(kind, holderId, name, kind === 'user' ? null : CLIENT_ID));
    const { container } = renderDrawer();

    expect(screen.getByText('Held by')).toBeInTheDocument();
    expect(screen.queryByText('Assigned to')).toBeNull();
    const chip = await waitFor(() => {
      const el = document.getElementById('asset-drawer-holder-chip');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(chip).toHaveAttribute('data-holder-kind', kind);
    expect(chip).toHaveTextContent(name);
    if (hrefPrefix) expect(chip.getAttribute('href')).toContain(hrefPrefix);
    expect(container.textContent).not.toMatch(UUID_REGEX);
  });

  it('flag on, no open checkout: falls back to the contact name or Unassigned', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: null, checkouts: [] });
    renderDrawer();
    await waitFor(() => expect(mockGetAssetCheckouts).toHaveBeenCalledWith(ASSET_ID));
    expect(screen.getByText('Legacy Contact')).toBeInTheDocument();
    expect(document.getElementById('asset-drawer-holder-chip')).toBeNull();
  });
});
