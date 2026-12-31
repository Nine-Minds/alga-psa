/* @vitest-environment jsdom */

/**
 * The list's toolbar and header lookups are loaded by the page's server
 * component now (server/src/app/msp/tickets/page.tsx), one after another on one
 * connection. Given them, the dashboard must make none of those calls on mount —
 * they were five of the fifteen server actions the list used to queue up on
 * open. Given nothing, every one of them must still be fetched here, so every
 * other screen and every test that renders this component is unaffected.
 *
 * The dashboard is a ~3k-line container: children, pickers and the route-state
 * context are inert stubs, while the tag provider and the permission hooks are
 * real — they are what is under test.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import TicketingDashboard from './TicketingDashboard';
import { TicketsRouteProvider } from './TicketsRouteProvider';
import { TagProvider } from '@alga-psa/tags/context';
import type { TicketListViewFilters } from '@alga-psa/list-views';
import type { ListViewsController } from '@alga-psa/list-views/hooks';
import { resolveTicketViewSettings } from '../lib/ticketViewSettings';

const h = vi.hoisted(() => {
  const NullComponent = () => null;
  const autoMock = (overrides: Record<string, unknown> = {}) => () =>
    new Proxy(overrides, {
      has: () => true,
      get(target, key) {
        if (typeof key !== 'string') return undefined;
        if (key === 'then') return undefined;
        if (key in target) return target[key];
        if (key === '__esModule') return true;
        if (key === 'default' || /^[A-Z]/.test(key)) return NullComponent;
        return async () => undefined;
      },
    });
  return { autoMock, NullComponent };
});

/** The lookups under test, each a spy so "never called" is a real assertion. */
const lookups = vi.hoisted(() => ({
  listTicketFilterLocations: vi.fn(async () => []),
  listTicketFilterContactGroups: vi.fn(async () => []),
  getBoardListStats: vi.fn(async () => ({})),
  getBoardIdentities: vi.fn(async () => []),
  canManageTicketViewDefaults: vi.fn(async () => true),
  checkCurrentUserPermissions: vi.fn(async () => []),
  getAllTags: vi.fn(async () => []),
  checkTagPermissions: vi.fn(async () => ({
    canAddExisting: true,
    canCreateNew: true,
    canEditColors: true,
    canEditText: true,
    canDelete: true,
    canDeleteAll: true,
    canDeleteDefinition: true,
    resolverGoverned: false,
  })),
}));

vi.mock('@alga-psa/list-views/components', () => ({
  ListViewMenu: ({ controller }: { controller: { currentSearch: string } }) => <span data-testid="picker-search">{controller.currentSearch}</span>,
}));
vi.mock('../actions/board-actions/boardActions', h.autoMock({
  getBoardListStats: lookups.getBoardListStats,
  getBoardIdentities: lookups.getBoardIdentities,
}));
vi.mock('../actions/clientLookupActions', h.autoMock({
  listTicketFilterLocations: lookups.listTicketFilterLocations,
  listTicketFilterContactGroups: lookups.listTicketFilterContactGroups,
  getAllActiveContacts: async () => [],
}));
vi.mock('../actions/ticketDisplaySettings', h.autoMock({
  canManageTicketViewDefaults: lookups.canManageTicketViewDefaults,
}));
vi.mock('@alga-psa/auth/actions', h.autoMock({
  checkCurrentUserPermissions: lookups.checkCurrentUserPermissions,
}));
vi.mock('@alga-psa/tags/actions', h.autoMock({
  getAllTags: lookups.getAllTags,
  checkTagPermissions: lookups.checkTagPermissions,
  isTagActionError: () => false,
}));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/tickets',
}));
vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
  default: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: any) => {
    let text = String(typeof options === 'string' ? options : options?.defaultValue ?? key);
    for (const [k, v] of Object.entries(typeof options === 'object' && options ? options : {})) {
      text = text.replace(`{{${k}}}`, String(v));
    }
    return text;
  };
  const value = { t };
  const formatters = {
    formatDate: () => '', formatNumber: () => '', formatCurrency: () => '', formatRelativeTime: () => '',
    locale: 'en', dateFormat: 'MM/dd/yyyy',
  };
  return { useTranslation: () => value, useFormatters: () => formatters };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, def?: any) => (typeof def === 'string' ? def : String(def?.defaultValue ?? key)) }),
}));
vi.mock('@alga-psa/ui', () => {
  const drawer = { openDrawer: () => undefined, closeDrawer: () => undefined, replaceDrawer: () => undefined };
  return { useDrawer: () => drawer };
});
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: any) => <div>{children}</div>,
  usePageCreateShortcut: () => undefined,
  useCatalogShortcut: () => undefined,
  useShortcutScope: () => undefined,
}));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id }),
  withUIReflectionId: (c: unknown) => c,
}));
vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await vi.importActual<any>('@alga-psa/ui/hooks/useRangeSelection');
  return { useRangeSelection: actual.useRangeSelection, useCapability: () => ({ enabled: false, admitted: false, resolved: true }) };
});
vi.mock('@alga-psa/ui/components', h.autoMock());
vi.mock('@alga-psa/ui/components/Button', h.autoMock({
  Button: ({ id, onClick, children }: any) => <button id={id} onClick={onClick}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Checkbox', h.autoMock());
vi.mock('@alga-psa/ui/components/DropdownMenu', h.autoMock());
vi.mock('@alga-psa/ui/components/DataTable', h.autoMock());
vi.mock('@alga-psa/ui/components/BulkActionBar', h.autoMock());
vi.mock('@alga-psa/ui/components/SmartSearchResults', h.autoMock());
vi.mock('@alga-psa/ui/components/CustomSelect', h.autoMock());
vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', h.autoMock());
vi.mock('@alga-psa/ui/components/Input', h.autoMock());
vi.mock('@alga-psa/ui/components/Switch', h.autoMock());
vi.mock('@alga-psa/ui/components/Label', h.autoMock());
vi.mock('@alga-psa/ui/components/Badge', h.autoMock());
vi.mock('@alga-psa/ui/components/ClientPicker', h.autoMock());
vi.mock('@alga-psa/ui/components/ContactPicker', h.autoMock());
vi.mock('@alga-psa/ui/components/tags/TagFilter', h.autoMock());
vi.mock('@alga-psa/ui/components/tags', h.autoMock());
vi.mock('@alga-psa/tags/components', h.autoMock());
vi.mock('@alga-psa/ui/components/PrintableTable', h.autoMock());
vi.mock('@alga-psa/ui/components/ShareActionsMenu', h.autoMock());
vi.mock('@alga-psa/ui/components/Dialog', h.autoMock());
vi.mock('@alga-psa/ui/components/Alert', h.autoMock());
vi.mock('@alga-psa/ui/components/Spinner', h.autoMock());
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', h.autoMock());
vi.mock('@alga-psa/ui/components/DatePicker', h.autoMock());
vi.mock('@alga-psa/ui/components/ListToolbar', async (importActual) => {
  const actual = await importActual<any>();
  return {
    ...actual,
    useDebouncedSearchField: (committed: string, onCommit: (value: string) => void) => actual.useDebouncedSearchField(committed, onCommit, 0),
    ListPageHeading: () => null,
    ListToolbarSearchInput: ({ containerClassName: _c, ...props }: any) => <input {...props} />,
  };
});
vi.mock('@alga-psa/teams/actions', h.autoMock());
vi.mock('@alga-psa/user-composition/actions', h.autoMock());
vi.mock('../actions/ticketActions', h.autoMock());
vi.mock('../actions/board-actions/boardTicketStatusActions', h.autoMock());
vi.mock('../actions/optimizedTicketActions', h.autoMock());
vi.mock('./BulkBundleDialog', h.autoMock());
vi.mock('./CategoryPicker', h.autoMock());
vi.mock('./BoardFilterPicker', h.autoMock({ NO_BOARD_VALUE: '__no_board__' }));
vi.mock('./BoardTabStrip', h.autoMock());
vi.mock('./BoardHeader', h.autoMock());
vi.mock('./QuickAddCategory', h.autoMock());
vi.mock('./ticket/TicketNotificationSuppressionControl', h.autoMock());
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => {
  const sel = {
    selectedColumnKeys: [], selectedColumns: [], setSelectedColumnKeys: () => undefined, resetSelectedColumnKeys: () => undefined,
  };
  return {
    createPrintColumnsFromColumnDefinitions: () => [],
    PrintOptionsDialog: () => null,
    usePrintColumnSelection: () => sel,
  };
});
vi.mock('@alga-psa/ui/components/PrintButton', () => {
  const action = { triggerPrint: () => undefined, isPreparing: false };
  return { PrintButton: () => null, usePrintAction: () => action };
});

// Stable references: the dashboard's `= {}` prop defaults are new objects each
// render and feed effects that call setState.
const AVATARS: Record<string, string | null> = {};
const TICKET_TAGS: Record<string, never[]> = {};
const USER = { user_id: 'u1', tenant: 'tenant-1' } as any;
const TAG_PERMISSIONS = {
  canAddExisting: true,
  canCreateNew: true,
  canEditColors: true,
  canEditText: true,
  canDelete: true,
  canDeleteAll: true,
  canDeleteDefinition: true,
  resolverGoverned: false,
};
const TEMPLATE_PERMISSIONS = { read: true, create: true, update: true, delete: false, loaded: true };
const BOARD_STATS = {} as Record<string, never>;
const BOARD_IDENTITIES: never[] = [];
const FILTER_LOCATIONS: never[] = [];
const ALL_TAGS: never[] = [];

function renderDashboard(
  seeded: boolean,
  extra: Partial<React.ComponentProps<typeof TicketingDashboard>> = {},
) {
  const noop = vi.fn();
  const ui = (overrides: typeof extra) => (
    <TagProvider>
      <TicketsRouteProvider>
        <TicketingDashboard
          initialTickets={[]}
          loadedAt={Date.now()}
          loadedFilters={{}}
          onRefreshListForChanges={async () => true}
          initialBoards={[]}
          initialStatuses={[]}
          initialPriorities={[]}
          initialCategories={[]}
          totalCount={0}
          currentPage={1}
          pageSize={10}
          onPageChange={noop}
          onPageSizeChange={noop}
          onFilterChange={noop}
          filterValues={{}}
          isLoadingMore={false}
          onSortChange={noop}
          user={USER}
          initialAgentAvatarUrls={AVATARS}
          initialTeamAvatarUrls={AVATARS}
          initialTicketTags={TICKET_TAGS}
          {...(seeded
            ? {
              initialFilterLocations: FILTER_LOCATIONS,
              initialFilterLocationsClientId: null,
              initialBoardStats: BOARD_STATS,
              initialBoardIdentities: BOARD_IDENTITIES,
              initialCanManageViewDefaults: true,
              initialTemplatePermissions: TEMPLATE_PERMISSIONS,
              initialAllTags: ALL_TAGS,
              initialTagPermissions: TAG_PERMISSIONS,
            }
            : {})}
          {...overrides}
        />
      </TicketsRouteProvider>
    </TagProvider>
  );
  const { rerender } = render(ui(extra));
  return (overrides: typeof extra) => rerender(ui({ ...extra, ...overrides }));
}

describe('TicketingDashboard startup lookups', () => {
  beforeEach(() => {
    for (const spy of Object.values(lookups)) spy.mockClear();
  });

  afterEach(cleanup);

  it('makes none of them when the page supplies them', async () => {
    renderDashboard(true);
    // Give every mount effect a chance to fire before concluding it did not.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(lookups.listTicketFilterLocations).not.toHaveBeenCalled();
    expect(lookups.listTicketFilterContactGroups).not.toHaveBeenCalled();
    expect(lookups.getBoardListStats).not.toHaveBeenCalled();
    expect(lookups.getBoardIdentities).not.toHaveBeenCalled();
    expect(lookups.canManageTicketViewDefaults).not.toHaveBeenCalled();
    expect(lookups.checkCurrentUserPermissions).not.toHaveBeenCalled();
    expect(lookups.checkTagPermissions).not.toHaveBeenCalled();
  });

  it('still fetches each of them when the page supplies nothing', async () => {
    renderDashboard(false);

    await waitFor(() => expect(lookups.listTicketFilterLocations).toHaveBeenCalled());
    await waitFor(() => expect(lookups.listTicketFilterContactGroups).toHaveBeenCalled());
    await waitFor(() => expect(lookups.getBoardListStats).toHaveBeenCalled());
    await waitFor(() => expect(lookups.getBoardIdentities).toHaveBeenCalled());
    await waitFor(() => expect(lookups.canManageTicketViewDefaults).toHaveBeenCalled());
    await waitFor(() => expect(lookups.checkCurrentUserPermissions).toHaveBeenCalled());
    await waitFor(() => expect(lookups.checkTagPermissions).toHaveBeenCalledWith('ticket'));
  });
});

describe('TicketingDashboard view picker search text', () => {
  afterEach(cleanup);

  it('keeps the typed text while a smart search empties the keyword filter', () => {
    const onFilterChange = vi.fn();
    const update = renderDashboard(true, {
      smartSearchAvailable: true,
      onFilterChange,
      listViews: {} as ListViewsController<TicketListViewFilters>,
      viewPresentation: resolveTicketViewSettings({}),
      onViewPresentationChange: vi.fn(),
    });
    const input = screen.getByRole('textbox') as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'printer' } });
    expect(screen.getByTestId('picker-search').textContent).toBe('printer');
    expect(onFilterChange).toHaveBeenLastCalledWith({ searchQuery: 'printer' });
    update({ filterValues: { searchQuery: 'printer' } });

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onFilterChange).toHaveBeenLastCalledWith({ searchQuery: '' });
    update({ filterValues: { searchQuery: '' } });

    expect(input.value).toBe('printer');
    expect(screen.getByTestId('picker-search').textContent).toBe('printer');

    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByTestId('picker-search').textContent).toBe('');
  });

  it('does not filter by the text of a smart search, and clears it with everything else in one update', () => {
    const onFilterChange = vi.fn();
    renderDashboard(true, { smartSearchAvailable: true, onFilterChange, filterValues: { priorityId: 'p1' } });
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'printer' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    onFilterChange.mockClear();

    fireEvent.change(input, { target: { value: 'printer jam' } });
    expect(onFilterChange).not.toHaveBeenCalled();
    expect(input.value).toBe('printer jam');

    fireEvent.click(document.getElementById('ticketing-dashboard-reset')!);
    expect(input.value).toBe('');
    expect(onFilterChange).toHaveBeenCalledTimes(1);
    expect(onFilterChange.mock.calls[0][0]).toMatchObject({ searchQuery: '', priorityId: 'all', boardFilterState: 'active', bundleView: 'bundled' });
  });
});
