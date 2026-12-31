'use server';

import { addressedListView, type ContactListViewFilters } from '@alga-psa/list-views';
import { readListAddress } from '@alga-psa/ui/lib/listAddress';
import { getCurrentUser } from '@alga-psa/auth';
import { getContactsListPage, getContactListOutput } from './queryActions';
import { searchClientsForPicker } from './clientPickerActions';
import { exportContactsToCSV } from './contact-actions/contactActions';
import type { ContactListFilters } from '../lib/contactListQuery';
import {
  createContactListViewAdapter,
  DEFAULT_CONTACT_LIST_FILTERS,
  DEFAULT_CONTACT_LIST_SORT, type ContactListLiveState,
} from '../lib/clientListViewAdapters';
import { CONTACT_LIST_ADDRESS, CONTACT_LIST_PARAMS, toContactListState } from '../lib/contactListAddress';
import { CONTACTS_PAGE_SIZE_SETTING, DEFAULT_CONTACTS_PAGE_SIZE } from '../lib/contactListPreferences';
import { loadInitialListView } from '@alga-psa/list-views/lib/loadInitialListView';
import { loadListTagPermissions } from '../lib/listTagSeed';

/** Which of a view's clients still exist and are readable; all of them when that cannot be checked. */
async function verifyViewClientIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  try {
    const { clients } = await searchClientsForPicker({ ids });
    return clients.map((client) => client.client_id);
  } catch (error) {
    console.error('Error checking the clients of a Contacts view:', error);
    return ids;
  }
}

/** `address` is the query of the page: the saved view, and the filters, sort and page the list keeps there. */
export async function loadContactsPage(address?: string) {
  const params = new URLSearchParams(address);
  const requestedView = addressedListView(params, CONTACT_LIST_PARAMS, CONTACT_LIST_ADDRESS);

  // Wave 1: everything that does not depend on another read starts here. The page-size preference
  // resolves the caller inside its own authenticated action, so it overlaps the user and list-view
  // reads instead of waiting for them. A saved view's page size takes precedence below; the
  // speculative preference read is the price of keeping the page query in wave 2 either way.
  const tagPermissions = loadListTagPermissions('contact');
  const preferenceRequest = import('@alga-psa/user-composition/actions')
    .then(({ getCurrentUserPreference }) => getCurrentUserPreference(CONTACTS_PAGE_SIZE_SETTING))
    .catch((error) => {
      console.error('Error loading Contacts page size:', error);
      return null;
    });
  // The identity lookup does not feed the query when a saved view supplies it, so it is not awaited with
  // the list views; it is joined with whichever read comes next.
  const userRequest = getCurrentUser();
  userRequest.catch(() => undefined); // surfaced where it is awaited below
  const listViews = await loadInitialListView<ContactListViewFilters>('contacts', requestedView ?? undefined, requestedView === undefined);
  const verifiedClientIds = await verifyViewClientIds(listViews.view?.settings.filters?.clientIds ?? []);
  const adapter = createContactListViewAdapter({
    defaultPageSize: DEFAULT_CONTACTS_PAGE_SIZE,
    knownClientIds: new Set(verifiedClientIds),
  });
  const baseline = {
    filters: DEFAULT_CONTACT_LIST_FILTERS,
    sort: DEFAULT_CONTACT_LIST_SORT,
    pageSize: DEFAULT_CONTACTS_PAGE_SIZE,
  };
  const live: ContactListLiveState = listViews.view
    ? adapter.apply(adapter.sanitize(listViews.view.settings).settings, baseline)
    : baseline;
  const shown = readListAddress(params, CONTACT_LIST_PARAMS, toContactListState(live), CONTACT_LIST_ADDRESS);
  const sort = shown.sort ?? DEFAULT_CONTACT_LIST_SORT;
  const queryFor = (pageSize: number | null) => ({
    status: shown.values.status,
    sortBy: sort.by,
    sortDirection: sort.direction,
    search: shown.search.trim(),
    tags: shown.values.tags,
    clientIds: shown.values.clientIds,
    page: shown.page,
    pageSize: pageSize ?? DEFAULT_CONTACTS_PAGE_SIZE,
  });

  let user: Awaited<typeof userRequest>;
  let pageSize: number | null;
  let page: Awaited<ReturnType<typeof getContactsListPage>>;
  let query: ReturnType<typeof queryFor>;
  if (listViews.view) {
    // A saved view wins and never waits on the preference read or the identity lookup.
    pageSize = Math.min(live.pageSize, 100);
    query = queryFor(pageSize);
    [user, page] = await Promise.all([userRequest, getContactsListPage(query)]);
  } else {
    // Otherwise the user's preference, else null so the client keeps its own default. The preference read
    // does not depend on identity, so when it holds no usable size the default-size page starts at once
    // and only joins the identity lookup; a usable size still waits for identity, as before.
    const preference = await preferenceRequest;
    const usable = typeof preference === 'number' && Number.isSafeInteger(preference) && preference > 0;
    if (!usable) {
      pageSize = null;
      query = queryFor(pageSize);
      [user, page] = await Promise.all([userRequest, getContactsListPage(query)]);
    } else {
      user = await userRequest;
      pageSize = user ? Math.min(preference, 100) : null;
      query = queryFor(pageSize);
      // Wave 2: the page query (which carries the row tags). Tag permissions stream behind it as a promise.
      page = await getContactsListPage(query);
    }
  }

  return {
    page, query, pageSize, listViews, live, userId: user?.user_id,
    tagPermissions, verifiedClientIds,
  };
}

export async function exportContactsList(query: ContactListFilters) {
  const { contacts, tags } = await getContactListOutput(query);
  return exportContactsToCSV(contacts, tags);
}
