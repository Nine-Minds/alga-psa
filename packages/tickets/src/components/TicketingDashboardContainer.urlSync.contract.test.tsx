/* @vitest-environment jsdom */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITicketListFilters, IUser } from '@alga-psa/types';
import type { TicketFilterChangeOptions } from '../lib/ticketFilterChange';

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

const fetchTicketsWithPagination = vi.fn(async () => ({ tickets: [], totalCount: 0 }));

let currentPathname = '/msp/tickets';

vi.mock('next/navigation', () => ({
  usePathname: () => currentPathname,
}));

type DashboardProps = {
  onFilterChange: (update: Partial<ITicketListFilters>, options?: TicketFilterChangeOptions) => void;
  onNavigateAway?: () => void;
  filterValues?: Partial<ITicketListFilters>;
};

const CONTACT_A = '44444444-5555-4666-8777-888888888888';

let dashboardProps: DashboardProps | null = null;

vi.mock('./TicketingDashboard', () => ({
  default: (props: DashboardProps) => {
    dashboardProps = props;
    return null;
  },
}));

vi.mock('../actions/optimizedTicketActions', () => ({
  fetchTicketsWithPagination: (...args: unknown[]) => fetchTicketsWithPagination(...(args as [])),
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

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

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

function renderContainer() {
  const view = render(
    <TicketingDashboardContainer
      consolidatedData={consolidatedData}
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
    fetchTicketsWithPagination.mockClear();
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
    expect(new URLSearchParams(selected).get('ticketStatAt')).toBe(quickStat.asOf);
    expect(new URLSearchParams(selected).has('page')).toBe(false);
    expect(dashboardProps?.filterValues?.quickStat).toEqual(quickStat);
    act(() => dashboardProps?.onFilterChange({ quickStat: undefined }, { pushHistory: true }));
    expect(new URLSearchParams(window.location.search).has('ticketStat')).toBe(false);
    act(() => {
      window.history.replaceState(null, '', `/msp/tickets${selected}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(dashboardProps?.filterValues?.quickStat).toEqual(quickStat));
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
      <TicketingDashboardContainer consolidatedData={consolidatedData} currentUser={currentUser} />,
    );

    currentPathname = '/msp/tickets';
    view.rerender(
      <TicketingDashboardContainer consolidatedData={consolidatedData} currentUser={currentUser} />,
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
  const { ticketReportHref } = await import('@alga-psa/shared/lib/ticketQuery/ticketPopulation');
  const { encodeTicketWhere } = await import('../lib/ticketWhereUrl');
  const { captureTicketListView } = await import('../lib/ticketListViewAdapter');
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

  act(() => dashboardProps?.onFilterChange({ reportScope: undefined, reportWhere: undefined }, { pushHistory: true }));
  const cleared = new URLSearchParams(window.location.search);
  expect(cleared.has('reportWhere')).toBe(false);
  expect(cleared.has('reportScope')).toBe(false);
  expect(cleared.get('where')).toBe(encodeTicketWhere(refinements));
});
