/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
    t: (k: string, o?: any) =>
      String(o?.defaultValue ?? k).replace('{{count}}', String(o?.count ?? '')),
  }),
}));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
vi.mock('@alga-psa/ui', () => ({ useClientDrawer: () => null }));
vi.mock('@alga-psa/ui/components', () => ({
  ContentCardVariantProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
}));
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
vi.mock('./tabs/SoftwareInventoryTab', () => ({ SoftwareInventoryTab: () => <div>software view</div> }));
vi.mock('./tabs/MaintenanceSchedulesTab', () => ({ MaintenanceSchedulesTab: () => null }));
vi.mock('./tabs/RelatedAssetsTab', () => ({ RelatedAssetsTab: () => null }));
vi.mock('./tabs/DocumentsPasswordsTab', () => ({ DocumentsPasswordsTab: () => null }));
vi.mock('./tabs/ServiceHistoryTab', () => ({ ServiceHistoryTab: () => null }));
vi.mock('./AssetInventoryProvenance', () => ({ AssetInventoryProvenanceSection: () => null }));
vi.mock('./custody/CustodyCard', () => ({
  CustodyCard: ({ id, assetId }: { id: string; assetId: string }) => (
    <div id={id} data-asset-id={assetId} />
  ),
}));

vi.mock('./warranty/WarrantyCard', () => ({
  WarrantyCard: ({ id, assetId }: { id: string; assetId: string }) => <div id={id} data-asset-id={assetId} />,
}));

import { AssetBentoLayout } from './AssetBentoLayout';

// jsdom has neither; the open list measures itself and scrolls to its selection.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = vi.fn();

const asset: any = { asset_id: 'a1', name: 'Server-1', asset_type: 'server', server: {} };

describe('AssetBentoLayout focus drawer in a phone window', () => {
  afterEach(cleanup);

  it('gives a select above the view in place of the list beside it', async () => {
    const onFocusChange = vi.fn();
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <AssetBentoLayout
          asset={asset}
          metrics={undefined}
          rmmData={null}
          assetFacts={undefined}
          focusView="software"
          onFocusChange={onFocusChange}
        />
      </SWRConfig>
    );
    expect(await screen.findByText('software view')).toBeInTheDocument();

    const rail = document.getElementById('asset-bento-focus-rail')!;
    expect(rail).toHaveClass('hidden', 'sm:block');
    const select = document.getElementById('asset-bento-focus-view-select')!;
    expect(select).toHaveTextContent('Software');
    expect(select.closest('.sm\\:hidden')).not.toBeNull();

    fireEvent.click(select);
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.map((option) => option.textContent))
      .toEqual(within(rail).getAllByRole('button').map((button) => button.textContent));

    fireEvent.click(options.find((option) => option.textContent === 'Maintenance')!);
    expect(onFocusChange).toHaveBeenCalledWith('maintenance');
  });
});
