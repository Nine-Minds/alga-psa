import type { AssetListViewFilters } from '@alga-psa/list-views';
import type { AssetQueryParams, CheckoutAcceptanceState, CheckoutHolderKind, ListViewSummary } from '@alga-psa/types';
import { choiceParam, flagParam, textListParam, textParam, type ListParam, type ListParams, type ListState } from '@alga-psa/ui/lib/listAddress';
import { createAssetListViewAdapter, DEFAULT_ASSET_LIST_SORT, type AssetListLiveState } from './assetListViewAdapter';

/** What the page and the asset list agree on, so that the server loads the rows the list then asks for. */
export interface AssetListValues {
  sourceId: string;
  status: string[];
  /** Offered while one client is in scope: a group belongs to a client. */
  groupId: string;
  ownership: '' | 'client' | 'msp';
  custody: '' | 'yes' | 'no';
  holderKind: '' | CheckoutHolderKind;
  overdue: boolean;
  acceptance: '' | CheckoutAcceptanceState;
  /** The last verdict of a site audit, or 'stale90': nothing has looked at the device in 90 days. */
  audit: '' | 'present' | 'missing' | 'never' | 'stale90';
  type: string[];
  /** Agent statuses, with 'managed' and 'unmanaged' beside them. */
  agent: string[];
  clientId: string;
}

export const DEFAULT_ASSET_PAGE_SIZE = 10;

const RMM_MANAGED = ['managed', 'unmanaged'];

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id, or empty for none. Anything else in a link is ignored, so a bad link shows the unfiltered list rather than failing the query's validation. */
export const guidParam: ListParam<string> = {
  parse: ([raw]) => (raw === '' || GUID.test(raw) ? raw : undefined),
  serialize: (value) => [value],
};

export const ASSET_LIST_PARAMS: ListParams<AssetListValues> = {
  sourceId: textParam,
  status: textListParam,
  groupId: guidParam,
  ownership: choiceParam(['', 'client', 'msp']),
  custody: choiceParam(['', 'yes', 'no']),
  holderKind: textParam as ListParams<AssetListValues>['holderKind'],
  overdue: flagParam,
  acceptance: choiceParam(['', 'pending', 'accepted', 'declined', 'not_required']),
  audit: choiceParam(['', 'present', 'missing', 'never', 'stale90']),
  type: textListParam,
  agent: textListParam,
  clientId: guidParam,
};

export const NO_ASSET_FILTERS: AssetListValues = {
  sourceId: '',
  status: [],
  groupId: '',
  ownership: '',
  custody: '',
  holderKind: '',
  overdue: false,
  acceptance: '',
  audit: '',
  type: [],
  agent: [],
  clientId: '',
};

export function assetListValues(filters: AssetListViewFilters): AssetListValues {
  return {
    ...NO_ASSET_FILTERS,
    status: filters.statuses ?? [],
    type: filters.types ?? [],
    clientId: filters.clientIds?.[0] ?? '',
    agent: [...(filters.agentStatuses ?? []), ...(filters.rmmManaged ?? [])],
  };
}

export function toAssetViewFilters({ status, type, clientId, agent }: AssetListValues): AssetListViewFilters {
  return {
    statuses: status,
    types: type,
    clientIds: clientId ? [clientId] : [],
    agentStatuses: agent.filter((value) => !RMM_MANAGED.includes(value)),
    rmmManaged: agent.filter((value) => RMM_MANAGED.includes(value)),
  };
}

/** What the list opens with: a saved view, or the defaults. */
export function openAssetList(view: ListViewSummary<AssetListViewFilters> | null | undefined): AssetListLiveState & { state: ListState<AssetListValues> } {
  const start = { filters: {}, sort: DEFAULT_ASSET_LIST_SORT, pageSize: DEFAULT_ASSET_PAGE_SIZE };
  const live = view
    ? createAssetListViewAdapter({ defaultPageSize: DEFAULT_ASSET_PAGE_SIZE }).apply(view.settings, start)
    : start;
  return { ...live, state: { search: '', values: assetListValues(live.filters), sort: live.sort, page: 1, pageSize: live.pageSize } };
}

/** The state of the list as a server query. A filter the list does not offer now is left out of `values`. */
export function assetListQuery({ search, values, sort, page, pageSize }: Omit<ListState<unknown>, 'values'> & { values: Partial<AssetListValues> }): AssetQueryParams {
  const { sourceId, status, type, clientId, agent, groupId, ownership, custody, audit, holderKind, overdue, acceptance } = { ...NO_ASSET_FILTERS, ...values };
  const managed = agent.filter((value) => RMM_MANAGED.includes(value));
  const agentStatuses = agent.filter((value) => !RMM_MANAGED.includes(value));
  return {
    search: search.trim() || undefined,
    source_id: sourceId.trim() || undefined,
    statuses: status.length > 0 ? status : undefined,
    asset_types: type.length > 0 ? type : undefined,
    client_id: clientId || undefined,
    agent_statuses: agentStatuses.length > 0 ? agentStatuses : undefined,
    rmm_managed: managed.length === 1 ? managed[0] === 'managed' : undefined,
    group_id: groupId || undefined,
    ownership: ownership || undefined,
    in_custody: custody === '' ? undefined : custody === 'yes',
    last_audit_result: audit === '' || audit === 'stale90' ? undefined : audit,
    not_audited_days: audit === 'stale90' ? 90 : undefined,
    holder_kind: holderKind || undefined,
    checkout_overdue: overdue || undefined,
    checkout_acceptance_state: acceptance || undefined,
    // Patch/OS state lives on the per-type extension row.
    include_extension_data: true,
    sort_by: sort?.by,
    sort_direction: sort?.direction,
    page,
    limit: pageSize,
  };
}
