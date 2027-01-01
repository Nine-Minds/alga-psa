/* @vitest-environment jsdom */

/**
 * Opening the ticket list must not re-fetch what the page's server component
 * already sent.
 *
 * Next runs a page's server actions strictly one at a time, each paying 65–140 ms
 * of auth and tenant context before it reads a row, so the list's mount-time
 * calls used to queue up for seconds: the views load, the view it resolved
 * re-applying itself (a second full row fetch, 3.8 s in) and two preference
 * hooks each spending getCurrentUser + getUserPreference. Given the server's
 * values, none of that may happen — and without them, every one of those loads
 * must still happen exactly as before.
 */

import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITicketListFilters, IUser, ListViewCollection, ListViewSummary } from '@alga-psa/types';
import type { TicketListViewFilters } from '@alga-psa/list-views';

const fetchTicketsWithPagination = vi.fn(async (): Promise<unknown> => ({ tickets: [], totalCount: 0, loadedAt: 100 }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/msp/tickets',
}));

let dashboardProps: Record<string, unknown> | null = null;
vi.mock('./TicketingDashboard', () => ({
  default: (props: Record<string, unknown>) => {
    dashboardProps = props;
    return null;
  },
}));

vi.mock('../actions/optimizedTicketActions', () => ({
  fetchTicketsWithPagination: (...args: unknown[]) => fetchTicketsWithPagination(...(args as [])),
  loadTicketListItemsByIds: vi.fn(),
}));

const listViewActions = vi.hoisted(() => ({
  listListViews: vi.fn(async () => ({ views: [], defaultViewId: null, canShare: false })),
  getListView: vi.fn(async () => ({ actionError: 'View not found.' })),
  createListView: vi.fn(),
  updateListView: vi.fn(),
  deleteListView: vi.fn(),
  setMyDefaultListView: vi.fn(),
}));
vi.mock('@alga-psa/list-views/actions/listViewActions', () => listViewActions);

// The real preference hook runs; only its server actions are stubbed, so the
// assertions below are about calls the browser would actually have made.
const preferenceActions = vi.hoisted(() => ({
  getCurrentUser: vi.fn(async () => ({ user_id: 'user-1' })),
  getUserPreference: vi.fn(async () => null),
  setUserPreference: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/user-composition/actions', () => preferenceActions);
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

vi.mock('react-hot-toast', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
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

const VIEW_ID = '11111111-1111-4111-8111-111111111111';

function view(): ListViewSummary<TicketListViewFilters> {
  return {
    view_id: VIEW_ID,
    list_key: 'tickets',
    name: 'My open tickets',
    visibility: 'private',
    owner_user_id: 'user-1',
    owner_name: 'Me',
    settings: { filters: { priorityId: 'all' }, sort: { by: 'entered_at', direction: 'desc' }, pageSize: 25 },
    schema_version: 1,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    isOwner: true,
    canEdit: true,
    isMyDefault: true,
  } as ListViewSummary<TicketListViewFilters>;
}

function collection(): ListViewCollection<TicketListViewFilters> {
  return { views: [view()], defaultViewId: VIEW_ID, canShare: false };
}

const INITIAL_FILTERS: Partial<ITicketListFilters> = { priorityId: 'all', statusId: 'open' };

describe('ticket list startup server actions', () => {
  beforeEach(() => {
    dashboardProps = null;
    window.history.replaceState(null, '', '/msp/tickets');
    fetchTicketsWithPagination.mockClear();
    listViewActions.listListViews.mockClear();
    listViewActions.getListView.mockClear();
    preferenceActions.getCurrentUser.mockClear();
    preferenceActions.getUserPreference.mockClear();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  it('makes no startup calls when the server supplies the views and preferences', async () => {
    render(
      <TicketingDashboardContainer
        consolidatedData={consolidatedData}
        currentUser={currentUser}
        initialFilters={INITIAL_FILTERS}
        initialPageSize={25}
        initialListViewCollection={collection()}
        initialAppliedListView={view()}
        initialPageSizePreference={25}
        initialLastActiveBoardPreference=""
      />,
    );

    await waitFor(() => expect(dashboardProps).not.toBeNull());
    // Give every mount effect a chance to fire before concluding it did not.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(listViewActions.listListViews).not.toHaveBeenCalled();
    expect(listViewActions.getListView).not.toHaveBeenCalled();
    expect(fetchTicketsWithPagination).not.toHaveBeenCalled();
    expect(preferenceActions.getCurrentUser).not.toHaveBeenCalled();
    expect(preferenceActions.getUserPreference).not.toHaveBeenCalled();
  });

  it('opens on the view the server applied, page size included', async () => {
    render(
      <TicketingDashboardContainer
        consolidatedData={consolidatedData}
        currentUser={currentUser}
        initialFilters={INITIAL_FILTERS}
        initialPageSize={25}
        initialListViewCollection={collection()}
        initialAppliedListView={view()}
        initialPageSizePreference={10}
      />,
    );

    await waitFor(() => expect(dashboardProps).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The remembered preference (10) must not pull the applied view's size back,
    // and doing so would have cost another row fetch.
    expect(dashboardProps?.pageSize).toBe(25);
    expect(fetchTicketsWithPagination).not.toHaveBeenCalled();
  });

  it('names the server-applied view in the address bar', async () => {
    render(
      <TicketingDashboardContainer
        consolidatedData={consolidatedData}
        currentUser={currentUser}
        initialFilters={INITIAL_FILTERS}
        initialPageSize={25}
        initialListViewCollection={collection()}
        initialAppliedListView={view()}
        initialPageSizePreference={25}
      />,
    );

    await waitFor(() => expect(dashboardProps).not.toBeNull());
    // The apply used to write this URL. A back step inside the list rebuilds its
    // state from the address bar, and a copied link has to open the same list,
    // so arriving on a view the server resolved still has to say so — without
    // costing a fetch.
    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get('view')).toBe(VIEW_ID);
      expect(params.get('pageSize')).toBe('25');
    });
    expect(fetchTicketsWithPagination).not.toHaveBeenCalled();
  });

  it('leaves the address bar alone when the server resolved no view', async () => {
    render(
      <TicketingDashboardContainer
        consolidatedData={consolidatedData}
        currentUser={currentUser}
        initialFilters={INITIAL_FILTERS}
        initialPageSize={10}
        initialListViewCollection={{ views: [], defaultViewId: null, canShare: false }}
        initialAppliedListView={null}
        initialPageSizePreference={10}
      />,
    );

    await waitFor(() => expect(dashboardProps).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(window.location.search).toBe('');
  });

  it('still loads the views and the preferences when the server supplies neither', async () => {
    render(
      <TicketingDashboardContainer
        consolidatedData={consolidatedData}
        currentUser={currentUser}
        initialFilters={INITIAL_FILTERS}
      />,
    );

    await waitFor(() => expect(listViewActions.listListViews).toHaveBeenCalledWith('tickets'));
    await waitFor(() => expect(preferenceActions.getUserPreference).toHaveBeenCalled());
  });
});

describe('"Bundled" with no view applied', () => {
  it('counts as a change from the default view, and discarding puts it back', async () => {
    window.history.replaceState(null, '', '/msp/tickets');
    render(
      <TicketingDashboardContainer
        consolidatedData={consolidatedData}
        currentUser={currentUser}
        initialPageSize={10}
        initialListViewCollection={{ views: [], defaultViewId: null, canShare: false }}
        initialAppliedListView={null}
        initialPageSizePreference={10}
      />,
    );
    type Props = {
      filterValues: Partial<ITicketListFilters>;
      onFilterChange: (change: Partial<ITicketListFilters>) => void;
      listViews: { isChanged: boolean; discardChanges: () => void };
    };
    const props = () => dashboardProps as unknown as Props;
    await waitFor(() => expect(props().listViews.isChanged).toBe(false));

    await act(async () => props().onFilterChange({ bundleView: 'individual' }));
    expect(props().listViews.isChanged).toBe(true);

    await act(async () => props().listViews.discardChanges());
    expect(props().filterValues.bundleView).toBe('bundled');
    expect(props().listViews.isChanged).toBe(false);
  });
});
