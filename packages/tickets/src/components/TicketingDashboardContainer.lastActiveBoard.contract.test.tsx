/* @vitest-environment jsdom */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITicketListFilters, IUser } from '@alga-psa/types';

/**
 * Contract guard: clearing the board scope on Default view forgets the remembered
 * board (tickets_last_active_board); named views and tab arrivals are unchanged.
 */

const fetchTicketsWithPagination = vi.fn(
  async (_filters: ITicketListFilters, _page: number, _pageSize: number) => ({
    tickets: [],
    totalCount: 0,
  }),
);

let currentPathname = '/msp/tickets';

vi.mock('next/navigation', () => ({
  usePathname: () => currentPathname,
}));

type DashboardProps = {
  onFilterChange: (update: Partial<ITicketListFilters>, options?: unknown) => void;
  onSortChange: (columnId: string, direction: 'asc' | 'desc') => void | Promise<void>;
  onNavigateAway?: () => void;
};

let dashboardProps: DashboardProps | null = null;

vi.mock('./TicketingDashboard', () => ({
  default: (props: DashboardProps) => {
    dashboardProps = props;
    return null;
  },
}));

vi.mock('../actions/optimizedTicketActions', () => ({
  fetchTicketsWithPagination: (...args: Parameters<typeof fetchTicketsWithPagination>) =>
    fetchTicketsWithPagination(...args),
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
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

const setStoredActiveBoard = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: (key: string) => ({
    value: null,
    setValue: key === 'tickets_last_active_board' ? setStoredActiveBoard : vi.fn(),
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

function renderContainer(extra: Partial<React.ComponentProps<typeof TicketingDashboardContainer>> = {}) {
  const view = render(
    <TicketingDashboardContainer
      consolidatedData={consolidatedData}
      currentUser={currentUser}
      initialFilters={{ boardIds: ['b1'] }}
      {...extra}
    />,
  );
  if (!dashboardProps) {
    throw new Error('TicketingDashboard was not rendered');
  }
  return { props: dashboardProps, view };
}

function lastFetchFilters(): ITicketListFilters {
  const calls = fetchTicketsWithPagination.mock.calls;
  return calls[calls.length - 1]?.[0] as ITicketListFilters;
}

async function deliverHistoryStep(url: string) {
  window.history.replaceState(null, '', url);
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}

describe('last active board preference', () => {
  beforeEach(() => {
    dashboardProps = null;
    currentPathname = '/msp/tickets';
    fetchTicketsWithPagination.mockClear();
    setStoredActiveBoard.mockClear();
    listViewActions.listListViews.mockClear();
    listViewActions.getListView.mockClear();
    window.history.replaceState(null, '', '/msp/tickets?boardIds=b1');
  });

  afterEach(async () => {
    await waitFor(() => expect(listViewActions.listListViews).toHaveBeenCalledWith('tickets'));
    await act(async () => {
      await Promise.all(listViewActions.listListViews.mock.results.map((r) => r.value));
    });
    await act(async () => {
      await Promise.all(listViewActions.getListView.mock.results.map((r) => r.value));
    });
  });

  it('clears the preference when the board filter is removed on Default view', async () => {
    const { props } = renderContainer();
    await act(async () => {
      props.onFilterChange({ boardIds: undefined });
    });
    expect(setStoredActiveBoard).toHaveBeenCalledWith('');
  });

  it('clears the preference when a single board widens to several', async () => {
    const { props } = renderContainer();
    await act(async () => {
      props.onFilterChange({ boardIds: ['b1', 'b2'] });
    });
    expect(setStoredActiveBoard).toHaveBeenCalledWith('');
  });

  it('leaves the preference alone when a named view is active', async () => {
    window.history.replaceState(null, '', '/msp/tickets?boardIds=b1&view=view-1');
    const { props } = renderContainer({
      initialAppliedListView: {
        view_id: 'view-1',
        list_key: 'tickets',
        name: 'Saved',
        visibility: 'private',
        settings: { filters: { boardIds: ['b1'] }, sort: { by: 'entered_at', direction: 'desc' }, pageSize: 25 },
        schema_version: 1,
        isOwner: true,
        canEdit: true,
      } as unknown as React.ComponentProps<typeof TicketingDashboardContainer>['initialAppliedListView'],
    });
    await act(async () => {
      props.onFilterChange({ boardIds: undefined });
    });
    expect(setStoredActiveBoard).not.toHaveBeenCalled();
  });

  it('leaves the preference alone when no single board was active', async () => {
    window.history.replaceState(null, '', '/msp/tickets');
    const { props } = renderContainer({ initialFilters: {} });
    await act(async () => {
      props.onFilterChange({ boardIds: ['b2', 'b3'] });
    });
    expect(setStoredActiveBoard).not.toHaveBeenCalled();
  });

  it('keeps remembering the destination on a tab arrival, and "" for All tickets', async () => {
    const { props } = renderContainer();
    await act(async () => {
      props.onFilterChange({ boardIds: ['b2'] }, { activeBoardTab: 'b2' });
    });
    expect(setStoredActiveBoard).toHaveBeenLastCalledWith('b2');
    await act(async () => {
      props.onFilterChange({ boardIds: undefined }, { activeBoardTab: null });
    });
    expect(setStoredActiveBoard).toHaveBeenLastCalledWith('');
  });
});
