/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

/**
 * S36 / F022-F023: the asset list behind `asset-checkout`.
 * Flag off: Assigned to + bulk Assign, no Held by / Due / Check out. Flag on: Held by (every holder kind, effective
 * contact for asset holders), Due with an Overdue mark, the three server-side filters, and bulk Check out / Check in
 * through the engine with partial-failure reporting.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import AssetDashboardClient from './AssetDashboardClient';
import type { AssetListResponse, AssetQueryParams } from '@alga-psa/types';
import type { ListColumnsController } from '@alga-psa/list-views/hooks';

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
vi.mock('@alga-psa/list-views/actions/listViewActions', () => ({}));
vi.mock('@alga-psa/list-views/hooks', async (original) => ({
  ...(await original<object>()),
  useListViews: () => ({ isLoading: false, views: [] }),
  useOpenedListViews: () => ({ address: new URLSearchParams(window.location.search), hasFilters: false }),
}));
const menu = vi.hoisted(() => ({}) as { columns: ListColumnsController });
vi.mock('@alga-psa/list-views/components', () => ({
  ListViewMenu: ({ columns }: { columns: ListColumnsController }) => {
    menu.columns = columns;
    return null;
  },
}));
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
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ id, isOpen, message, onConfirm }: any) => (isOpen ? (
    <div id={id}>{message}<button id={`${id}-confirm`} onClick={onConfirm}>confirm</button></div>
  ) : null),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [] }: any) => (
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
          <tr key={record.asset_id ?? rowIndex} data-testid={`row-${record.asset_id}`}>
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


const CLIENT = 'client-1';

function asset(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    asset_id: id,
    asset_type: 'workstation',
    client_id: CLIENT,
    asset_tag: `tag-${id}`,
    name,
    status: 'active',
    created_at: '2026-06-12T00:00:00Z',
    updated_at: '2026-06-12T00:00:00Z',
    tenant: 'tenant-1',
    ...extra,
  } as any;
}

const allAssets = [
  asset('a1', 'Laptop A', { holder_kind: 'contact', holder_id: 'c1', holder_name: 'Jane Doe', contact_name: 'Jane Doe',
    open_checkout: { checkout_id: 'co1', expected_checkin_at: '2026-01-05T00:00:00.000Z', is_overdue: true, acceptance_state: 'pending' } }),
  asset('a2', 'Dock B', { holder_kind: 'asset', holder_id: 'a1', holder_name: 'Laptop A', contact_name: 'Jane Doe',
    open_checkout: { checkout_id: 'co2', expected_checkin_at: '2099-01-05T00:00:00.000Z', is_overdue: false, acceptance_state: 'not_required' } }),
  asset('a3', 'Spare C', { holder_kind: 'location', holder_id: 'l1', holder_name: 'Server Room', holder_client_id: CLIENT,
    open_checkout: { checkout_id: 'co3', expected_checkin_at: null, is_overdue: false, acceptance_state: 'not_required' } }),
  asset('a4', 'Tech D', { holder_kind: 'user', holder_id: 'u1', holder_name: 'Tess Tech',
    open_checkout: { checkout_id: 'co4', expected_checkin_at: null, is_overdue: false, acceptance_state: 'not_required' } }),
  asset('a5', 'Shared E', { holder_kind: 'client', holder_id: CLIENT, holder_name: 'Acme Corp',
    open_checkout: { checkout_id: 'co5', expected_checkin_at: null, is_overdue: false, acceptance_state: 'not_required' } }),
  asset('a6', 'Free F', { contact_name: null }),
];

function initialAssets(): AssetListResponse {
  return { assets: allAssets, total: allAssets.length, page: 1, limit: 10, asset_type_counts: { workstation: 6 } };
}

function setFlag(enabled: boolean) {
  mockUseFeatureFlag.mockImplementation(() => ({ enabled, loading: false, error: null, resolved: true }));
}

async function renderDashboard() {
  render(<AssetDashboardClient initialAssets={initialAssets()} />);
  await waitFor(() => expect(mockListAssets).toHaveBeenCalled());
  await screen.findByTestId('row-a1');
}

async function selectRows(...ids: string[]) {
  for (const id of ids) {
    const cell = screen.getByTestId(`row-${id}`).querySelector('td div') as HTMLElement;
    await act(async () => { fireEvent.click(cell); });
  }
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AssetDashboardClient asset-checkout flag (S36)', () => {
  beforeEach(() => {
    mockListAssets.mockReset();
    mockListAssets.mockImplementation(async (params: AssetQueryParams) => ({
      assets: allAssets, total: allAssets.length, page: params?.page ?? 1, limit: params?.limit ?? 10, asset_type_counts: { workstation: 6 },
    }));
    mockGetClientMaintenanceSummaries.mockReset();
    mockGetClientMaintenanceSummaries.mockResolvedValue({});
    mockGetAssetTypes.mockReset();
    mockGetAssetTypes.mockResolvedValue([]);
    mockGetAssetCountsByType.mockReset();
    mockGetAssetCountsByType.mockResolvedValue({ workstation: 6 });
    mockToastSuccess.mockReset();
    mockToastError.mockReset();
    mockBulkCheckOut.mockReset();
    mockBulkCheckIn.mockReset();
    setFlag(false);
  });

  afterEach(() => cleanup());

  it('flag off: keeps Assigned to and bulk Assign, with no Held by, Due, filters or Check out', async () => {
    await renderDashboard();
    // Assigned to is a choice, not a default column; Held by and Due are not offered.
    expect(menu.columns.value.columnVisibility).toMatchObject({ contact_name: false });
    expect(menu.columns.value.columnVisibility).not.toHaveProperty('held_by');
    expect(menu.columns.value.columnVisibility).not.toHaveProperty('due');
    expect(screen.queryByText('Held by')).not.toBeInTheDocument();
    expect(document.getElementById('assets-filter-holder-kind')).toBeNull();
    expect(document.getElementById('assets-filter-overdue')).toBeNull();
    expect(document.getElementById('assets-filter-acceptance')).toBeNull();

    await selectRows('a1');
    expect(document.getElementById('bulk-action-assign')).not.toBeNull();
    expect(document.getElementById('bulk-action-check-out')).toBeNull();
    expect(document.getElementById('bulk-action-check-in')).toBeNull();

    const params = mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams;
    expect(params.holder_kind).toBeUndefined();
    expect(params.checkout_overdue).toBeUndefined();
    expect(params.checkout_acceptance_state).toBeUndefined();
  });

  it('flag on: Held by shows every holder kind, the effective contact for an asset holder, and no raw ids', async () => {
    setFlag(true);
    await renderDashboard();

    expect(menu.columns.value.columnVisibility).not.toHaveProperty('contact_name');
    expect(menu.columns.value.columnVisibility).toMatchObject({ held_by: true, due: true });

    const kindOf = (id: string) => screen.getByTestId(`asset-held-by-${id}`).querySelector('[data-holder-kind]')?.getAttribute('data-holder-kind');
    expect(kindOf('a1')).toBe('contact');
    expect(kindOf('a2')).toBe('asset');
    expect(kindOf('a3')).toBe('location');
    expect(kindOf('a4')).toBe('user');
    expect(kindOf('a5')).toBe('client');
    expect(screen.getByTestId('asset-held-by-a1')).toHaveTextContent('Jane Doe');
    expect(screen.getByTestId('asset-held-by-a2')).toHaveTextContent('Laptop A');
    expect(screen.getByTestId('asset-held-by-a2')).toHaveTextContent('Effective contact: Jane Doe');
    expect(screen.getByTestId('asset-held-by-a3')).toHaveTextContent('Server Room');
    expect(screen.getByTestId('asset-held-by-a1')).toHaveTextContent('Acceptance pending');
    expect(document.body.textContent ?? '').not.toMatch(UUID_REGEX);
  });

  it('flag on: Due shows the expected check-in and marks only the overdue row', async () => {
    setFlag(true);
    await renderDashboard();

    expect(screen.getByTestId('asset-due-a1')).toHaveTextContent('Overdue');
    expect(document.getElementById('asset-overdue-badge-a1')).not.toBeNull();
    expect(screen.getByTestId('asset-due-a2')).not.toHaveTextContent('Overdue');
    expect(document.getElementById('asset-overdue-badge-a2')).toBeNull();
    // No expected date: no Due cell content to mark.
    expect(screen.queryByTestId('asset-due-a3')).not.toBeInTheDocument();
  });

  it('flag on: Held by and Due sit right after Client so the table auto-fit keeps them ahead of Location', async () => {
    setFlag(true);
    await renderDashboard();

    // DataTable hides columns from the end of the order when space runs out; before Actions, Due was the first to go.
    const order = Array.from(document.querySelectorAll('th[data-column]')).map((th) => th.getAttribute('data-column'));
    const client = order.indexOf('client_name');
    expect(client).toBeGreaterThan(-1);
    expect(order.slice(client + 1, client + 3)).toEqual(['held_by', 'due']);
    expect(order.indexOf('location')).toBeGreaterThan(order.indexOf('due'));
    expect(order).not.toContain('contact_name');
  });

  it('flag on: the holder kind, overdue and acceptance filters are sent to listAssets', async () => {
    setFlag(true);
    await renderDashboard();

    await act(async () => { fireEvent.change(screen.getByLabelText('assets-filter-holder-kind'), { target: { value: 'location' } }); });
    await waitFor(() => expect((mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams).holder_kind).toBe('location'));

    await act(async () => { fireEvent.click(document.getElementById('assets-filter-overdue')!); });
    await waitFor(() => expect((mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams).checkout_overdue).toBe(true));

    await act(async () => { fireEvent.change(screen.getByLabelText('assets-filter-acceptance'), { target: { value: 'pending' } }); });
    await waitFor(() => expect((mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams).checkout_acceptance_state).toBe('pending'));

    const last = mockListAssets.mock.calls.at(-1)?.[0] as AssetQueryParams;
    expect(last).toMatchObject({ holder_kind: 'location', checkout_overdue: true, checkout_acceptance_state: 'pending', page: 1 });
  });

  it('flag on: bulk Check out replaces Assign and checks every selected asset out to the chosen holder', async () => {
    setFlag(true);
    mockBulkCheckOut.mockResolvedValue({ total: 2, succeeded: 2, failed: 0, skipped: 0, results: [
      { asset_id: 'a1', success: true }, { asset_id: 'a6', success: true },
    ] });
    await renderDashboard();
    await selectRows('a1', 'a6');

    expect(document.getElementById('bulk-action-assign')).toBeNull();
    await act(async () => { fireEvent.click(document.getElementById('bulk-action-check-out') as HTMLElement); });
    const confirm = document.getElementById('mock-bulk-checkout-confirm') as HTMLElement;
    expect(confirm.getAttribute('data-client-id')).toBe(CLIENT);
    await act(async () => { fireEvent.click(confirm); });

    await waitFor(() => expect(mockBulkCheckOut).toHaveBeenCalledTimes(1));
    const [ids, holder, options] = mockBulkCheckOut.mock.calls[0];
    expect([...ids].sort()).toEqual(['a1', 'a6']);
    expect(holder).toEqual({ kind: 'location', id: 'loc-1' });
    expect(options).toMatchObject({ expectedCheckinAt: '2026-12-31', note: 'floor 2', source: 'manual' });
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Check out completed for 2 asset(s).'));
  });

  it('flag on: bulk Check out reports a partial failure and keeps the failed asset selected', async () => {
    setFlag(true);
    mockBulkCheckOut.mockResolvedValue({ total: 2, succeeded: 1, failed: 1, skipped: 0, results: [
      { asset_id: 'a1', success: false, error: 'already checked out' }, { asset_id: 'a6', success: true },
    ] });
    await renderDashboard();
    await selectRows('a1', 'a6');
    await act(async () => { fireEvent.click(document.getElementById('bulk-action-check-out') as HTMLElement); });
    await act(async () => { fireEvent.click(document.getElementById('mock-bulk-checkout-confirm') as HTMLElement); });

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Check out completed for 1 asset(s); 1 failed.'));
    // a6 succeeded and is deselected; a1 stays selected, so the bar is still offered.
    expect(document.getElementById('bulk-action-check-in')).not.toBeNull();
  });

  it('flag on: bulk Check in sends the selection to the engine action and reports skipped / failed assets', async () => {
    setFlag(true);
    mockBulkCheckIn.mockResolvedValue({ total: 3, succeeded: 1, failed: 1, skipped: 1, results: [
      { asset_id: 'a1', success: true }, { asset_id: 'a2', success: false, error: 'strict custody' }, { asset_id: 'a6', success: true, skipped: true },
    ] });
    await renderDashboard();
    await selectRows('a1', 'a2', 'a6');
    await act(async () => { fireEvent.click(document.getElementById('bulk-action-check-in') as HTMLElement); });
    await act(async () => { fireEvent.click(document.getElementById('bulk-check-in-confirm-dialog-confirm') as HTMLElement); });

    await waitFor(() => expect(mockBulkCheckIn).toHaveBeenCalledTimes(1));
    expect([...mockBulkCheckIn.mock.calls[0][0]].sort()).toEqual(['a1', 'a2', 'a6']);
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Check in completed for 1 asset(s); 1 failed.'));
  });

  it('flag on: bulk Check in with nothing checked out says so instead of reporting success', async () => {
    setFlag(true);
    mockBulkCheckIn.mockResolvedValue({ total: 1, succeeded: 0, failed: 0, skipped: 1, results: [{ asset_id: 'a6', success: true, skipped: true }] });
    await renderDashboard();
    await selectRows('a6');
    await act(async () => { fireEvent.click(document.getElementById('bulk-action-check-in') as HTMLElement); });
    await act(async () => { fireEvent.click(document.getElementById('bulk-check-in-confirm-dialog-confirm') as HTMLElement); });

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('None of the selected assets are checked out.'));
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });
});
