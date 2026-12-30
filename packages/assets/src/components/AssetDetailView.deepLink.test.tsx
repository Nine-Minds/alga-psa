/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let query = '';
const asset: any = {
  asset_id: 'a1',
  name: 'PC-1',
};

// The Software tab reads asset_software via getAssetSoftware; the server filters by search.
const getAssetSoftware = vi.fn(async ({ search }: { search?: string }) => {
  const all = [
    { software_id: 's1', name: 'Google Chrome', version: '1', publisher: 'Google' },
    { software_id: 's2', name: 'Firefox', version: '2', publisher: 'Mozilla' },
  ];
  const software = all.filter((sw) => !search || sw.name.toLowerCase().includes(search.toLowerCase()));
  return { software, total: software.length, page: 1, limit: 50 };
});
// This case is about reading the drilled-to list: the tab's write probe answers
// no, so the table keeps its read-only columns.
vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
vi.mock('../actions/softwareActions', () => ({
  getAssetSoftware: (p: any) => getAssetSoftware(p),
  canWriteAssetSoftware: async () => ({ can_update: false }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(query),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (k: string, o?: any) => String(o?.defaultValue ?? k) }),
  // The software tab formats install dates through useFormatYmd.
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10) }),
}));
vi.mock('@alga-psa/assets/hooks/useAssetDetail', () => ({
  useAssetDetail: () => ({
    asset, metrics: null, rmmData: null, assetFacts: null, isLoading: false,
    refreshRmmData: vi.fn(), isRefreshing: false, rebootDevice: vi.fn(), isRebooting: false,
  }),
}));
vi.mock('./shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({ statuses: [] }),
}));
vi.mock('./AssetDetailHeader', () => ({ AssetDetailHeader: () => <div /> }));
vi.mock('@alga-psa/ui/components/PrintableDetailHeader', () => ({ PrintableDetailHeader: () => <div /> }));
// The layout resolves focusView -> drawer content; mirror its 'software' entry
// with the real SoftwareInventoryTab so the prefill path is exercised.
vi.mock('./AssetBentoLayout', async () => {
  const { SoftwareInventoryTab } = await import('./tabs/SoftwareInventoryTab');
  return {
    AssetBentoLayout: ({ asset: a, focusView }: any) => (
      <div data-testid="focus">{focusView === 'software' ? <SoftwareInventoryTab asset={a} /> : null}</div>
    ),
  };
});

import { AssetDetailView } from './AssetDetailView';

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AssetDetailView deep link', () => {
  beforeEach(() => { query = ''; });
  afterEach(cleanup);

  it('?tab=software&software=Chrome opens Software with the search prefilled', async () => {
    query = 'tab=software&software=Chrome';
    render(<AssetDetailView assetId="a1" />);
    const input = screen.getByPlaceholderText('Search software...') as HTMLInputElement;
    expect(input.value).toBe('Chrome');
    expect(await screen.findByText('Google Chrome')).toBeInTheDocument();
    expect(getAssetSoftware).toHaveBeenCalledWith(expect.objectContaining({ asset_id: 'a1', search: 'Chrome', page: 1 }));
    expect(screen.queryByText('Firefox')).not.toBeInTheDocument();
  });

  it('leaves the drawer closed without a known ?tab=', () => {
    query = 'tab=bogus';
    render(<AssetDetailView assetId="a1" />);
    expect(screen.queryByPlaceholderText('Search software...')).not.toBeInTheDocument();
  });
});
