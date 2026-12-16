'use server';

import type { ContactListViewFilters } from '@alga-psa/list-views';
import { getCurrentUser } from '@alga-psa/auth';
import { getContactsListPage, getContactListOutput } from './queryActions';
import { exportContactsToCSV } from './contact-actions/contactActions';
import type { ContactListFilters } from '../lib/contactListQuery';
import {
  createContactListViewAdapter,
  DEFAULT_CONTACT_LIST_FILTERS,
  DEFAULT_CONTACT_LIST_SORT, type ContactListLiveState,
} from '../lib/clientListViewAdapters';
import { CONTACTS_PAGE_SIZE_SETTING, DEFAULT_CONTACTS_PAGE_SIZE } from '../lib/contactListPreferences';
import { loadInitialListView } from '../lib/loadInitialListView';
import { loadListTagPermissions } from '../lib/listTagSeed';

export async function loadContactsPage(requestedView?: string) {
  const [user, listViews] = await Promise.all([
    getCurrentUser(),
    loadInitialListView<ContactListViewFilters>('contacts', requestedView),
  ]);
  const adapter = createContactListViewAdapter({ defaultPageSize: DEFAULT_CONTACTS_PAGE_SIZE });
  const baseline = {
    filters: DEFAULT_CONTACT_LIST_FILTERS,
    sort: DEFAULT_CONTACT_LIST_SORT,
    pageSize: DEFAULT_CONTACTS_PAGE_SIZE,
  };
  const live: ContactListLiveState = listViews.view
    ? adapter.apply(adapter.sanitize(listViews.view.settings).settings, baseline)
    : baseline;
  const status = live.filters.status ?? 'active';
  const preferenceRequest = user && !listViews.view
    ? import('@alga-psa/user-composition/actions')
      .then(({ getUserPreference }) => getUserPreference(user.user_id, CONTACTS_PAGE_SIZE_SETTING))
      .catch((error) => {
        console.error('Error loading Contacts page size:', error);
        return null;
      })
    : Promise.resolve(null);
  const preference = await preferenceRequest;
  const pageSize = listViews.view
    ? Math.min(live.pageSize, 100)
    : typeof preference === 'number' && Number.isSafeInteger(preference) && preference > 0
      ? Math.min(preference, 100)
      : null;
  const query = {
    status,
    sortBy: live.sort.by,
    sortDirection: live.sort.direction,
    search: '',
    tags: live.filters.tags ?? [],
    page: 1,
    pageSize: pageSize ?? DEFAULT_CONTACTS_PAGE_SIZE,
  };
  const page = await getContactsListPage(query);

  return {
    page, query, pageSize, listViews, live, userId: user?.user_id,
    tagPermissions: loadListTagPermissions('contact'),
  };
}

export async function exportContactsList(query: ContactListFilters) {
  const { contacts, tags } = await getContactListOutput(query);
  return exportContactsToCSV(contacts, tags);
}
