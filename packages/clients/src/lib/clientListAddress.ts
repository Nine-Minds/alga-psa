import { choiceParam, pickListAddress, textListParam, type ListParams, type ListState } from '@alga-psa/ui/lib/listAddress';
import { LIST_VIEW_URL_PARAM, NO_LIST_VIEW, type ClientListViewFilters } from '@alga-psa/list-views';
import type { ListViewSummary } from '@alga-psa/types';
import {
  createClientListViewAdapter,
  DEFAULT_CLIENT_LIST_FILTERS,
  DEFAULT_CLIENT_LIST_SORT,
  type ClientListLiveState,
} from './clientListViewAdapters';
import { DEFAULT_CLIENTS_LIST_PAGE_SIZE } from './clientListPreferences';

/** What the page and the client list agree on, so that the server loads the rows the list then asks for. */
export type ClientListValues = Required<ClientListViewFilters>;

export const CLIENT_LIST_PARAMS: ListParams<ClientListValues> = {
  status: choiceParam(['all', 'active', 'inactive']),
  lifecycle: choiceParam(['all', 'prospect', 'active', 'former']),
  clientType: choiceParam(['all', 'company', 'individual']),
  tags: textListParam,
};

/** The page size of the client list is a user preference, so it is not in the address. */
export const CLIENT_LIST_ADDRESS = { pageSize: false } as const;

/**
 * The saved view an address asks for: its id, `null` for none, or `undefined` when the address says
 * nothing at all, as on a first visit. Only then does the personal default apply.
 */
export function addressedClientView(address: URLSearchParams): string | null | undefined {
  const view = address.get(LIST_VIEW_URL_PARAM);
  if (view) return view === NO_LIST_VIEW ? null : view;
  return pickListAddress(address, CLIENT_LIST_PARAMS, CLIENT_LIST_ADDRESS) === '' ? undefined : null;
}

/** What the list opens with: a saved view, or the defaults. */
export function openClientList(
  view: ListViewSummary<ClientListViewFilters> | null,
  preferredPageSize: number | null,
): ClientListLiveState {
  const start = {
    filters: DEFAULT_CLIENT_LIST_FILTERS,
    sort: DEFAULT_CLIENT_LIST_SORT,
    pageSize: preferredPageSize ?? DEFAULT_CLIENTS_LIST_PAGE_SIZE,
  };
  if (!view) return start;
  const adapter = createClientListViewAdapter({ defaultPageSize: DEFAULT_CLIENTS_LIST_PAGE_SIZE });
  return adapter.apply(adapter.sanitize(view.settings).settings, start);
}

export function clientListValues({ status, lifecycle, clientType, tags }: ClientListViewFilters): ClientListValues {
  return { status: status ?? 'active', lifecycle: lifecycle ?? 'active', clientType: clientType ?? 'all', tags: tags ?? [] };
}

export function toClientListState(live: ClientListLiveState): ListState<ClientListValues> & { sort: ClientListLiveState['sort'] } {
  return { search: '', values: clientListValues(live.filters), sort: live.sort, page: 1, pageSize: live.pageSize };
}
