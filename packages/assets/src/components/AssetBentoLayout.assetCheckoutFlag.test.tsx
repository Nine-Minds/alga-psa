/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUseFeatureFlag = vi.fn();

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
vi.mock('@alga-psa/ui', () => ({ useClientDrawer: () => null }));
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
  AssetHolderRow: () => <div data-testid="asset-holder-row" />,
}));
vi.mock('./checkouts/AssetCheckoutsPanel', () => ({
  AssetCheckoutsPanel: () => <div data-testid="asset-checkouts-panel" />,
}));
vi.mock('./licenses/AssetLicenseSeatsCard', () => ({
  AssetLicenseSeatsCard: () => <div data-testid="asset-license-seats-card" />,
}));
vi.mock('./AssetSignedInUserRow', () => ({ AssetSignedInUserRow: () => null }));
vi.mock('./groups/AssetGroupDrawer', () => ({ AssetGroupDrawer: () => null }));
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

const asset: any = {
  asset_id: 'a-flag-1',
  asset_tag: 'AST-FLAG-1',
  name: 'Flag Test Laptop',
  asset_type: 'workstation',
  status: 'active',
  client_id: 'c-1',
  tenant: 't-1',
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
};

function renderLayout() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <AssetSurfaceAccessProvider>
        <AssetBentoLayout
          asset={asset}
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

describe('AssetBentoLayout asset-checkout feature flag gating (F088 / T039)', () => {
  beforeEach(() => {
    mockUseFeatureFlag.mockReset();
  });

  afterEach(cleanup);

  it('renders existing AssetAssigneeRow and omits checkout surfaces when asset-checkout is off', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
    renderLayout();

    expect(mockUseFeatureFlag).toHaveBeenCalledWith('asset-checkout', { defaultValue: false });
    expect(screen.getByTestId('asset-assignee-row')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-holder-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('asset-checkouts-panel')).not.toBeInTheDocument();
  });

  it('treats loading as off to avoid flickering unfinished UI', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: true, error: null, resolved: false });
    renderLayout();

    expect(screen.getByTestId('asset-assignee-row')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-holder-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('asset-checkouts-panel')).not.toBeInTheDocument();
  });

  it('renders AssetHolderRow and AssetCheckoutsPanel and hides AssetAssigneeRow when asset-checkout is on', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    renderLayout();

    expect(screen.getByTestId('asset-holder-row')).toBeInTheDocument();
    expect(screen.getByTestId('asset-checkouts-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-assignee-row')).not.toBeInTheDocument();
  });

  it('mounts the license seats card independent of the asset-checkout flag (S19 / F049)', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
    renderLayout();

    expect(screen.getByTestId('asset-license-seats-card')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-checkouts-panel')).not.toBeInTheDocument();
  });
});
