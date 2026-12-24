/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

/**
 * Assets list filter preservation: the list mirrors its state into the URL through one
 * history writer, seeds from the server-parsed state, and opens records with returnFilters.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import AssetDashboardClient from './AssetDashboardClient';
import type { AssetListResponse, AssetQueryParams } from '@alga-psa/types';

const mockListAssets = vi.fn();
const mockGetClientMaintenanceSummaries = vi.fn();
const mockGetAssetTypes = vi.fn();
const mockGetAssetCountsByType = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
const mockBulkCheckOut = vi.fn();
const mockBulkCheckIn = vi.fn();
const mockUseFeatureFlag = vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true }));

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
  getAssetTypes: (...args: unknown[]) => mockGetAssetTypes(...args),
}));

vi.mock('../actions/assetStatusActions', () => ({
  listAssetStatuses: vi.fn(async () => [
    { tenant: 't', status_id: 'st-active', slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0, created_at: '', updated_at: '' },
    { tenant: 't', status_id: 'st-inactive', slug: 'inactive', label: 'Inactive', kind: 'undeployable', is_builtin: true, is_active: true, display_order: 1, created_at: '', updated_at: '' },
  ]),
}));

vi.mock('../actions/assetStatisticsActions', () => ({
  getAssetCountsByType: (...args: unknown[]) => mockGetAssetCountsByType(...args),
}));

vi.mock('../context/AssetCrossFeatureContext', () => ({
  useAssetCrossFeature: () => ({ renderQuickAddTicket: () => null }),
}));

// Named views have their own tests; here they only need to stay out of the way
// (the real hook reaches the server actions and the auth stack).
const mockUseListViews = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ isLoading: false, views: [] })));
vi.mock('@alga-psa/list-views/hooks', () => ({
  useListViews: (...args: unknown[]) => mockUseListViews(...args),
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
  useTranslation: () => stableTranslation,
}));

vi.mock('react-hot-toast', () => ({
  toast: { success: (...args: unknown[]) => mockToastSuccess(...args), error: (...args: unknown[]) => mockToastError(...args) },
}));

vi.mock('@alga-psa/ui', () => ({
  useClientDrawer: () => null,
  useContactDrawer: () => null,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('../actions/assetCheckoutActions', () => ({
  bulkCheckOutAssets: (...args: unknown[]) => mockBulkCheckOut(...args),
  bulkCheckInAssets: (...args: unknown[]) => mockBulkCheckIn(...args),
  checkOutAsset: vi.fn(),
  checkInAsset: vi.fn(),
  getAssetCheckouts: vi.fn(),
}));
vi.mock('./checkouts/CheckOutDialog', () => ({
  CheckOutDialog: ({ isOpen, onConfirm, clientId }: any) => (isOpen ? (
    <button
      id="mock-bulk-checkout-confirm"
      data-client-id={clientId}
      onClick={() => { void onConfirm({ holder: { kind: 'location', id: 'loc-1' }, expectedCheckinAt: '2026-12-31', note: 'floor 2' }); }}
    >
      confirm check out
    </button>
  ) : null),
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useRangeSelection: ({ selectedIds, onSelectedIdsChange }: any) => ({
    isSelected: (id: string) => selectedIds.has(id),
    handleSelect: (id: string, { selected }: { selected: boolean }) => {
      const next = new Set<string>(selectedIds);
      if (selected) next.add(id); else next.delete(id);
      onSelectedIdsChange(next);
    },
  }),
}));

vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => undefined,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id, 'data-automation-id': id }),
  // The list's composite cells render BentoTile, whose ReflectionContainer is
  // built with this second export of the same module.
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
  Button: ({ children, variant: _v, size: _s, ...props }: any) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, value, onChange, placeholder }: any) => (
    <input id={id} aria-label={id} value={value} onChange={onChange} placeholder={placeholder} />
  ),
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, id, variant }: any) => <span id={id} data-variant={variant}>{children}</span>,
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
  ConfirmationDialog: ({ id, isOpen, message, onConfirm }: any) => (isOpen ? (
    <div id={id}>{message}<button id={`${id}-confirm`} onClick={onConfirm}>confirm</button></div>
  ) : null),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [], onRowClick }: any) => (
    <table id={id}>
      <thead>
        <tr>
          {columns.map((column: any, colIndex: number) => (
            <th key={colIndex} data-column={String(column.dataIndex)} />
          ))}
        </tr>
      </thead>
      <tbody>
        {data.map((record: any, rowIndex: number) => (
          <tr key={record.asset_id ?? rowIndex} data-testid={`row-${record.asset_id}`} onClick={() => onRowClick?.(record)}>
            {columns.map((column: any, colIndex: number) => (
              <td key={colIndex}>
                {column.render
                  ? column.render(record[column.dataIndex], record, rowIndex)
                  : String(record[column.dataIndex] ?? '')}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, id, onSelect }: any) => <div id={id} onClick={(event) => { event.stopPropagation(); onSelect?.(); }}>{children}</div>,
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

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => null,
}));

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

vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({
  ShareActionsMenu: () => null,
}));

vi.mock('@alga-psa/ui/components/PrintableTable', () => ({
  PrintableTable: () => null,
}));

vi.mock('@alga-psa/ui/components/BulkActionBar', () => ({
  BulkActionBar: ({ actions = [], count }: any) => (count > 0 ? (
    <div>
      {actions.map((action: any) => (
        <button key={action.id} id={`bulk-action-${action.id}`} disabled={action.disabled} onClick={action.onClick}>{action.label}</button>
      ))}
    </div>
  ) : null),
}));

vi.mock('@alga-psa/ui/components/IconPicker', () => ({
  getIconComponent: () => (props: any) => <span data-testid="custom-type-icon" {...props} />,
}));


import type { AssetListUrlState } from '../lib/assetListUrlState';
import { DEFAULT_ASSET_LIST_URL_STATE, parseAssetListFilters } from '../lib/assetListUrlState';

const CLIENT = '7e57a55e-0000-4000-8000-000000000001';
function asset(id: string, name: string) {
  return {
    asset_id: id, asset_type: 'workstation', client_id: CLIENT, asset_tag: `tag-${id}`, name, status: 'active',
    created_at: '2026-06-12T00:00:00Z', updated_at: '2026-06-12T00:00:00Z', tenant: 'tenant-1',
  } as any;
}
const rows = [asset('a1', 'Laptop A'), asset('a2', 'Dock B')];
const response = (): AssetListResponse => ({ assets: rows, total: rows.length, page: 1, limit: 10, asset_type_counts: { workstation: 2 } });

const filteredState: AssetListUrlState = {
  ...DEFAULT_ASSET_LIST_URL_STATE,
  statuses: ['active'],
  clientIds: ['7e57a55e-0000-4000-8000-000000000001'],
  types: ['workstation', 'server'],
  page: 2,
};

let replaceState: ReturnType<typeof vi.spyOn>;
const assign = vi.fn();
const originalLocation = window.location;

function setUrl(path: string) {
  window.history.pushState(null, '', path);
}

async function renderDashboard(props: Partial<React.ComponentProps<typeof AssetDashboardClient>> = {}) {
  render(<AssetDashboardClient initialAssets={response()} {...props} />);
  await screen.findByTestId('row-a1');
}

describe('AssetDashboardClient list URL state', () => {
  beforeEach(() => {
    mockListAssets.mockReset();
    mockListAssets.mockImplementation(async (params: AssetQueryParams) => ({
      assets: rows, total: rows.length, page: params?.page ?? 1, limit: params?.limit ?? 10, asset_type_counts: { workstation: 2 },
    }));
    mockGetClientMaintenanceSummaries.mockReset();
    mockGetClientMaintenanceSummaries.mockResolvedValue({});
    mockGetAssetTypes.mockReset();
    mockGetAssetTypes.mockResolvedValue([]);
    mockGetAssetCountsByType.mockReset();
    mockGetAssetCountsByType.mockResolvedValue({ workstation: 2 });
    mockUseListViews.mockClear();
    mockUseFeatureFlag.mockImplementation(() => ({ enabled: false, loading: false, error: null, resolved: true }));
    assign.mockReset();
    setUrl('/msp/assets');
    replaceState = vi.spyOn(window.history, 'replaceState');
    // jsdom's location.assign is not configurable; swap in a proxy that records assigns.
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new Proxy({} as Location, {
        get(_target, prop) {
          if (prop === 'assign') return assign;
          const value = Reflect.get(originalLocation, prop, originalLocation);
          return typeof value === 'function' ? value.bind(originalLocation) : value;
        },
      }),
    });
  });

  afterEach(() => {
    cleanup();
    replaceState.mockRestore();
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('seeds from initialListState and skips the duplicate mount fetch', async () => {
    setUrl('/msp/assets?status=active&type=workstation%2Cserver&client=7e57a55e-0000-4000-8000-000000000001&page=2');
    await renderDashboard({ initialListState: filteredState });
    await act(async () => { await Promise.resolve(); });
    expect(mockListAssets).not.toHaveBeenCalled();
    // URL already equals the encoded state: nothing to write on mount.
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('without initialListState it still fetches on mount (legacy mounts)', async () => {
    await renderDashboard();
    await waitFor(() => expect(mockListAssets).toHaveBeenCalledTimes(1));
  });

  it('a filter change writes one replaceState URL with the value and preserves ?view=', async () => {
    setUrl('/msp/assets?view=view-1');
    await renderDashboard({ initialListState: DEFAULT_ASSET_LIST_URL_STATE });
    const select = screen.getByLabelText('ownership-filter-select') as HTMLSelectElement;
    await act(async () => { fireEvent.change(select, { target: { value: 'msp' } }); });
    await waitFor(() => expect(replaceState).toHaveBeenCalled());
    const written = replaceState.mock.calls.map((call: unknown[]) => String(call[2]));
    expect(written).toHaveLength(1);
    const url = new URL(written[0], 'http://localhost');
    expect(url.pathname).toBe('/msp/assets');
    expect(url.searchParams.get('ownership')).toBe('msp');
    expect(url.searchParams.get('view')).toBe('view-1');
    await waitFor(() => expect(mockListAssets).toHaveBeenCalled());
    expect((mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams).ownership).toBe('msp');
  });

  it('hands useListViews ownsUrl and an explicit-state flag taken from the seeded URL state', async () => {
    await renderDashboard({ initialListState: filteredState });
    const opts = mockUseListViews.mock.calls.at(-1)?.[0] as any;
    expect(opts.ownsUrl).toBe(true);
    expect(opts.urlHasExplicitState).toBe(true);

    cleanup();
    mockUseListViews.mockClear();
    await renderDashboard({ initialListState: DEFAULT_ASSET_LIST_URL_STATE });
    expect((mockUseListViews.mock.calls.at(-1)?.[0] as any).urlHasExplicitState).toBe(false);
  });

  it('a view apply writes the filters and ?view= in a single history write', async () => {
    await renderDashboard({ initialListState: DEFAULT_ASSET_LIST_URL_STATE });
    const opts = mockUseListViews.mock.calls.at(-1)?.[0] as any;
    replaceState.mockClear();
    await act(async () => {
      opts.onApply(
        {
          filters: { statuses: ['active'], types: [], clientIds: ['7e57a55e-0000-4000-8000-000000000001'], agentStatuses: [], rmmManaged: [] },
          sort: { by: 'name', direction: 'asc' },
          pageSize: 25,
          columnSizing: undefined,
          columnVisibility: {},
          columnOrder: [],
        },
        { viewId: 'view-9' },
      );
    });
    await act(async () => { await Promise.resolve(); });
    const written = replaceState.mock.calls.map((call: unknown[]) => String(call[2]));
    expect(written).toHaveLength(1);
    const url = new URL(written[0], 'http://localhost');
    expect(url.searchParams.get('view')).toBe('view-9');
    expect(url.searchParams.get('status')).toBe('active');
    expect(url.searchParams.get('client')).toBe('7e57a55e-0000-4000-8000-000000000001');
    expect(url.searchParams.get('sortBy')).toBe('name');
    expect(url.searchParams.get('pageSize')).toBe('25');
  });

  it('row click and the row menu open the record with returnFilters encoded once', async () => {
    setUrl('/msp/assets?status=active&client=7e57a55e-0000-4000-8000-000000000001');
    await renderDashboard({
      initialListState: { ...DEFAULT_ASSET_LIST_URL_STATE, statuses: ['active'], clientIds: ['7e57a55e-0000-4000-8000-000000000001'] },
    });
    const expected = `returnFilters=${encodeURIComponent('status=active&client=7e57a55e-0000-4000-8000-000000000001')}`;

    await act(async () => { fireEvent.click(screen.getByTestId('row-a1')); });
    expect(assign).toHaveBeenLastCalledWith(`/msp/assets/a1?${expected}`);

    await act(async () => { fireEvent.click(document.getElementById('view-asset-a2')!); });
    expect(assign).toHaveBeenLastCalledWith(`/msp/assets/a2?${expected}`);

    await act(async () => { fireEvent.click(document.getElementById('edit-asset-a2')!); });
    expect(assign).toHaveBeenLastCalledWith(`/msp/assets/a2/edit?${expected}`);
  });

  it('ctrl-click on the asset name opens a new tab with returnFilters', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    await renderDashboard({ initialListState: { ...DEFAULT_ASSET_LIST_URL_STATE, statuses: ['active'] } });
    const nameButton = within(screen.getByTestId('row-a1')).getByText('Laptop A');
    await act(async () => { fireEvent.click(nameButton, { ctrlKey: true }); });
    expect(open).toHaveBeenCalledWith(
      `/msp/assets/a1?returnFilters=${encodeURIComponent('status=active')}`,
      '_blank',
      'noopener,noreferrer',
    );
    open.mockRestore();
  });

  it('popstate re-applies the URL state and fetches it, keeping the restored page', async () => {
    await renderDashboard({ initialListState: DEFAULT_ASSET_LIST_URL_STATE });
    mockListAssets.mockClear();
    setUrl('/msp/assets?status=inactive&page=3');
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
    await waitFor(() => expect(mockListAssets).toHaveBeenCalled());
    const params = mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams;
    expect(params.status).toBe('inactive');
    expect(params.page).toBe(3);
    expect(parseAssetListFilters(window.location.search).page).toBe(3);
  });
});
