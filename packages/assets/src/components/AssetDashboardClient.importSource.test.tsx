/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import AssetDashboardClient from './AssetDashboardClient';
import type { AssetListResponse, AssetQueryParams } from '@alga-psa/types';

const mockListAssets = vi.fn();
const mockGetClientMaintenanceSummaries = vi.fn();

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
// S36: the dashboard imports the checkout actions and dialog; stub them so the server-action graph (next-auth) is not loaded.
vi.mock('../actions/assetCheckoutActions', () => ({
  bulkCheckOutAssets: vi.fn(),
  bulkCheckInAssets: vi.fn(),
}));
vi.mock('./checkouts/CheckOutDialog', () => ({ CheckOutDialog: () => null }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('./custody/CustodyBadge', () => ({ useCustodyBadges: () => new Map(), CustodyBadge: () => null }));
vi.mock('./warranty/RmaBadge', () => ({ useRmaBadges: () => new Map(), RmaBadge: () => null }));
vi.mock('../actions/assetNumberingActions', () => ({
  createMinimalAssetForLabelIntake: vi.fn(),
  completeScannedAssetReservation: vi.fn(),
  findAssetByScannedTag: vi.fn(),
}));
vi.mock('../actions/assetActions', () => ({
  listAssets: (...args: unknown[]) => mockListAssets(...args),
  bulkUpdateAssets: vi.fn(),
  bulkDeleteAssets: vi.fn(),
  getClientMaintenanceSummaries: (...args: unknown[]) => mockGetClientMaintenanceSummaries(...args),
}));
vi.mock('../actions/assetGroupActions', () => ({
  addAssetsToGroup: vi.fn(),
  createAssetGroup: vi.fn(),
  listAssetGroups: vi.fn(async () => []),
  getAssetTicketContactOptions: vi.fn(async () => ({ options: [], preselect: null })),
}));
vi.mock('../actions/assetDrawerActions', () => ({
  loadAssetDetailDrawerData: vi.fn(async () => ({ data: { asset: null } })),
}));
vi.mock('../actions/clientLookupActions', () => ({
  getVendorOptionsForAssets: vi.fn(async () => []),
  getClientLocationsForAssets: vi.fn(async () => []),
  getClientByIdForAssets: vi.fn(async () => null),
}));
vi.mock('../actions/assetTypeRegistryActions', () => ({
  getAssetTypes: vi.fn(async () => []),
}));
vi.mock('../actions/assetStatusActions', () => ({
  listAssetStatuses: vi.fn(async () => []),
}));
vi.mock('../actions/assetStatisticsActions', () => ({
  getAssetCountsByType: vi.fn(async () => ({})),
}));
vi.mock('../context/AssetCrossFeatureContext', () => ({
  useAssetCrossFeature: () => ({ renderQuickAddTicket: () => null }),
}));
vi.mock('@alga-psa/list-views/hooks', () => ({
  useListViews: () => ({ isLoading: false, views: [] }),
  useOpenedListViews: () => ({ address: new URLSearchParams(window.location.search), hasFilters: false }),
}));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewPicker: () => null }));
vi.mock('./QuickAddAsset', () => ({ QuickAddAsset: () => null }));
vi.mock('./AssetCommandPalette', () => ({ AssetCommandPalette: () => null }));
vi.mock('./AssetDetailDrawerClient', () => ({ AssetDetailDrawerClient: () => null }));
vi.mock('./RmmStatusIndicator', () => ({ RmmStatusIndicator: () => null }));
vi.mock('../hooks/useRmmAgentStatusOptions', () => ({
  useFormatRmmAgentStatus: () => (status: string) => status,
  useRmmAgentStatusOptions: () => [],
}));

const stableT = (key: string, options?: Record<string, unknown>) => {
  let text = String(options?.defaultValue ?? key);
  for (const [name, value] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    text = text.replace(`{{${name}}}`, String(value));
  }
  return text;
};
const stableTranslation = { t: stableT };

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
 useTranslation: () => stableTranslation }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui', () => ({ useClientDrawer: () => null }));
vi.mock('@alga-psa/ui/hooks', () => ({
  useRangeSelection: () => ({ isSelected: () => false, handleSelect: vi.fn() }),
}));
vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => vi.fn(),
}));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id, 'data-automation-id': id }),
  withUIReflectionId: (Component: unknown) => Component,
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: any) => <div>{children}</div>,
  useCatalogShortcut: () => undefined,
  usePageCreateShortcut: () => undefined,
  useShortcutScope: () => undefined,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, ...props }: any) => <div {...props}>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, asChild: _asChild, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, value, onChange, placeholder }: any) => (
    <input id={id} aria-label={id} value={value} onChange={onChange} placeholder={placeholder} />
  ),
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onChange, indeterminate: _i, skipRegistration: _s, containerClassName: _c, ...props }: any) => (
    <input type="checkbox" id={id} aria-label={id} checked={Boolean(checked)} onChange={onChange ?? (() => undefined)} {...props} />
  ),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, id }: any) => <div id={id}>{children}</div>,
  DropdownMenuSeparator: () => null,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options = [], value, onValueChange }: any) => (
    <select aria-label={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }),
}));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  createPrintColumnsFromColumnDefinitions: () => [],
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({
    selectedColumnKeys: [],
    selectedColumns: [],
    setSelectedColumnKeys: vi.fn(),
    resetSelectedColumnKeys: vi.fn(),
  }),
}));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({ ShareActionsMenu: () => null }));
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({ PrintableTable: () => null }));
vi.mock('@alga-psa/ui/components/BulkActionBar', () => ({ BulkActionBar: () => null }));
vi.mock('@alga-psa/ui/components/IconPicker', () => ({
  getIconComponent: () => () => null,
}));

const IMPORTED_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const MANUAL_UUID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

const seededAssets: any[] = [
  {
    asset_id: IMPORTED_UUID,
    asset_type: 'workstation',
    client_id: 'c1',
    asset_tag: 'AST-100',
    name: 'Imported Laptop',
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    tenant: 'tenant-1',
    import_sources: [
      {
        source_system: 'snipe-it',
        source_system_label: 'Snipe-IT',
        source_id: 'SNIPE-777',
        namespace: 'snipe-it:hq',
      },
      {
        source_system: 'connectwise-psa',
        source_system_label: 'ConnectWise PSA',
        source_id: 'CW-301',
        namespace: 'connectwise-psa:main',
      },
    ],
  },
  {
    asset_id: MANUAL_UUID,
    asset_type: 'server',
    client_id: 'c1',
    asset_tag: 'AST-101',
    name: 'Manual Server',
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    tenant: 'tenant-1',
    import_sources: [],
  },
];

function initialAssets(): AssetListResponse {
  return {
    assets: seededAssets,
    total: seededAssets.length,
    page: 1,
    limit: 10,
    asset_type_counts: { workstation: 1, server: 1 },
  };
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AssetDashboardClient source ID filtering and column (F106)', () => {
  beforeEach(() => {
    mockListAssets.mockReset();
    mockListAssets.mockImplementation(async (params: AssetQueryParams) => {
      let filtered = seededAssets;
      if (params.source_id) {
        const needle = params.source_id.toLowerCase();
        filtered = filtered.filter((item) =>
          (item.import_sources ?? []).some((src: any) => src.source_id.toLowerCase().includes(needle))
        );
      }
      if (params.search) {
        const needle = params.search.toLowerCase();
        filtered = filtered.filter(
          (item) =>
            item.name.toLowerCase().includes(needle) ||
            (item.import_sources ?? []).some((src: any) => src.source_id.toLowerCase().includes(needle))
        );
      }
      return {
        assets: filtered,
        total: filtered.length,
        page: params.page ?? 1,
        limit: params.limit ?? 10,
        asset_type_counts: { workstation: filtered.filter((a) => a.asset_type === 'workstation').length },
      };
    });
    mockGetClientMaintenanceSummaries.mockReset();
    mockGetClientMaintenanceSummaries.mockResolvedValue({});
  });

  afterEach(cleanup);

  it('sorts and filters from the real table headers without loading maintenance or changing the sort on a filter click', async () => {
    render(<AssetDashboardClient initialAssets={initialAssets()} />);
    await waitFor(() => expect(mockListAssets).toHaveBeenCalled());
    expect(document.getElementById('assets-filter-source-id')).toBeNull();
    fireEvent.click(document.querySelector('#asset-table-header-name button')!);
    await waitFor(() => expect(mockListAssets).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort_by: 'name', sort_direction: 'asc' })));
    fireEvent.click(document.getElementById('assets-filter-name-header-name-trigger')!);
    fireEvent.change(document.getElementById('assets-filter-name-header-name')!, { target: { value: 'Laptop' } });
    await waitFor(() => expect(mockListAssets).toHaveBeenLastCalledWith(
      expect.objectContaining({ column_filters: { name: 'Laptop' }, page: 1, sort_by: 'name', sort_direction: 'asc' })));
    expect(document.getElementById('assets-filter-name-remove')).toBeTruthy();
    expect(mockGetClientMaintenanceSummaries).not.toHaveBeenCalled();
  });

  it('filters by dedicated source ID input, keeps it in the address, and resets cleanly', async () => {
    render(<AssetDashboardClient initialAssets={initialAssets()} />);
    await waitFor(() => expect(mockListAssets).toHaveBeenCalled());
    mockListAssets.mockClear();

    fireEvent.click(document.getElementById('assets-filters-toggle')!);
    const sourceIdInput = document.getElementById('assets-filter-source-id') as HTMLInputElement;
    expect(sourceIdInput).not.toBeNull();
    fireEvent.change(sourceIdInput, { target: { value: 'SNIPE-777' } });

    await waitFor(() => {
      expect(mockListAssets).toHaveBeenLastCalledWith(
        expect.objectContaining({ source_id: 'SNIPE-777' })
      );
    });

    const table = document.querySelector('[data-automation-id="asset-table"]')!;
    await waitFor(() => {
      expect(table.textContent).toContain('Imported Laptop');
      expect(table.textContent).not.toContain('Manual Server');
    });

    expect(window.location.search).toBe('?sourceId=SNIPE-777');
    const resetButton = document.getElementById('assets-reset') as HTMLButtonElement;
    expect(resetButton.disabled).toBe(false);

    await userEvent.click(resetButton);
    await waitFor(() => {
      expect(mockListAssets).toHaveBeenLastCalledWith(
        expect.objectContaining({ source_id: undefined })
      );
      expect(resetButton.disabled).toBe(true);
    });
    expect(sourceIdInput.value).toBe('');
  });

  it('allows toggling the Import source column and displays source IDs without Alga UUIDs', async () => {
    render(<AssetDashboardClient initialAssets={initialAssets()} />);
    await waitFor(() => expect(mockListAssets).toHaveBeenCalled());

    fireEvent.click(document.getElementById('column-chooser-button')!);
    const toggle = document.getElementById('column-checkbox-import_source') as HTMLInputElement;
    expect(toggle).not.toBeNull();
    expect(toggle.checked).toBe(false);

    await userEvent.click(toggle);

    const table = document.querySelector('[data-automation-id="asset-table"]')!;
    await waitFor(() => {
      expect(table.textContent).toContain('Snipe-IT');
      expect(table.textContent).toContain('SNIPE-777');
      expect(table.textContent).toContain('+1 more');
    });
    expect(table.textContent).not.toContain(IMPORTED_UUID);
    expect(table.textContent).not.toContain(MANUAL_UUID);
    expect(screen.getByPlaceholderText('Search by name, tag, serial number, or source ID')).toBeTruthy();
  });
});
