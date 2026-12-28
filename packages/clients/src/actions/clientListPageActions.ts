'use server';

import { LIST_VIEW_URL_PARAM, type ClientListViewFilters } from '@alga-psa/list-views';
import { pickListAddress, readListAddress } from '@alga-psa/ui/lib/listAddress';
import { getAllClientsPaginated, type ClientPaginationParams } from './clientActions';
import { getClientOpenTicketCounts } from './clientTicketStatsActions';
import { loadInitialListView } from '../lib/loadInitialListView';
import { loadListTagMappings, loadListTagPermissions } from '../lib/listTagSeed';
import { CLIENT_LIST_ADDRESS, CLIENT_LIST_PARAMS, openClientList, toClientListState } from '../lib/clientListAddress';
import { DEFAULT_CLIENT_LIST_SORT } from '../lib/clientListViewAdapters';
import {
  COMPANY_VIEW_MODE_SETTING,
  CLIENTS_GRID_PAGE_SIZE_SETTING,
  CLIENTS_LIST_PAGE_SIZE_SETTING,
  DEFAULT_CLIENTS_GRID_PAGE_SIZE,
  toClientsGridPageSize,
} from '../lib/clientListPreferences';
import { getCurrentUserAsync } from '../lib/usersHelpers';

/** `address` is the query of the page: the saved view, and the filters, sort and page the list keeps there. */
export async function loadClientsPage(address?: string) {
  const params = new URLSearchParams(address);
  const requestedView = params.get(LIST_VIEW_URL_PARAM) || undefined;
  const saysWhatToShow = pickListAddress(params, CLIENT_LIST_PARAMS, CLIENT_LIST_ADDRESS) !== '';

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
    loadInitialListView<ClientListViewFilters>('clients', requestedView, !saysWhatToShow),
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
  const live = openClientList(listViews.view, listPageSize);
  const shown = readListAddress(params, CLIENT_LIST_PARAMS, toClientListState(live), CLIENT_LIST_ADDRESS);
  const sort = shown.sort ?? DEFAULT_CLIENT_LIST_SORT;
  const query = {
    page: shown.page,
    pageSize: viewMode === 'list' ? live.pageSize : gridPageSize ?? DEFAULT_CLIENTS_GRID_PAGE_SIZE,
    statusFilter: shown.values.status,
    clientTypeFilter: shown.values.clientType,
    lifecycleFilter: shown.values.lifecycle,
    selectedTags: shown.values.tags,
    sortBy: sort.by,
    sortDirection: sort.direction,
    searchTerm: shown.search || undefined,
  };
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
