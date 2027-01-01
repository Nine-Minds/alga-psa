import { choiceParam, textListParam, type ListParams, type ListState } from '@alga-psa/ui/lib/listAddress';
import type { ContactListViewFilters } from '@alga-psa/list-views';
import type { ContactListLiveState } from './clientListViewAdapters';

/** What the page and the contact list agree on, so that the server loads the rows the list then asks for. */
export type ContactListValues = Required<ContactListViewFilters>;

export const CONTACT_LIST_PARAMS: ListParams<ContactListValues> = {
  tags: textListParam,
  clientIds: textListParam,
  status: choiceParam(['all', 'active', 'inactive']),
};

/** The page size of the contact list is a user preference, so it is not in the address. */
export const CONTACT_LIST_ADDRESS = { pageSize: false } as const;

export function contactListValues({ status, tags, clientIds }: ContactListViewFilters): ContactListValues {
  return { status: status ?? 'active', tags: tags ?? [], clientIds: clientIds ?? [] };
}

export function toContactListState(live: ContactListLiveState): ListState<ContactListValues> & { sort: ContactListLiveState['sort'] } {
  return { search: '', values: contactListValues(live.filters), sort: live.sort, page: 1, pageSize: live.pageSize };
}
