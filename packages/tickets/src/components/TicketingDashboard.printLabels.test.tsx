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

function SelectOffPageTicket() {
  const { setSelectedTicketIds } = useTicketsRouteState();
  return <button onClick={() => setSelectedTicketIds(new Set(['t-99']))}>Select off-page ticket</button>;
}

const h = vi.hoisted(() => {
  const NullComponent = () => null;
  const searchState: { batches: any[][]; rows: any[]; callbacks: Map<number, (metadata: any) => void> } = {
    batches: [], rows: [], callbacks: new Map(),
  };
  const tagCallbacks: Array<(tags: any[]) => void> = [];
  const print = { prepare: null as null | (() => Promise<void>) };
  const loadByIds = vi.fn(async (_scope: unknown, ids: string[]) => ({ tickets: ids.map((id) => ({ ticket_id: id, title: `Hydrated ${id}` })), metadata: { ticketTags: {}, agentAvatarUrls: {}, teamAvatarUrls: {} } }));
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
    const selection = props.columns.find((column: any) => column.dataIndex === 'selection');
    return React.createElement('div', { 'data-testid': 'smart-search-row' }, selection?.render?.(undefined, row, 0), title?.render?.(row.title, row, 0) ?? row.title);
  };
  return { autoMock, NullComponent, searchState, SmartSearchResults, print, loadByIds, tagCallbacks };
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
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => undefined, useSeedTags: () => undefined }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id }),
  withUIReflectionId: (c: unknown) => c,
}));
vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await vi.importActual<any>('@alga-psa/ui/hooks/useRangeSelection');
  return { useRangeSelection: actual.useRangeSelection, useCapability: () => ({ enabled: false }) };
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
// Render the dashboard's real column definitions, including tags and client links.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [] }: any) => {
    const selection = columns.find((c: any) => c.dataIndex === 'selection');
    return (
      <table id={id} data-columns={columns.map((column: any) => column.dataIndex).join(',')}>
        <tbody>
          {data.map((record: any, i: number) => (
            <tr key={record.ticket_id ?? i}>
              <td>{selection?.render ? selection.render(undefined, record, i) : null}</td>
              {columns.filter((column: any) => column.dataIndex !== 'selection').map((column: any) => (
                <td key={String(column.dataIndex)}>{column.render ? column.render(record[column.dataIndex], record, i) : record[column.dataIndex]}</td>
              ))}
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
  PrintableTable: ({ rows = [], columns = [] }: any) => (
    <div data-testid="print-rows">{rows.map((row: any) => (
      <div key={row.ticket_id}>{row.title}<span>{columns.find((column: any) => column.key === 'tags')?.render(row)}</span></div>
    ))}</div>
  ),
}));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({ ShareActionsMenu: ({ actions = [] }: any) => <div>{actions.map((action: any) => <button key={action.id} id={action.id} disabled={action.disabled}>{action.label}</button>)}</div> }));
vi.mock('@alga-psa/ui/components/Dialog', h.autoMock());
vi.mock('@alga-psa/ui/components/Alert', h.autoMock());
vi.mock('@alga-psa/ui/components/Spinner', h.autoMock());
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', h.autoMock());
vi.mock('@alga-psa/ui/components/DatePicker', h.autoMock());
vi.mock('@alga-psa/teams/actions', h.autoMock());
vi.mock('@alga-psa/user-composition/actions', h.autoMock());
vi.mock('../actions/ticketActions', h.autoMock());
vi.mock('../actions/board-actions/boardTicketStatusActions', h.autoMock());
vi.mock('../actions/board-actions/boardActions', h.autoMock());
vi.mock('../actions/optimizedTicketActions', h.autoMock({ loadTicketListItemsByIds: h.loadByIds, getTicketBoardIds: vi.fn(async (ids: string[]) => ids.map((ticket_id) => ({ ticket_id, board_id: 'board-1' }))), getTicketChangeCounts: vi.fn(async () => ({})) }));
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
  return { PrintButton: () => null, usePrintAction: (options: any) => { h.print.prepare = options.onBeforePrint; return action; } };
});
vi.mock('@alga-psa/ui/components/ListToolbar', () => ({
  ListToolbarSurface: ({ children }: any) => <div>{children}</div>,
  ListToolbarRow: ({ children }: any) => <div>{children}</div>,
  ListToolbarEnd: ({ children }: any) => <div>{children}</div>,
  ListToolbarSearchInput: (props: any) => <input {...props} />,
  ListToolbarFiltersToggle: ({ id, label, onToggle }: any) => <button id={id} onClick={onToggle}>{label}</button>,
  ListToolbarResetButton: ({ id, label, onClick }: any) => <button id={id} onClick={onClick}>{label}</button>,
  ListFilterPanel: ({ children }: any) => <div>{children}</div>,
  ListFilterRow: ({ children }: any) => <div>{children}</div>,
  ListFilterChips: () => null,
  ListPageHeading: ({ children, actions }: any) => <div>{children}{actions}</div>,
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
vi.mock('./ticketActionsColumn', () => ({ createTicketActionsColumn: () => ({ dataIndex: 'actions', render: () => null }) }));
vi.mock('@alga-psa/tickets/lib', async () => {
  const actual = await vi.importActual<any>('@alga-psa/tickets/lib');
  return { ...actual, createTicketColumns: (options: any) => actual.createTicketColumns(options) };
});

function ticket(i: number) {
  return { ticket_id: `t-${i}`, ticket_number: `T-${i}`, title: `Ticket ${i}`, tenant: 'tenant-1', client_id: `client-${i}`, client_name: `Client ${i}` } as any;
}

// Stable references: the dashboard's `= {}` prop defaults are new objects each render and feed effects that
// call setState, so omitting these props would re-render forever.
const AVATARS: Record<string, string | null> = {};
const TICKET_TAGS: Record<string, never[]> = {};
const USER = { user_id: 'u1' } as any;

function renderDashboard(count: number, options: { smartSearchAvailable?: boolean; initialTicketTags?: Record<string, any[]>; renderClientDetails?: (args: { id: string; clientId: string }) => React.ReactNode; workspaceReadOnly?: boolean; totalCount?: number; currentPage?: number } = {}) {
  const tickets = Array.from({ length: count }, (_, i) => ticket(i));
  const noop = vi.fn();
  render(
    <TicketsRouteProvider>
    <SelectOffPageTicket />
    <TicketingDashboard
      initialTickets={tickets}
      loadedAt={Date.now()}
      loadedFilters={{}}
      onRefreshListForChanges={async () => false}
      initialBoards={[]}
      initialStatuses={[]}
      initialPriorities={[]}
      initialCategories={[]}
      totalCount={options.totalCount ?? count}
      currentPage={options.currentPage ?? 1}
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
      smartSearchAvailable={options.smartSearchAvailable}
      workspaceReadOnly={options.workspaceReadOnly}
      initialTicketTags={options.initialTicketTags ?? TICKET_TAGS}
      renderClientDetails={options.renderClientDetails}
    />
    </TicketsRouteProvider>,
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
});

const pick = (id: string) =>
  waitFor(() => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`missing ${id}`);
    return el;
  });

describe('TicketingDashboard bulk print labels', () => {
  afterEach(cleanup);

  it('forwards the selected client id to the secure drawer renderer', async () => {
    const renderClientDetails = vi.fn(() => null);
    renderDashboard(1, { renderClientDetails });
    await userEvent.click(screen.getByRole('button', { name: /Client 0/ }));
    expect(renderClientDetails).toHaveBeenCalledWith({ id: 'ticketing-dashboard-client-details', clientId: 'client-0' });
  });

  it('offers write controls in a writable workspace and preserves printing in a read-only workspace', async () => {
    renderDashboard(1);
    expect(document.getElementById('add-ticket-button')).not.toBeNull();
    expect(document.querySelector('table')!.getAttribute('data-columns')).toContain('actions');
    await userEvent.click(await pick('ticketing-dashboard-select-t-0'));
    await pick('ticketing-dashboard-bulk-delete-button');
    cleanup();
    window.sessionStorage.clear();
    renderDashboard(1, { workspaceReadOnly: true });
    expect(document.getElementById('add-ticket-button')).toBeNull();
    expect(document.getElementById('ticketing-dashboard-share-import')).toBeNull();
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export CSV/ })).toBeInTheDocument();
    expect(document.querySelector('table')!.getAttribute('data-columns')).not.toContain('actions');
    await userEvent.click(await pick('ticketing-dashboard-select-t-0'));
    await pick('ticketing-dashboard-bulk-print-labels-button');
    expect(document.getElementById('ticketing-dashboard-bulk-delete-button')).toBeNull();
  });

  it('hydrates an authorized off-page Smart Search selection for printing', async () => {
    h.searchState.rows = [{ ...ticket(8), title: 'Authorized off-page ticket' }];
    h.loadByIds.mockClear();
    renderDashboard(1, { smartSearchAvailable: true, totalCount: 10, currentPage: 2 });
    await userEvent.type(screen.getByPlaceholderText(/search tickets/i), 'authorized');
    await userEvent.click(screen.getByRole('button', { name: /smart search/i }));
    await screen.findByTestId('smart-search-row');
    await userEvent.click(await pick('ticketing-dashboard-select-t-8'));
    await act(async () => { await h.print.prepare?.(); });
    expect(h.loadByIds).toHaveBeenCalledWith(expect.anything(), ['t-8']);
    expect(screen.getByText('Hydrated t-8')).toBeInTheDocument();
  });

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
      [{ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [permittedTag] } }],
    ];
    renderDashboard(1, { smartSearchAvailable: true });

    await startSearch();
    const obsoleteCallback = h.searchState.callbacks.get(1);
    fireEvent.click(screen.getByRole('button', { name: /smart search/i }));
    await waitFor(() => expect(h.searchState.callbacks.has(2)).toBe(true));
    expect(screen.getByText('REVIEW426 permitted tag')).toBeInTheDocument();

    act(() => obsoleteCallback?.({ agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: { 't-0': [{ tag_id: 'old', tag_text: 'Obsolete tag' }] } }));
    expect(screen.getByText('REVIEW426 permitted tag')).toBeInTheDocument();
    expect(screen.queryByText('Obsolete tag')).not.toBeInTheDocument();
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

  it('prints authorized tags hydrated for a selected off-page ticket', async () => {
    h.loadByIds.mockClear();
    h.loadByIds.mockResolvedValueOnce({
      tickets: [ticket(99)],
      metadata: {
        agentAvatarUrls: {}, teamAvatarUrls: {},
        ticketTags: { 't-99': [{ tag_id: 'print-tag', tag_text: 'AUTHORIZED-OFFPAGE-PRINT-TAG' }] },
      },
    });
    renderDashboard(1);
    fireEvent.click(screen.getByRole('button', { name: 'Select off-page ticket' }));
    await act(async () => { await h.print.prepare?.(); });
    expect(h.loadByIds).toHaveBeenCalledWith(expect.anything(), ['t-99']);
    expect(screen.getByTestId('print-rows')).toHaveTextContent('AUTHORIZED-OFFPAGE-PRINT-TAG');
    expect(screen.getByTestId('print-rows')).toHaveTextContent('Ticket 99');
    expect(screen.getByTestId('print-rows')).not.toHaveTextContent('Ticket 0');
  });
});
