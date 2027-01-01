/* @vitest-environment jsdom */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITicketListFilters, IUser, TicketStats } from '@alga-psa/types';
import { openTicket, ticketReportHref } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import type { TicketFilterChangeOptions } from '../lib/ticketFilterChange';
import { encodeTicketWhere } from '../lib/ticketWhereUrl';

/**
 * The regression guard for "click the first ticket, it opens for a beat and
 * snaps back to the list on a different board".
 *
 * The list mirrors its filter state into the address bar with
 * `history.replaceState`. `router.push` is asynchronous, so the dashboard is
 * still mounted — and its debounced writers still armed — while the detail route
 * resolves. Any write that lands in that window replaces the entry the router
 * just pushed, and Next reconciles back to the list URL it finds.
 *
 * So: once the dashboard reports a navigation, the container must not touch
 * history again, and the pending filter fetch must not fire either.
 */

const fetchTicketsWithPagination = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ tickets: [], totalCount: 0 }));
const snapshot = (asOf: string, open: number): TicketStats => ({
  asOf, counts: { open, unassigned: 0, slaAtRisk: open, slaBreached: 0, awaitingCustomer: 0 },
});

let currentPathname = '/msp/tickets';

vi.mock('next/navigation', () => ({
  usePathname: () => currentPathname,
}));

type DashboardProps = {
  onFilterChange: (update: Partial<ITicketListFilters>, options?: TicketFilterChangeOptions) => void;
  onPageChange: (page: number) => Promise<void>;
  onNavigateAway?: () => void;
  listViews: { applyView: (viewId: string | null) => void };
  filterValues?: Partial<ITicketListFilters>;
  initialTickets: { ticket_id: string }[];
  totalCount: number;
  ticketStats?: TicketStats;
  isLoadingMore: boolean;
  onRefreshListForChanges: () => Promise<boolean>;
};

const CONTACT_A = '44444444-5555-4666-8777-888888888888';
const CLIENT_A = '11111111-2222-4333-8444-555555555555';
const clientRefinement: NonNullable<ITicketListFilters['where']> = {
  join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [CLIENT_A] }],
};

let dashboardProps: DashboardProps | null = null;

function clearDashboardProps() {
  dashboardProps = null;
}

vi.mock('./TicketingDashboard', () => ({
  default: (props: DashboardProps) => {
    dashboardProps = props;
    return null;
  },
}));

vi.mock('../actions/optimizedTicketActions', () => ({
  fetchTicketsWithPagination: (...args: unknown[]) => fetchTicketsWithPagination(...args),
  loadTicketListItemsByIds: vi.fn(),
}));

// The container's saved-views hook loads views on mount. Left real, that server
// action settles after jsdom is torn down and its state update throws an
// unhandled `window is not defined` that fails the whole shard.
const listViewActions = vi.hoisted(() => ({
  listListViews: vi.fn(async () => ({ views: [], defaultViewId: null, canShare: false })),
  getListView: vi.fn(async () => ({ actionError: 'View not found.' })),
  createListView: vi.fn(),
  updateListView: vi.fn(),
  deleteListView: vi.fn(),
  setMyDefaultListView: vi.fn(),
}));
vi.mock('@alga-psa/list-views/actions/listViewActions', () => listViewActions);

vi.mock('react-hot-toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _key);
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({
    value: null,
    setValue: vi.fn(),
    isLoading: false,
    hasLoadedInitial: true,
  }),
}));

vi.mock('../hooks/useTicketFormOptions', () => ({
  useTicketFormOptions: () => ({ options: null }),
}));

const { default: TicketingDashboardContainer } = await import('./TicketingDashboardContainer');

const consolidatedData = {
  tickets: [],
  totalCount: 0,
  options: {
    boardOptions: [],
    statusOptions: [],
    priorityOptions: [],
    categories: [],
    clients: [],
    users: [],
    tags: [],
  },
} as unknown as React.ComponentProps<typeof TicketingDashboardContainer>['consolidatedData'];

const currentUser = { user_id: 'user-1', tenant: 'tenant-1' } as IUser;

function renderContainer(data = consolidatedData) {
  const view = render(
    <TicketingDashboardContainer
      consolidatedData={data}
      showTicketStats
      currentUser={currentUser}
    />,
  );
  if (!dashboardProps) {
    throw new Error('TicketingDashboard was not rendered');
  }
  return { props: dashboardProps, view };
}

describe('ticket list URL sync after navigating away', () => {
  beforeEach(() => {
    dashboardProps = null;
    currentPathname = '/msp/tickets';
    fetchTicketsWithPagination.mockReset();
    fetchTicketsWithPagination.mockResolvedValue({ tickets: [], totalCount: 0 });
    listViewActions.listListViews.mockClear();
    listViewActions.getListView.mockClear();
    window.history.replaceState(null, '', '/msp/tickets');
  });

  afterEach(async () => {
    // Every render's view load must hit the stub and settle before teardown.
    await waitFor(() => expect(listViewActions.listListViews).toHaveBeenCalledWith('tickets'));
    await act(async () => {
      await Promise.all(listViewActions.listListViews.mock.results.map((r) => r.value));
    });
    // A `?view=` the collection doesn't list is then resolved by id.
    await act(async () => {
      await Promise.all(listViewActions.getListView.mock.results.map((r) => r.value));
    });
  });

  it.each([
    ['unknown version', '&reportWhere=v9%3Astatus_closed%3Aequals%3Afalse'],
    ['missing filter', ''],
    ['empty filter', '&reportWhere='],
    ['partially invalid filter', '&reportWhere=v1%3Astatus_closed%3Aequals%3Afalse%3Bpriority_id%3Aequals%3Ainvalid'],
  ])('rejects %s in history and restores the complete report filter on return', async (_name, query) => {
    const { view } = renderContainer();
    const clauses = [openTicket, { path: 'priority_id', operator: 'equals', value: CONTACT_A }] as const;
    const refinement = `where=${encodeURIComponent(encodeTicketWhere(clientRefinement))}`;
    const valid = `${ticketReportHref('client', [...clauses])}&${refinement}`;
    const invalid = `/msp/tickets?reportScope=client&reportVersion=1&${refinement}${query}`;
    const validRows = {
      tickets: [{ ticket_id: CONTACT_A }], totalCount: 1, stats: snapshot('2026-01-02T00:00:00.000Z', 1),
    };
    const navigate = (url: string) => act(() => {
      window.history.replaceState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    fetchTicketsWithPagination.mockResolvedValue(validRows);
    window.history.replaceState(null, '', invalid);
    window.history.pushState(null, '', valid);
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    await waitFor(() => expect(dashboardProps?.initialTickets).toEqual(validRows.tickets));
    expect(dashboardProps?.filterValues?.reportWhere).toEqual({ join: 'and', clauses });
    expect(fetchTicketsWithPagination).toHaveBeenCalledWith(
      expect.objectContaining({ reportScope: 'client', reportWhere: { join: 'and', clauses }, where: clientRefinement }),
      1, 10, true,
    );

    // Leave another valid request in flight and resolve it after the invalid hop.
    let resolveStale!: (result: unknown) => void;
    fetchTicketsWithPagination.mockReturnValueOnce(new Promise(resolve => { resolveStale = resolve; }));
    navigate(`${valid}&page=2`);
    const requests = fetchTicketsWithPagination.mock.calls.length;
    window.history.replaceState(null, '', valid);
    clearDashboardProps();
    act(() => window.history.back());
    expect((await screen.findByRole('alert')).textContent).toContain('This report link is invalid');
    expect(dashboardProps).toBeNull();
    expect(fetchTicketsWithPagination).toHaveBeenCalledTimes(requests);
    await act(async () => resolveStale({
      tickets: [{ ticket_id: 'stale' }], totalCount: 23, stats: snapshot('2026-01-03T00:00:00.000Z', 23),
    }));
    view.rerender(
      <TicketingDashboardContainer
        consolidatedData={{
          ...consolidatedData,
          tickets: validRows.tickets as typeof consolidatedData.tickets,
          totalCount: 1,
          stats: validRows.stats,
        }}
        showTicketStats
        currentUser={currentUser}
      />,
    );
    expect(dashboardProps).toBeNull();
    expect(fetchTicketsWithPagination).toHaveBeenCalledTimes(requests);

    let resolveRestored!: (result: unknown) => void;
    fetchTicketsWithPagination.mockReturnValueOnce(new Promise(resolve => { resolveRestored = resolve; }));
    act(() => window.history.forward());
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(dashboardProps?.initialTickets).toEqual([]);
    expect(dashboardProps?.totalCount).toBe(0);
    expect(dashboardProps?.ticketStats).toBeUndefined();
    await act(async () => resolveRestored(validRows));
    await waitFor(() => expect(dashboardProps?.initialTickets).toEqual(validRows.tickets));
    expect(dashboardProps?.filterValues?.reportWhere).toEqual({ join: 'and', clauses });
    expect(dashboardProps?.filterValues?.where).toEqual(clientRefinement);
    expect(dashboardProps?.totalCount).toBe(1);
    expect(dashboardProps?.ticketStats).toEqual(validRows.stats);
  });

  it('keeps the current report format and predicate through refinements and pagination', async () => {
    renderContainer();
    const href = new URL(ticketReportHref('client', [
      openTicket, { path: 'priority_id', operator: 'equals', value: CONTACT_A },
    ]), window.location.origin);
    await act(async () => {
      window.history.replaceState(null, '', href.pathname + href.search);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const reportWhere = href.searchParams.get('reportWhere');
    const assertPopulation = () => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get('reportVersion')).toBe('1');
      expect(params.get('reportWhere')).toBe(reportWhere);
      return params;
    };
    assertPopulation();
    for (const operator of ['in', 'not_in'] as const) {
      const where: typeof clientRefinement = {
        join: 'and', clauses: [{ path: 'client.id', operator, value: [CLIENT_A] }],
      };
      act(() => dashboardProps?.onFilterChange({ where }));
      expect(assertPopulation().get('where')).toBe(encodeTicketWhere(where));
    }
    await act(async () => dashboardProps?.onPageChange(2));
    const paginated = assertPopulation();
    expect(paginated.get('page')).toBe('2');
    expect(paginated.get('where')).toBe(`v1:client.id:not_in:${CLIENT_A}`);
    act(() => dashboardProps?.onFilterChange({ where: undefined }));
    expect(assertPopulation().has('where')).toBe(false);
    act(() => dashboardProps?.onFilterChange({ boardIds: [CLIENT_A] }, { activeBoardTab: CLIENT_A, pushHistory: true }));
    expect(assertPopulation().get('boardIds')).toBe(CLIENT_A);
    act(() => dashboardProps?.listViews.applyView(null));
    expect(assertPopulation().get('boardIds')).toBe(CLIENT_A);
  });

  it('mirrors a filter change into the URL while the list is still the page', () => {
    const { props } = renderContainer();
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {});

    act(() => {
      props.onFilterChange({ priorityId: 'priority-1' });
    });

    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(pushState).not.toHaveBeenCalled();

    replaceState.mockRestore();
    pushState.mockRestore();
  });

  it('resolves an inaccessible saved view without losing explicit ticket filters', async () => {
    const viewId = '11111111-1111-4111-8111-111111111111';
    window.history.replaceState(null, '', `/msp/tickets?view=${viewId}&sortBy=updated_at&sortDirection=asc`);

    renderContainer();

    await waitFor(() => expect(listViewActions.getListView).toHaveBeenCalledWith(viewId));
    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.has('view')).toBe(false);
      expect(params.get('sortBy')).toBe('updated_at');
      expect(params.get('sortDirection')).toBe('asc');
    });
    expect(fetchTicketsWithPagination).not.toHaveBeenCalled();
  });

  it('carries the applied view through a plain filter change in one write', () => {
    const viewId = '11111111-1111-4111-8111-111111111111';
    window.history.replaceState(null, '', `/msp/tickets?view=${viewId}`);

    const { props } = renderContainer();
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {});

    act(() => {
      props.onFilterChange({ priorityId: 'priority-1' });
    });

    // A plain edit is one write, and the write still names the view being refined.
    expect(replaceState).toHaveBeenCalledTimes(1);
    const written = String(replaceState.mock.calls[0][2]);
    expect(new URLSearchParams(written.split('?')[1]).get('view')).toBe(viewId);
    expect(pushState).not.toHaveBeenCalled();

    replaceState.mockRestore();
    pushState.mockRestore();
  });

  it('round-trips a stat through history and clears its filter and pagination together', async () => {
    window.history.replaceState(null, '', '/msp/tickets?page=4&statusId=all');
    const { props } = renderContainer();
    const quickStat = { key: 'slaBreached', asOf: '2026-10-25T12:00:00.000Z' } as const;
    act(() => props.onFilterChange({ quickStat }, { pushHistory: true }));
    const selected = window.location.search;
    expect(new URLSearchParams(selected).has('ticketStatAt')).toBe(false);
    expect(new URLSearchParams(selected).has('page')).toBe(false);
    expect(dashboardProps?.filterValues?.quickStat).toEqual(quickStat);
    act(() => dashboardProps?.onFilterChange({ quickStat: undefined }, { pushHistory: true }));
    expect(new URLSearchParams(window.location.search).has('ticketStat')).toBe(false);
    act(() => {
      window.history.replaceState(null, '', `/msp/tickets${selected}&ticketStatAt=${quickStat.asOf}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(dashboardProps?.filterValues?.quickStat).toEqual({ key: quickStat.key }));
  });

  it.each(['returned', 'thrown'])('clears stats after a %s load error and restores them on retry', async failure => {
    const before = snapshot('2026-10-25T12:00:00.000Z', 1);
    const { props } = renderContainer({
      ...consolidatedData, tickets: [{ ticket_id: 'initial' }], totalCount: 1, stats: before,
    } as typeof consolidatedData);
    expect(props.ticketStats).toEqual(before);
    if (failure === 'returned') fetchTicketsWithPagination.mockResolvedValueOnce({ actionError: 'Load failed' });
    else fetchTicketsWithPagination.mockRejectedValueOnce(new Error('Load failed'));

    act(() => props.onFilterChange({ priorityId: 'new-priority' }));
    await waitFor(() => {
      expect(fetchTicketsWithPagination).toHaveBeenCalledTimes(1);
      expect(dashboardProps?.isLoadingMore).toBe(false);
      expect(dashboardProps?.initialTickets).toEqual([]);
      expect(dashboardProps?.totalCount).toBe(0);
      expect(dashboardProps?.ticketStats).toBeUndefined();
    });

    const stats = snapshot('2026-10-25T12:01:00.000Z', 2);
    const tickets = [{ ticket_id: 'first' }, { ticket_id: 'second' }];
    fetchTicketsWithPagination.mockResolvedValueOnce({ tickets, totalCount: 2, stats });
    act(() => dashboardProps?.onFilterChange({}));
    await waitFor(() => {
      expect(dashboardProps?.initialTickets).toEqual(tickets);
      expect(dashboardProps?.totalCount).toBe(2);
      expect(dashboardProps?.ticketStats).toEqual(stats);
    });
  });

  it('uses the displayed instant for selection and asks for a fresh instant on refresh', async () => {
    const before = snapshot('2026-10-25T12:00:00.000Z', 1);
    const after = {
      ...snapshot('2026-10-25T13:01:00.000Z', 1),
      counts: { ...before.counts, slaAtRisk: 0, slaBreached: 1 },
    };
    const { props } = renderContainer({ ...consolidatedData, stats: before });
    fetchTicketsWithPagination.mockResolvedValueOnce({ tickets: [{ ticket_id: 'risk' }], totalCount: 1, stats: before });
    act(() => props.onFilterChange({ quickStat: { key: 'slaAtRisk', asOf: before.asOf }, dueDateFilter: 'upcoming' }));
    await waitFor(() => expect(dashboardProps?.totalCount).toBe(1));
    expect(fetchTicketsWithPagination).toHaveBeenLastCalledWith(expect.objectContaining({
      quickStat: { key: 'slaAtRisk', asOf: before.asOf }, dueDateFilter: 'upcoming',
    }), 1, expect.any(Number), true);

    fetchTicketsWithPagination.mockResolvedValueOnce({ tickets: [], totalCount: 0, stats: after });
    await act(async () => { await dashboardProps?.onRefreshListForChanges(); });
    expect(fetchTicketsWithPagination).toHaveBeenLastCalledWith(expect.objectContaining({
      quickStat: { key: 'slaAtRisk' }, dueDateFilter: 'upcoming',
    }), 1, expect.any(Number), true);
    expect(dashboardProps?.filterValues?.quickStat).toEqual({ key: 'slaAtRisk', asOf: after.asOf });
    expect(dashboardProps?.ticketStats).toEqual(after);
    expect(dashboardProps?.initialTickets).toEqual([]);
    expect(dashboardProps?.totalCount).toBe(0);
  });

  it('writes no history entry once the dashboard reports a navigation', () => {
    const { props } = renderContainer();
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {});

    act(() => {
      props.onNavigateAway?.();
    });

    // Everything that can still reach updateURLWithFilters: a filter edit, a
    // board tab move (which normally pushes), a page change, a page-size change.
    act(() => {
      props.onFilterChange({ priorityId: 'priority-2' });
      props.onFilterChange({ boardIds: ['board-1'] }, { activeBoardTab: 'board-1', pushHistory: true });
    });

    expect(replaceState).not.toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();

    replaceState.mockRestore();
    pushState.mockRestore();
  });

  it('resumes writing once an intercepted modal route closes', () => {
    // Export, Import and the bulk actions render *over* the list, so the
    // container is never unmounted. A one-way flag would leave the address bar
    // ignoring filter changes for the rest of the session after one dialog.
    const { props, view } = renderContainer();

    act(() => {
      props.onNavigateAway?.();
    });

    currentPathname = '/msp/tickets/export';
    view.rerender(
      <TicketingDashboardContainer consolidatedData={consolidatedData} showTicketStats currentUser={currentUser} />,
    );

    currentPathname = '/msp/tickets';
    view.rerender(
      <TicketingDashboardContainer consolidatedData={consolidatedData} showTicketStats currentUser={currentUser} />,
    );

    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    act(() => {
      props.onFilterChange({ priorityId: 'priority-4' });
    });

    expect(replaceState).toHaveBeenCalledTimes(1);
    replaceState.mockRestore();
  });

  it('exposes the navigation hook to the dashboard', () => {
    // Without this wiring every router.push out of the list is still a race.
    const { props } = renderContainer();
    expect(typeof props.onNavigateAway).toBe('function');
  });

  it('cancels the debounced filter fetch on the way out', async () => {
    const { props } = renderContainer();

    act(() => {
      props.onFilterChange({ priorityId: 'priority-3' });
      props.onNavigateAway?.();
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
    });

    expect(fetchTicketsWithPagination).not.toHaveBeenCalled();
  });

  it('round-trips the contact filter through the address bar', () => {
    // The contact filter is list state like any other: it has to reach the URL
    // (so the view is shareable and survives a reload), reach the dashboard as
    // the live filter value, and clear cleanly.
    const { props } = renderContainer();

    act(() => {
      props.onFilterChange({ contactId: CONTACT_A });
    });
    expect(new URLSearchParams(window.location.search).get('contactId')).toBe(CONTACT_A);
    expect(dashboardProps?.filterValues?.contactId).toBe(CONTACT_A);

    act(() => {
      props.onFilterChange({ contactId: undefined });
    });
    expect(new URLSearchParams(window.location.search).has('contactId')).toBe(false);
    expect(dashboardProps?.filterValues?.contactId).toBeUndefined();
  });

  it('restores the contact filter from the URL on a popstate hop', async () => {
    // Back/forward (and a reload-shaped entry) go through the same parse, so a
    // shared ?contactId= link has to come back as the live filter.
    renderContainer();

    window.history.replaceState(null, '', `/msp/tickets?contactId=${CONTACT_A}`);
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });

    await waitFor(() => expect(dashboardProps?.filterValues?.contactId).toBe(CONTACT_A));
  });
});

it('clears a report population while preserving refinements and saving them independently', async () => {
  const { captureTicketListView, createTicketListViewAdapter } = await import('../lib/ticketListViewAdapter');
  const { resolveTicketViewSettings } = await import('../lib/ticketViewSettings');
  const refinements: ITicketListFilters['where'] = { join: 'and', clauses: [
    { path: 'client.id', operator: 'in', value: [CONTACT_A] },
    { path: 'tags', operator: 'in', value: [CONTACT_A] },
    { path: 'location_id', operator: 'in', value: [CONTACT_A] },
  ] };
  renderContainer();
  const href = new URL(ticketReportHref('client', [{ path: 'status_closed', operator: 'equals', value: false }]), window.location.origin);
  href.searchParams.set('where', encodeTicketWhere(refinements));
  act(() => {
    window.history.replaceState(null, '', href.pathname + href.search);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitFor(() => expect(dashboardProps?.filterValues?.reportWhere).toBeDefined());
  const saved = captureTicketListView({
    filters: dashboardProps!.filterValues!,
    presentation: resolveTicketViewSettings({ board: null, tenant: null }),
    pageSize: 10,
  });
  expect(saved.filters).toMatchObject({ where: refinements });
  expect(saved.filters).not.toHaveProperty('reportWhere');
  expect(saved.filters).not.toHaveProperty('reportScope');

  // The dirty-view check: neither a report link nor a selected count makes a saved view look edited.
  const live = {
    filters: dashboardProps!.filterValues!,
    presentation: resolveTicketViewSettings({ board: null, tenant: null }),
    pageSize: 10,
  };
  const adapter = createTicketListViewAdapter({
    neutralFilters: () => ({}),
    baseline: state => state,
    resolveBaselineForBoard: () => live.presentation,
    known: {},
  });
  expect(adapter.differs(
    { ...live, filters: { ...live.filters, quickStat: { key: 'open', asOf: '2027-01-01T00:00:00.000Z' } } },
    adapter.capture({ ...live, filters: { ...live.filters, reportScope: undefined, reportWhere: undefined } }),
  )).toBe(false);

  act(() => dashboardProps?.onFilterChange({ reportScope: undefined, reportWhere: undefined }, { pushHistory: true }));
  const cleared = new URLSearchParams(window.location.search);
  expect(cleared.has('reportWhere')).toBe(false);
  expect(cleared.has('reportScope')).toBe(false);
  expect(cleared.has('reportVersion')).toBe(false);
  expect(cleared.get('where')).toBe(encodeTicketWhere(refinements));
});
