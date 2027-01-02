/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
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
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
vi.mock('@alga-psa/ui', () => ({ useClientDrawer: () => null }));
vi.mock('@alga-psa/ui/components', () => ({
  ContentCardVariantProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/Drawer', () => ({ default: () => null }));
vi.mock('./shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({ statuses: [] }),
}));
vi.mock('./AssetAssigneeRow', () => ({ AssetAssigneeRow: () => null }));
vi.mock('./checkouts/AssetHolderRow', () => ({ AssetHolderRow: () => null }));
vi.mock('./checkouts/AssetCheckoutsPanel', () => ({ AssetCheckoutsPanel: () => null }));
vi.mock('./custody/AssetCustodyTimelinePanel', () => ({ AssetCustodyTimelinePanel: () => null }));
vi.mock('./licenses/AssetLicenseSeatsCard', () => ({ AssetLicenseSeatsCard: () => null }));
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

const ASSET_UUID = '11111111-2222-4333-8444-555555555555';

function makeAsset(overrides: Record<string, unknown> = {}): any {
  return {
    asset_id: ASSET_UUID,
    asset_tag: 'AST-001',
    name: 'Laptop-01',
    asset_type: 'workstation',
    status: 'active',
    client_id: 'c1',
    tenant: 't1',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    ...overrides,
  };
}

function renderLayout(layoutAsset: any) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <AssetSurfaceAccessProvider>
        <AssetBentoLayout
          asset={layoutAsset}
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

describe('AssetBentoLayout import source display (F106)', () => {
  afterEach(cleanup);

  it('omits the import source row when the asset has no import mappings', () => {
    renderLayout(makeAsset({ import_sources: [] }));
    const identity = document.getElementById('asset-bento-identity');
    expect(identity).not.toBeNull();
    expect(document.getElementById('asset-bento-import-source')).toBeNull();
  });

  it('renders the source system and monospace source ID without exposing the Alga UUID', () => {
    renderLayout(
      makeAsset({
        import_sources: [
          {
            source_system: 'snipe-it',
            source_system_label: 'Snipe-IT',
            source_id: 'SNIPE-1042',
            namespace: 'snipe-it:hq',
          },
        ],
      })
    );

    const row = document.getElementById('asset-bento-import-source');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Imported from');
    expect(row?.textContent).toContain('Snipe-IT');
    expect(row?.textContent).toContain('SNIPE-1042');
    expect(row?.querySelector('.font-identifier')?.textContent).toBe('SNIPE-1042');
    expect(row?.textContent).not.toContain(ASSET_UUID);
  });

  it('renders multiple import mappings deterministically without exposing the Alga UUID', () => {
    renderLayout(
      makeAsset({
        import_sources: [
          {
            source_system: 'snipe-it',
            source_id: 'SNIPE-1042',
            namespace: 'snipe-it:hq',
          },
          {
            source_system: 'connectwise-psa',
            source_id: 'CW-889',
            namespace: 'connectwise-psa:main',
          },
        ],
      })
    );

    const row = document.getElementById('asset-bento-import-source');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Snipe-IT');
    expect(row?.textContent).toContain('SNIPE-1042');
    expect(row?.textContent).toContain('ConnectWise PSA');
    expect(row?.textContent).toContain('CW-889');
    expect(row?.textContent).not.toContain(ASSET_UUID);
  });
});

describe('AssetBentoLayout last check-in', () => {
  afterEach(cleanup);

  const networkDevice = { asset_type: 'network_device', rmm_provider: 'unifi', rmm_device_id: 'switch-1' };

  it('shows the last sighting of a network device, which has no cached vitals', () => {
    renderLayout(makeAsset({ ...networkDevice, last_seen_at: new Date(Date.now() - 5 * 60_000).toISOString() }));
    const vitals = document.getElementById('asset-bento-vitals');
    expect(vitals?.textContent).toContain('Checked in');
    expect(vitals?.textContent).not.toContain('Never checked in');
  });

  it('says never checked in when the device has no sighting', () => {
    renderLayout(makeAsset(networkDevice));
    expect(document.getElementById('asset-bento-vitals')?.textContent).toContain('Never checked in');
  });
});
