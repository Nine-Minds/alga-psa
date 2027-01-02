/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUseFeatureFlag = vi.fn();
const mockUseClientDrawer = vi.fn();

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('../actions/softwareActions', () => ({
  getAssetSoftwareSummary: vi.fn(async () => ({ total_installed: 0 })),
  getAssetSoftware: vi.fn(async () => ({ software: [], total: 0, page: 1, limit: 50 })),
}));
vi.mock('../actions/assetActions', () => ({
  getAssetLinkedTickets: vi.fn(async () => []),
  getAssetMaintenanceReport: vi.fn(async () => null),
}));
vi.mock('../actions/assetGroupActions', () => ({ getAssetGroup: vi.fn(async () => null) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => String(o?.defaultValue ?? k),
  }),
}));
vi.mock('@alga-psa/ui', () => ({ useClientDrawer: () => mockUseClientDrawer() }));
vi.mock('@alga-psa/ui/components', () => ({
  ContentCardVariantProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/Drawer', () => ({ default: () => null }));
vi.mock('./shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({ statuses: [] }),
}));
vi.mock('./AssetAssigneeRow', () => ({
  AssetAssigneeRow: () => <div data-testid="asset-assignee-row" />,
}));
vi.mock('./checkouts/AssetHolderRow', () => ({
  AssetHolderRow: () => <div data-testid="asset-holder-row">Held by</div>,
}));
vi.mock('./checkouts/AssetCheckoutsPanel', () => ({
  AssetCheckoutsPanel: () => <div data-testid="asset-checkouts-panel" />,
}));
vi.mock('./licenses/AssetLicenseSeatsCard', () => ({
  AssetLicenseSeatsCard: () => <div data-testid="asset-license-seats-card" />,
}));
vi.mock('./AssetSignedInUserRow', () => ({ AssetSignedInUserRow: () => null }));
vi.mock('./groups/AssetGroupDrawer', () => ({ AssetGroupDrawer: () => null }));
vi.mock('./custody/AssetCustodyTimelinePanel', () => ({
  AssetCustodyTimelinePanel: () => <div data-testid="asset-custody-timeline-panel" />,
}));
vi.mock('./AssetTimeline', () => ({ AssetTimeline: () => null }));
vi.mock('./AssetFormClient', () => ({ default: () => null }));
vi.mock('./panels/AssetNotesPanel', () => ({ AssetNotesPanel: () => null }));
vi.mock('./panels/CustomTypeDetailsPanel', () => ({ CustomTypeDetailsPanel: () => null }));
vi.mock('./panels/HuduDocumentationCard', () => ({ HuduDocumentationCard: () => null }));
vi.mock('./tabs/SoftwareInventoryTab', () => ({ SoftwareInventoryTab: () => null }));
vi.mock('./tabs/MaintenanceSchedulesTab', () => ({ MaintenanceSchedulesTab: () => null }));
vi.mock('./tabs/RelatedAssetsTab', () => ({ RelatedAssetsTab: () => null }));
vi.mock('./tabs/DocumentsPasswordsTab', () => ({ DocumentsPasswordsTab: () => null }));
vi.mock('./tabs/ServiceHistoryTab', () => ({ ServiceHistoryTab: () => null }));
vi.mock('./AssetInventoryProvenance', () => ({ AssetInventoryProvenanceSection: () => null }));
vi.mock('./custody/CustodyCard', () => ({ CustodyCard: () => null }));
vi.mock('./warranty/WarrantyCard', () => ({ WarrantyCard: () => null }));

import { AssetBentoLayout } from './AssetBentoLayout';
import { AssetSurfaceAccessProvider } from '../context/AssetSurfaceAccessContext';

const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const MSP_CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const LOC_ID = '33333333-3333-4333-8333-333333333333';
const STOCK_LOC_ID = '44444444-4444-4444-8444-444444444444';
const CUSTODY_ID = '55555555-5555-4555-8555-555555555555';

const baseAsset: any = {
  asset_id: 'a-flag-1',
  asset_tag: 'AST-FLAG-1',
  name: 'Flag Test Laptop',
  asset_type: 'workstation',
  status: 'active',
  ownership: 'client',
  client_id: CLIENT_ID,
  client: { client_id: CLIENT_ID, client_name: 'Acme Corp' },
  owner: { kind: 'client', client_id: CLIENT_ID, name: 'Acme Corp' },
  location: 'Austin HQ',
  location_id: LOC_ID,
  physical_location: {
    source: 'asset',
    custody_id: null,
    custody_state: null,
    stock_location_id: null,
    stock_location_name: null,
    bin: null,
    location_id: LOC_ID,
    location_name: 'Austin HQ',
    label: 'Austin HQ',
  },
  tenant: 't-1',
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
};

function renderLayout(overrides: Record<string, unknown> = {}) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <AssetSurfaceAccessProvider>
        <AssetBentoLayout
          asset={{ ...baseAsset, ...overrides }}
          metrics={undefined}
          rmmData={null}
          assetFacts={undefined}
          focusView={null}
          onFocusChange={vi.fn()}
        />
      </AssetSurfaceAccessProvider>
    </SWRConfig>
  );
}

describe('AssetBentoLayout asset-checkout feature flag gating (F088 / T039 / F094)', () => {
  beforeEach(() => {
    mockUseFeatureFlag.mockReset();
    mockUseClientDrawer.mockReset();
    mockUseClientDrawer.mockReturnValue(null);
  });

  afterEach(cleanup);

  it('renders existing AssetAssigneeRow and legacy Location row, omitting Owner and Physical location when asset-checkout is off', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
    renderLayout();

    expect(mockUseFeatureFlag).toHaveBeenCalledWith('asset-checkout', { defaultValue: false });
    expect(screen.getByTestId('asset-assignee-row')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-holder-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('asset-checkouts-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('asset-custody-timeline-panel')).not.toBeInTheDocument();

    const identityTile = document.getElementById('asset-bento-identity')!;
    expect(within(identityTile).getByText('Location')).toBeInTheDocument();
    expect(within(identityTile).getByText('Austin HQ')).toBeInTheDocument();
    expect(document.getElementById('asset-bento-owner')).toBeNull();
    expect(document.getElementById('asset-bento-physical-location')).toBeNull();
  });

  it('treats loading as off to avoid flickering unfinished UI', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: true, error: null, resolved: false });
    renderLayout();

    expect(screen.getByTestId('asset-assignee-row')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-holder-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('asset-checkouts-panel')).not.toBeInTheDocument();
    expect(document.getElementById('asset-bento-owner')).toBeNull();
    expect(document.getElementById('asset-bento-physical-location')).toBeNull();
  });

  it('renders separate Owner (client link), Held by, and Physical location rows without duplicating Location when flag is on', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout();

    expect(screen.getByTestId('asset-holder-row')).toBeInTheDocument();
    expect(screen.getByTestId('asset-checkouts-panel')).toBeInTheDocument();
    expect(screen.getByTestId('asset-custody-timeline-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-assignee-row')).not.toBeInTheDocument();

    const identityTile = document.getElementById('asset-bento-identity')!;
    expect(within(identityTile).queryByText('Location')).not.toBeInTheDocument();

    const ownerRow = document.getElementById('asset-bento-owner')!;
    expect(within(ownerRow).getByText('Owner')).toBeInTheDocument();
    const ownerLink = document.getElementById('asset-bento-owner-client-link')!;
    expect(ownerLink).toHaveAttribute('href', `/msp/clients/${CLIENT_ID}`);
    expect(ownerLink).toHaveTextContent('Acme Corp');
    expect(ownerRow.textContent).not.toContain(CLIENT_ID);

    const physicalRow = document.getElementById('asset-bento-physical-location')!;
    expect(within(physicalRow).getByText('Physical location')).toBeInTheDocument();
    expect(within(physicalRow).getByText('Austin HQ')).toBeInTheDocument();
    expect(within(physicalRow).queryByText('In custody')).not.toBeInTheDocument();
  });

  it('opens the client drawer from the Owner row when useClientDrawer is available', () => {
    const openClientDrawer = vi.fn();
    mockUseClientDrawer.mockReturnValue({ openClientDrawer });
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout();

    const ownerButton = document.getElementById('asset-bento-owner-client-link')!;
    fireEvent.click(ownerButton);
    expect(openClientDrawer).toHaveBeenCalledWith(CLIENT_ID);
  });

  it('renders MSP owner with MSP chip and never displays raw UUIDs', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout({
      ownership: 'msp',
      client_id: MSP_CLIENT_ID,
      client: { client_id: MSP_CLIENT_ID, client_name: 'Nine Minds MSP' },
      owner: { kind: 'msp', client_id: MSP_CLIENT_ID, name: 'Nine Minds MSP' },
    });

    const ownerRow = document.getElementById('asset-bento-owner')!;
    expect(within(ownerRow).getByText('Nine Minds MSP')).toBeInTheDocument();
    expect(within(ownerRow).getByText('MSP')).toBeInTheDocument();
    expect(ownerRow.textContent).not.toContain(MSP_CLIENT_ID);
  });

  it('renders open in_office custody location + bin with an In custody chip', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout({
      physical_location: {
        source: 'custody',
        custody_id: CUSTODY_ID,
        custody_state: 'in_office',
        stock_location_id: STOCK_LOC_ID,
        stock_location_name: 'Main Office',
        bin: 'Shelf B3',
        location_id: null,
        location_name: null,
        label: 'Main Office / Shelf B3',
      },
    });

    const physicalRow = document.getElementById('asset-bento-physical-location')!;
    expect(within(physicalRow).getByText('Main Office / Shelf B3')).toBeInTheDocument();
    expect(within(physicalRow).getByText('In custody')).toBeInTheDocument();
    expect(physicalRow.textContent).not.toContain('Austin HQ');
    expect(physicalRow.textContent).not.toContain(STOCK_LOC_ID);
  });

  it('renders open with_vendor custody state with With vendor and In custody chip', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout({
      physical_location: {
        source: 'custody',
        custody_id: CUSTODY_ID,
        custody_state: 'with_vendor',
        stock_location_id: null,
        stock_location_name: null,
        bin: null,
        location_id: null,
        location_name: null,
        label: 'With vendor',
      },
    });

    const physicalRow = document.getElementById('asset-bento-physical-location')!;
    expect(within(physicalRow).getByText('With vendor')).toBeInTheDocument();
    expect(within(physicalRow).getByText('In custody')).toBeInTheDocument();
    expect(physicalRow.textContent).not.toContain('Austin HQ');
  });

  it('falls back to asset.location when physical_location is absent and renders dash when null', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout({ physical_location: undefined, location: 'Legacy Closet' });

    expect(within(document.getElementById('asset-bento-physical-location')!).getByText('Legacy Closet')).toBeInTheDocument();

    cleanup();
    renderLayout({ physical_location: null, location: undefined });
    expect(within(document.getElementById('asset-bento-physical-location')!).getByText('—')).toBeInTheDocument();
  });

  it('mounts the license seats card independent of the asset-checkout flag (S19 / F049)', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
    renderLayout();

    expect(screen.getByTestId('asset-license-seats-card')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-checkouts-panel')).not.toBeInTheDocument();
  });
});
