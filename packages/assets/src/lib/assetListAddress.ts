import type { AssetListViewFilters } from '@alga-psa/list-views';
import type { AssetQueryParams, CheckoutAcceptanceState, CheckoutHolderKind, ListViewSummary } from '@alga-psa/types';
import { choiceParam, flagParam, textListParam, textParam, type ListParams, type ListState } from '@alga-psa/ui/lib/listAddress';
import { createAssetListViewAdapter, DEFAULT_ASSET_LIST_SORT, type AssetListLiveState } from './assetListViewAdapter';

/** What the page and the asset list agree on, so that the server loads the rows the list then asks for. */
export const ASSET_TEXT_FILTERS = [
  'name', 'asset_tag', 'serial_number', 'manufacturer', 'model', 'location', 'contact_name', 'group', 'details', 'os',
] as const;

export interface AssetListValues extends Record<typeof ASSET_TEXT_FILTERS[number], string> {
  held_by: string;
  coverage: '' | NonNullable<AssetListViewFilters['coverage']>;
  patching: '' | NonNullable<AssetListViewFilters['patching']>;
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

export const DEFAULT_ASSET_PAGE_SIZE = 25;

const RMM_MANAGED = ['managed', 'unmanaged'];

export const ASSET_LIST_PARAMS: ListParams<AssetListValues> = {
  ...Object.fromEntries(ASSET_TEXT_FILTERS.map(key => [key, textParam])) as Record<typeof ASSET_TEXT_FILTERS[number], typeof textParam>,
  held_by: textParam,
  coverage: choiceParam(['', 'covered', 'expired', 'missing']),
  patching: choiceParam(['', 'failed', 'pending', 'current', 'missing']),
  sourceId: textParam,
  status: textListParam,
  groupId: textParam,
  ownership: choiceParam(['', 'client', 'msp']),
  custody: choiceParam(['', 'yes', 'no']),
  holderKind: textParam as ListParams<AssetListValues>['holderKind'],
  overdue: flagParam,
  acceptance: choiceParam(['', 'pending', 'accepted', 'declined', 'not_required']),
  audit: choiceParam(['', 'present', 'missing', 'never', 'stale90']),
  type: textListParam,
  agent: textListParam,
  clientId: textParam,
};

export const NO_ASSET_FILTERS: AssetListValues = {
  ...Object.fromEntries(ASSET_TEXT_FILTERS.map(key => [key, ''])) as Record<typeof ASSET_TEXT_FILTERS[number], string>,
  held_by: '',
  coverage: '',
  patching: '',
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
  const { statuses, types, clientIds, agentStatuses, rmmManaged, ...columns } = filters;
  return {
    ...NO_ASSET_FILTERS,
    ...columns,
    status: statuses ?? [],
    type: types ?? [],
    clientId: clientIds?.[0] ?? '',
    agent: [...(agentStatuses ?? []), ...(rmmManaged ?? [])],
  };
}

export function toAssetViewFilters({ status, type, clientId, agent, ...columns }: AssetListValues): AssetListViewFilters {
  return {
    ...Object.fromEntries(Object.entries(columns).filter(([, value]) => Boolean(value))),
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
    status: status.length === 1 ? status[0] : undefined,
    statuses: status.length > 1 ? status : undefined,
    column_filters: Object.fromEntries(([...ASSET_TEXT_FILTERS, 'held_by', 'coverage', 'patching'] as const).flatMap(key => {
      const value = values[key];
      return typeof value === 'string' && value.trim() ? [[key, value.trim()]] : [];
    })),
    asset_types: type.length > 0 ? type : undefined,
    client_id: clientId || undefined,
    agent_status: agentStatuses.length === 1 ? agentStatuses[0] as AssetQueryParams['agent_status'] : undefined,
    agent_statuses: agentStatuses.length > 1 ? agentStatuses : undefined,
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
    inventory_only: true,
    sort_by: sort?.by,
    sort_direction: sort?.direction,
    page,
    limit: pageSize,
  };
}
