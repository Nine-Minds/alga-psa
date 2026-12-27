'use server';

import type { ClientListViewFilters } from '@alga-psa/list-views';
import { getAllClientsPaginated, type ClientPaginationParams } from './clientActions';
import { getClientOpenTicketCounts } from './clientTicketStatsActions';
import { loadInitialListView } from '../lib/loadInitialListView';
import { loadListTagMappings, loadListTagPermissions } from '../lib/listTagSeed';
import { createClientListViewAdapter, DEFAULT_CLIENT_LIST_FILTERS, DEFAULT_CLIENT_LIST_SORT, type ClientListLiveState } from '../lib/clientListViewAdapters';
import {
  COMPANY_VIEW_MODE_SETTING,
  CLIENTS_GRID_PAGE_SIZE_SETTING,
  CLIENTS_LIST_PAGE_SIZE_SETTING,
  DEFAULT_CLIENTS_GRID_PAGE_SIZE,
  DEFAULT_CLIENTS_LIST_PAGE_SIZE,
  toClientsGridPageSize,
} from '../lib/clientListPreferences';
import { getCurrentUserAsync } from '../lib/usersHelpers';

export async function loadClientsPage(requestedView?: string) {
  // Wave 1: identity, preferences and list views are independent. The preference read resolves the
  // caller inside its own authenticated action, so it no longer waits for the user lookup.
  const tagPermissions = loadListTagPermissions('client');
  const preferencesRequest = import('@alga-psa/user-composition/actions')
    .then(({ getCurrentUserPreferencesBatch }) => getCurrentUserPreferencesBatch([
      COMPANY_VIEW_MODE_SETTING,
      CLIENTS_GRID_PAGE_SIZE_SETTING,
      CLIENTS_LIST_PAGE_SIZE_SETTING,
    ]));
  // The identity lookup feeds nothing in the query, so the page read starts as soon as the preferences and
  // saved view are in and joins identity; the page action authorizes its own read, and no payload is
  // returned unless identity resolved.
  const userRequest = getCurrentUserAsync();
  userRequest.catch(() => undefined); // surfaced where it is awaited below
  const [preferences, listViews] = await Promise.all([
    preferencesRequest,
    loadInitialListView<ClientListViewFilters>('clients', requestedView),
  ]);
  const mode = preferences[COMPANY_VIEW_MODE_SETTING];
  const viewMode = mode === 'grid' || mode === 'list' ? mode : null;
  const pageSizePreference = (key: string) => {
    const value: unknown = preferences[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const storedGridPageSize = pageSizePreference(CLIENTS_GRID_PAGE_SIZE_SETTING);
  const gridPageSize = storedGridPageSize === null ? null : toClientsGridPageSize(storedGridPageSize);
  const listPageSize = pageSizePreference(CLIENTS_LIST_PAGE_SIZE_SETTING);
  const adapter = createClientListViewAdapter({ defaultPageSize: DEFAULT_CLIENTS_LIST_PAGE_SIZE });
  const baseline = {
    filters: DEFAULT_CLIENT_LIST_FILTERS,
    sort: DEFAULT_CLIENT_LIST_SORT,
    pageSize: listPageSize ?? DEFAULT_CLIENTS_LIST_PAGE_SIZE,
  };
  const live: ClientListLiveState = listViews.view
    ? adapter.apply(adapter.sanitize(listViews.view.settings).settings, baseline)
    : baseline;
  const pageSize = viewMode === 'list' ? live.pageSize : gridPageSize ?? DEFAULT_CLIENTS_GRID_PAGE_SIZE;
  const query = {
    page: 1,
    pageSize,
    statusFilter: live.filters.status ?? 'active',
    clientTypeFilter: live.filters.clientType ?? 'all',
    lifecycleFilter: live.filters.lifecycle ?? 'active',
    selectedTags: live.filters.tags ?? [],
    sortBy: live.sort.by,
    sortDirection: live.sort.direction,
  } as const;
  const pageRequest = loadClientListPage(query, viewMode !== 'list').catch((error) => {
    console.error('Error loading initial clients page:', error);
    return undefined;
  });
  const [user, page] = await Promise.all([userRequest, pageRequest]);
  if (!user) return undefined;
  return {
    tagPermissions,
    userId: user.user_id, viewMode, gridPageSize, listPageSize,
    listViews, live, query, page,
  };
}

export async function loadClientListPage(query: ClientPaginationParams, includeTicketCounts: boolean) {
  const page = await getAllClientsPaginated(query);
  const clientIds = page.clients.map((client) => client.client_id);
  const openTicketCounts = includeTicketCounts && clientIds.length > 0
    ? getClientOpenTicketCounts(clientIds).catch((error) => {
      console.error('Error loading client ticket counts:', error);
      return {};
    })
    : undefined;
  return { ...page, rowTags: loadListTagMappings(clientIds, 'client'), openTicketCounts };
}
