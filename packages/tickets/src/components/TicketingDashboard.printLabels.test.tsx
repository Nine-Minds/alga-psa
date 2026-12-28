/* @vitest-environment jsdom */

/**
 * Selecting tickets in the dashboard list and clicking the bulk "Print labels" action opens
 * LabelPrintDialog (ticket-work-tag) for exactly the selected ticket ids.
 *
 * The dashboard is a ~3k-line container: children, actions, pickers and the route-state context
 * are inert stubs; the real selection hook, BulkTicketActionBar and BulkActionBar run.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import TicketingDashboard from './TicketingDashboard';
import { TicketsRouteProvider, useTicketsRouteState } from './TicketsRouteProvider';

function ReviewSelectOffPageTicket() {
  const { setSelectedTicketIds } = useTicketsRouteState();
  return <button onClick={() => setSelectedTicketIds(new Set(['t-99']))}>Review select offpage</button>;
}

const h = vi.hoisted(() => {
  const NullComponent = () => null;
  const searchState: { batches: any[][]; rows: any[]; callbacks: Map<number, (metadata: any) => void> } = {
    batches: [], rows: [], callbacks: new Map(),
  };
  const reviewPrint: { prepare?: () => Promise<void> } = {};
  const loadByIds = vi.fn();
  const tagCallbacks: Array<(tags: any[]) => void> = [];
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
  const SmartSearchResults = (props: any) => {
    React.useEffect(() => {
      searchState.callbacks.set(props.runToken, props.onRowMetadata);
      for (const batch of searchState.batches[props.runToken - 1] ?? []) {
        props.onRowMetadata?.(batch);
      }
    }, [props.runToken, props.onRowMetadata]);
    const row = searchState.rows[props.runToken - 1] ?? { ticket_id: 't-0', title: 'Ticket 0' };
    const title = props.columns.find((column: any) => column.dataIndex === 'title');
    return React.createElement('div', { 'data-testid': 'smart-search-row' }, title?.render?.(row.title, row, 0) ?? row.title);
  };
  return { autoMock, NullComponent, searchState, SmartSearchResults, reviewPrint, loadByIds, tagCallbacks };
});

vi.mock('@alga-psa/ui/components', () => ({
  LabelPrintDialog: (props: any) => (
    <div data-testid="label-dialog" data-label-class={props.labelClass} data-ids={JSON.stringify(props.ids)} />
  ),
}));

vi.mock('next/dynamic', () => ({ default: () => (props: any) => React.createElement(h.SmartSearchResults, props) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/tickets',
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() }, default: { success: vi.fn(), error: vi.fn() } }));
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
// BulkTicketActionBar uses react-i18next directly.
vi.mock('react-i18next', () => {
  const value = {
    t: (key: string, def?: any, opts?: Record<string, unknown>) => {
      let text = typeof def === 'string' ? def : String(def?.defaultValue ?? key);
      for (const [k, v] of Object.entries(opts ?? {})) text = text.replace(`{{${k}}}`, String(v));
      return text;
    },
  };
  return { useTranslation: () => value };
});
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
vi.mock('@alga-psa/tags/hooks', async () => {
  const actual = await vi.importActual<any>('@alga-psa/tags/hooks');
  return { ...actual, useTagPermissions: () => undefined };
});
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id }),
  withUIReflectionId: (c: unknown) => c,
}));
vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await vi.importActual<any>('@alga-psa/ui/hooks');
  return { ...actual, useRangeSelection: actual.useRangeSelection };
});

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onChange, onClick, indeterminate: _i, skipRegistration: _s, containerClassName: _c, ...props }: any) => (
    <input type="checkbox" id={id} checked={Boolean(checked)} onClick={onClick} onChange={onChange ?? (() => undefined)} {...props} />
  ),
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: any) => <div>{children}</div>,
  DropdownMenuSeparator: () => null,
}));
// Render only the selection column of each row.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [] }: any) => {
    const selection = columns.find((c: any) => c.dataIndex === 'selection');
    const title = columns.find((c: any) => c.dataIndex === 'title');
    return (
      <table id={id} data-columns={columns.map((c: any) => c.dataIndex).join(',')}>
        <tbody>
          {data.map((record: any, i: number) => (
            <tr key={record.ticket_id ?? i}>
              <td>{selection?.render ? selection.render(undefined, record, i) : null}</td>
              <td>{title?.render ? title.render(record.title, record, i) : record.title}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  },
}));
vi.mock('@alga-psa/ui/components/BulkActionBar', () => ({
  BulkActionBar: ({ actions = [], idPrefix }: any) => (
    <div>
      {actions.map((a: any) => (
        <button key={a.id} id={`${idPrefix}-${a.id}-button`} disabled={a.disabled} onClick={a.onClick}>{a.label}</button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/SmartSearchResults', h.autoMock());
vi.mock('@alga-psa/tags/components', () => ({
  TagManager: ({ initialTags = [], onTagsChange }: any) => {
    h.tagCallbacks.push(onTagsChange);
    return <div>{initialTags.map((tag: any) => <span key={tag.tag_id ?? tag.tag_text}>{tag.tag_text}</span>)}</div>;
  },
}));
vi.mock('@alga-psa/ui/components/CustomSelect', h.autoMock());
vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', h.autoMock());
vi.mock('@alga-psa/ui/components/Input', h.autoMock());
vi.mock('@alga-psa/ui/components/Switch', h.autoMock());
vi.mock('@alga-psa/ui/components/Label', h.autoMock());
vi.mock('@alga-psa/ui/components/ClientPicker', h.autoMock());
vi.mock('@alga-psa/ui/components/tags/TagFilter', h.autoMock());
vi.mock('@alga-psa/ui/components/tags', h.autoMock());
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({
  PrintableTable: ({ rows, columns }: any) => (
    <div data-testid="review-print">{rows.map((row: any) => <span key={row.ticket_id}>{columns.find((column: any) => column.key === 'tags')?.render(row)}</span>)}</div>
  ),
}));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', h.autoMock());
vi.mock('@alga-psa/ui/components/Dialog', h.autoMock());
vi.mock('@alga-psa/ui/components/Alert', h.autoMock());
vi.mock('@alga-psa/ui/components/Spinner', h.autoMock());
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', h.autoMock());
vi.mock('@alga-psa/ui/components/DatePicker', h.autoMock());
vi.mock('@alga-psa/teams/actions', h.autoMock());
vi.mock('@alga-psa/user-composition/actions', h.autoMock());
vi.mock('../actions/ticketActions', h.autoMock({ getTicketBoardIds: vi.fn(async () => []) }));
vi.mock('../actions/board-actions/boardTicketStatusActions', h.autoMock());
vi.mock('../actions/board-actions/boardActions', h.autoMock());
vi.mock('../actions/optimizedTicketActions', h.autoMock({
  getTicketBoardIds: vi.fn(async () => []),
  loadTicketListItemsByIds: h.loadByIds,
}));
vi.mock('../actions/ticketDisplaySettings', h.autoMock());
vi.mock('../actions/clientLookupActions', h.autoMock());
vi.mock('./BulkBundleDialog', h.autoMock());
vi.mock('./CategoryPicker', h.autoMock());
vi.mock('./BoardFilterPicker', h.autoMock());
vi.mock('./BoardTabStrip', h.autoMock());
vi.mock('./BoardHeader', h.autoMock());
vi.mock('./TicketViewMenu', h.autoMock());
vi.mock('./QuickAddCategory', h.autoMock());
vi.mock('./ticket/TicketNotificationSuppressionControl', h.autoMock());
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => {
  const sel = {
    selectedColumnKeys: [], selectedColumns: [], setSelectedColumnKeys: () => undefined, resetSelectedColumnKeys: () => undefined,
  };
  const cols: never[] = [];
  return {
    createPrintColumnsFromColumnDefinitions: () => cols,
    PrintOptionsDialog: () => null,
    usePrintColumnSelection: (_key: string, columns: any[]) => ({ ...sel, selectedColumns: columns }),
  };
});
vi.mock('@alga-psa/ui/components/PrintButton', () => {
  const action = { triggerPrint: () => undefined, isPreparing: false };
  return { PrintButton: () => null, usePrintAction: (options: any) => { h.reviewPrint.prepare = options.onBeforePrint; return action; } };
});
vi.mock('@alga-psa/ui/components/ListToolbar', () => ({
  ListPage: ({ children }: any) => <div>{children}</div>,
  ListPageActions: () => null,
  ListToolbarSurface: ({ children }: any) => <div>{children}</div>,
  ListToolbarRow: ({ children }: any) => <div>{children}</div>,
  ListToolbarEnd: ({ children }: any) => <div>{children}</div>,
  ListToolbarSearchInput: (props: any) => <input {...props} />,
  ListToolbarFiltersToggle: ({ id, label, onToggle }: any) => <button id={id} onClick={onToggle}>{label}</button>,
  ListToolbarResetButton: ({ id, label, onClick }: any) => <button id={id} onClick={onClick}>{label}</button>,
  ListFilterPanel: ({ children }: any) => <div>{children}</div>,
  ListFilterRow: ({ children }: any) => <div>{children}</div>,
  ListFilterChips: () => null,
  ListPageHeading: ({ children }: any) => <div>{children}</div>,
  ListCard: ({ children }: any) => <div>{children}</div>,
  useDebouncedValue: (value: any) => value,
  LIST_FILTER_DENSITY_PRESETS: [],
}));
vi.mock('../actions/board-actions/boardActions', async () => {
  const actual = await vi.importActual<any>('../actions/board-actions/boardActions');
  return { ...actual, getBoardListStats: vi.fn(async () => ({})), getBoardIdentities: vi.fn(async () => []) };
});
vi.mock('./templates/useTicketTemplatePermissions', () => {
  const perms = { canCreate: false, canUse: false, canManage: false };
  return { useTicketTemplatePermissions: () => perms };
});

function ticket(i: number) {
  return { ticket_id: `t-${i}`, ticket_number: `T-${i}`, title: `Ticket ${i}`, tenant: 'tenant-1' } as any;
}

// Stable references: the dashboard's `= {}` prop defaults are new objects each render and feed effects that
// call setState, so omitting these props would re-render forever.
const AVATARS: Record<string, string | null> = {};
const TICKET_TAGS: Record<string, never[]> = {};
const USER = { user_id: 'u1' } as any;

function renderDashboard(
  count: number,
  options: boolean | { smartSearchAvailable?: boolean; initialTicketTags?: Record<string, any[]>; workspaceReadOnly?: boolean } = {},
) {
  const normalizedOptions = typeof options === 'boolean' ? { workspaceReadOnly: options } : options;
  const tickets = Array.from({ length: count }, (_, i) => ticket(i));
  const noop = vi.fn();
  render(
    <TicketsRouteProvider>
    <ReviewSelectOffPageTicket />
    <TicketingDashboard
      initialTickets={tickets}
      loadedAt={Date.now()}
      loadedFilters={{}}
      onRefreshListForChanges={async () => true}
      initialBoards={[]}
      initialStatuses={[]}
      initialPriorities={[]}
      initialCategories={[]}
      totalCount={count}
      currentPage={1}
      pageSize={count}
      onPageChange={noop}
      onPageSizeChange={noop}
      onFilterChange={noop}
      filterValues={{}}
      isLoadingMore={false}
      onSortChange={noop}
      user={USER}
      initialAgentAvatarUrls={AVATARS}
      initialTeamAvatarUrls={AVATARS}
      smartSearchAvailable={normalizedOptions.smartSearchAvailable}
      initialTicketTags={normalizedOptions.initialTicketTags ?? TICKET_TAGS}
      workspaceReadOnly={normalizedOptions.workspaceReadOnly}
    />
    </TicketsRouteProvider>,
  );
}

const pick = (id: string) =>
  waitFor(() => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`missing ${id}`);
    return el;
  });

describe('TicketingDashboard bulk print labels', () => {
  afterEach(cleanup);

  it('opens the work-tag dialog for exactly the selected ticket ids', async () => {
    renderDashboard(3);
    await userEvent.click(await pick('ticketing-dashboard-select-t-0'));
    await userEvent.click(await pick('ticketing-dashboard-select-t-2'));
    expect(screen.queryByTestId('label-dialog')).toBeNull();

    await userEvent.click(await pick('ticketing-dashboard-bulk-print-labels-button'));

    const dialog = screen.getByTestId('label-dialog');
    expect(dialog.getAttribute('data-label-class')).toBe('ticket-work-tag');
    expect(JSON.parse(dialog.getAttribute('data-ids')!).sort()).toEqual(['t-0', 't-2']);
  });

  it('writable workspace offers row actions and read-only workspace keeps printing available', async () => {
    renderDashboard(2);
    expect(document.querySelector('table')!.getAttribute('data-columns')).toContain('actions');
    await userEvent.click(await pick('ticketing-dashboard-select-t-0'));
    await pick('ticketing-dashboard-bulk-delete-button');

    cleanup();
    renderDashboard(2, true);
    await userEvent.click(await pick('ticketing-dashboard-select-t-0'));
    expect(document.getElementById('add-ticket-button')).toBeNull();
    expect(document.querySelector('table')!.getAttribute('data-columns')).not.toContain('actions');
    await pick('ticketing-dashboard-bulk-print-labels-button');
    expect(document.getElementById('ticketing-dashboard-bulk-delete-button')).toBeNull();
  });
});

describe('TicketingDashboard Smart Search metadata ownership', () => {
  const permittedTag = { tag_id: 'tag-1', tag_text: 'REVIEW426 permitted tag' };

  beforeEach(() => {
    h.searchState.batches = [];
    h.searchState.rows = [];
    h.searchState.callbacks.clear();
    h.tagCallbacks.length = 0;
  });

  async function startSearch(query = 'permitted ticket') {
    fireEvent.change(screen.getByPlaceholderText(/search tickets/i), { target: { value: query } });
    fireEvent.click(screen.getByRole('button', { name: /smart search/i }));
    await screen.findByTestId('smart-search-row');
  }

  it('does not carry ordinary-list tags into a fresh search whose authorized metadata is empty', async () => {
    h.searchState.batches = [[{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} }]];
    renderDashboard(1, { smartSearchAvailable: true, initialTicketTags: { 't-0': [permittedTag] } });

    expect(screen.getByText('REVIEW426 permitted tag')).toBeInTheDocument();
    await startSearch();

    expect(screen.queryByText('REVIEW426 permitted tag')).not.toBeInTheDocument();
  });

  it('drops metadata permitted in a previous search when the next run omits it', async () => {
    h.searchState.batches = [
      [{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [permittedTag] } }],
      [{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} }],
    ];
    renderDashboard(1, { smartSearchAvailable: true });

    await startSearch();
    expect(screen.getByText('REVIEW426 permitted tag')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /smart search/i }));
    await waitFor(() => expect(h.searchState.callbacks.has(2)).toBe(true));
    expect(screen.queryByText('REVIEW426 permitted tag')).not.toBeInTheDocument();
  });

  it('retains permitted metadata from an earlier batch in the same run', async () => {
    h.searchState.batches = [[
      { agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [permittedTag] } },
      { agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} },
    ]];
    renderDashboard(1, { smartSearchAvailable: true });

    await startSearch();

    expect(screen.getByText('REVIEW426 permitted tag')).toBeInTheDocument();
  });

  it('ignores metadata delivered by an obsolete run callback', async () => {
    h.searchState.batches = [
      [],
      [{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} }],
    ];
    renderDashboard(1, { smartSearchAvailable: true });

    await startSearch();
    const obsoleteCallback = h.searchState.callbacks.get(1);
    fireEvent.click(screen.getByRole('button', { name: /smart search/i }));
    await waitFor(() => expect(h.searchState.callbacks.has(2)).toBe(true));

    act(() => obsoleteCallback?.({ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [permittedTag] } }));
    expect(screen.queryByText('REVIEW426 permitted tag')).not.toBeInTheDocument();
  });

  it('ignores a TagManager edit callback saved by a previous run', async () => {
    h.searchState.batches = [
      [{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [permittedTag] } }],
      [{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} }],
    ];
    renderDashboard(1, { smartSearchAvailable: true });

    await startSearch();
    const staleTagEdit = h.tagCallbacks.at(-1)!;
    expect(screen.getByText('REVIEW426 permitted tag')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /smart search/i }));
    await waitFor(() => expect(h.searchState.callbacks.has(2)).toBe(true));
    expect(screen.queryByText('REVIEW426 permitted tag')).not.toBeInTheDocument();

    act(() => staleTagEdit([permittedTag]));
    expect(screen.queryByText('REVIEW426 permitted tag')).not.toBeInTheDocument();
  });

  it('keeps TagManager edits from the current search run visible', async () => {
    h.searchState.batches = [[{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [permittedTag] } }]];
    renderDashboard(1, { smartSearchAvailable: true });

    await startSearch();
    const currentTagEdit = h.tagCallbacks.at(-1)!;
    act(() => currentTagEdit([{ tag_id: 'tag-2', tag_text: 'Current-run tag edit' }]));

    expect(screen.getByText('Current-run tag edit')).toBeInTheDocument();
  });
});

describe('TicketingDashboard ordinary-mode selected printing', () => {
  afterEach(cleanup);

  it('prints permitted tags hydrated for a selected off-page ticket', async () => {
    window.sessionStorage.setItem('tickets:route-selection', JSON.stringify({ ids: ['t-99'], details: [], sharedBoardId: null }));
    h.loadByIds.mockResolvedValue({
      tickets: [ticket(99)],
      metadata: {
        agentAvatarUrls: {},
        teamAvatarUrls: {},
        ticketTags: { 't-99': [{ tag_id: 'print-tag', tag_text: 'AUTHORIZED-OFFPAGE-PRINT-TAG' }] },
      },
    });
    renderDashboard(1);
    fireEvent.click(screen.getByText('Review select offpage'));

    await act(async () => { await h.reviewPrint.prepare?.(); });

    expect(h.loadByIds).toHaveBeenCalled();
    expect(screen.getByTestId('review-print')).toHaveTextContent('AUTHORIZED-OFFPAGE-PRINT-TAG');
  });
});
