/**
 * Assets list URL state: the single source of truth for how the `/msp/assets`
 * list's filters, sort and paging are written to and read from the address bar,
 * and for the `returnFilters` round-trip into detail/edit pages.
 *
 * Pure on purpose: no React, no server imports. (The sibling `assetListFilters.ts`
 * is a server-only knex helper and must not be imported by client components.)
 */
import type { AssetQueryParams, CheckoutAcceptanceState, CheckoutHolderKind } from '@alga-psa/types';

export type AssetOwnershipFilter = '' | 'client' | 'msp';
export type AssetInCustodyFilter = '' | 'yes' | 'no';
export type AssetAuditFilter = '' | 'present' | 'missing' | 'never' | 'stale90';
export type AssetHolderKindFilter = '' | CheckoutHolderKind;
export type AssetOverdueFilter = '' | 'overdue';
export type AssetAcceptanceFilter = '' | CheckoutAcceptanceState;

export interface AssetListUrlState {
  search: string;
  sourceId: string;
  statuses: string[];
  types: string[];
  clientIds: string[];
  agentStatuses: string[];
  rmmManaged: string[];
  group: string;
  ownership: AssetOwnershipFilter;
  inCustody: AssetInCustodyFilter;
  audit: AssetAuditFilter;
  holderKind: AssetHolderKindFilter;
  overdue: AssetOverdueFilter;
  acceptance: AssetAcceptanceFilter;
  sortBy: string;
  sortDirection: 'asc' | 'desc';
  pageSize: number;
  page: number;
}

export interface AssetListUrlOptions {
  /** Checkout params (holderKind/overdue/acceptance) are only emitted/accepted when true. */
  checkoutEnabled?: boolean;
}

export const DEFAULT_ASSET_LIST_URL_STATE: AssetListUrlState = Object.freeze({
  search: '',
  sourceId: '',
  statuses: [],
  types: [],
  clientIds: [],
  agentStatuses: [],
  rmmManaged: [],
  group: '',
  ownership: '',
  inCustody: '',
  audit: '',
  holderKind: '',
  overdue: '',
  acceptance: '',
  sortBy: 'created_at',
  sortDirection: 'desc',
  pageSize: 10,
  page: 1,
}) as AssetListUrlState;

export const RETURN_FILTERS_PARAM = 'returnFilters';

const OWNERSHIP_VALUES = ['client', 'msp'] as const;
const IN_CUSTODY_VALUES = ['yes', 'no'] as const;
const AUDIT_VALUES = ['present', 'missing', 'never', 'stale90'] as const;
const HOLDER_KIND_VALUES = ['contact', 'user', 'location', 'asset', 'client'] as const;
const OVERDUE_VALUES = ['overdue'] as const;
const ACCEPTANCE_VALUES = ['not_required', 'pending', 'accepted', 'declined'] as const;
const SORT_DIRECTIONS = ['asc', 'desc'] as const;

/** Filter/sort/page params, in the stable order they are written. */
const LIST_PARAM_KEYS = [
  'search',
  'sourceId',
  'status',
  'type',
  'client',
  'agentStatus',
  'rmmManaged',
  'group',
  'ownership',
  'inCustody',
  'audit',
  'holderKind',
  'overdue',
  'acceptance',
  'sortBy',
  'sortDirection',
  'pageSize',
  'page',
] as const;

type SearchInput = URLSearchParams | string | Record<string, string | string[] | undefined | null>;

function toSearchParams(input: SearchInput): URLSearchParams {
  if (input instanceof URLSearchParams) return input;
  if (typeof input === 'string') return new URLSearchParams(input.startsWith('?') ? input.slice(1) : input);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value)) value.forEach((entry) => params.append(key, entry));
    else if (typeof value === 'string') params.set(key, value);
  }
  return params;
}

// Matches zod's `.guid()` (any 8-4-4-4-12 hex shape, no RFC version check), which is
// what `assetQuerySchema` requires for `client_id` and `group_id`.
const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function isGuid(value: string): boolean {
  return GUID_PATTERN.test(value);
}

function readList(params: URLSearchParams, key: string): string[] {
  const out: string[] = [];
  for (const raw of params.getAll(key)) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

function readGuid(params: URLSearchParams, key: string): string {
  const value = params.get(key)?.trim() ?? '';
  return isGuid(value) ? value : '';
}

function readEnum<T extends string>(params: URLSearchParams, key: string, allowed: readonly T[]): T | '' {
  const value = params.get(key);
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : '';
}

function readPositiveInt(params: URLSearchParams, key: string, fallback: number): number {
  const raw = params.get(key);
  if (raw === null || !/^\d+$/.test(raw.trim())) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function parseAssetListFilters(input: SearchInput, options: AssetListUrlOptions = {}): AssetListUrlState {
  const params = toSearchParams(input);
  const defaults = DEFAULT_ASSET_LIST_URL_STATE;
  const checkoutEnabled = options.checkoutEnabled === true;
  const sortDirection = params.get('sortDirection');
  const sortBy = params.get('sortBy')?.trim();

  return {
    search: params.get('search')?.trim() ?? defaults.search,
    sourceId: params.get('sourceId')?.trim() ?? defaults.sourceId,
    statuses: readList(params, 'status'),
    types: readList(params, 'type'),
    clientIds: readList(params, 'client').filter(isGuid),
    agentStatuses: readList(params, 'agentStatus'),
    rmmManaged: readList(params, 'rmmManaged').filter((value) => value === 'managed' || value === 'unmanaged'),
    group: readGuid(params, 'group'),
    ownership: readEnum(params, 'ownership', OWNERSHIP_VALUES),
    inCustody: readEnum(params, 'inCustody', IN_CUSTODY_VALUES),
    audit: readEnum(params, 'audit', AUDIT_VALUES),
    holderKind: checkoutEnabled ? readEnum(params, 'holderKind', HOLDER_KIND_VALUES) : '',
    overdue: checkoutEnabled ? readEnum(params, 'overdue', OVERDUE_VALUES) : '',
    acceptance: checkoutEnabled ? readEnum(params, 'acceptance', ACCEPTANCE_VALUES) : '',
    sortBy: sortBy || defaults.sortBy,
    sortDirection: (SORT_DIRECTIONS as readonly string[]).includes(sortDirection ?? '')
      ? (sortDirection as 'asc' | 'desc')
      : defaults.sortDirection,
    pageSize: readPositiveInt(params, 'pageSize', defaults.pageSize),
    page: readPositiveInt(params, 'page', defaults.page),
  };
}

/**
 * Writes only non-default, non-empty values, in a stable order. Never writes
 * `view`: the list-view hook owns that parameter and callers add it in the same
 * single history write.
 */
export function encodeAssetListFilters(
  state: AssetListUrlState,
  options: AssetListUrlOptions = {},
): URLSearchParams {
  const checkoutEnabled = options.checkoutEnabled === true;
  const defaults = DEFAULT_ASSET_LIST_URL_STATE;
  const params = new URLSearchParams();
  const setText = (key: string, value: string) => {
    if (value) params.set(key, value);
  };
  const setList = (key: string, values: string[]) => {
    if (values.length > 0) params.set(key, values.join(','));
  };

  setText('search', state.search.trim());
  setText('sourceId', state.sourceId.trim());
  setList('status', state.statuses);
  setList('type', state.types);
  setList('client', state.clientIds);
  setList('agentStatus', state.agentStatuses);
  setList('rmmManaged', state.rmmManaged);
  setText('group', state.group);
  setText('ownership', state.ownership);
  setText('inCustody', state.inCustody);
  setText('audit', state.audit);
  if (checkoutEnabled) {
    setText('holderKind', state.holderKind);
    setText('overdue', state.overdue);
    setText('acceptance', state.acceptance);
  }
  if (state.sortBy && state.sortBy !== defaults.sortBy) params.set('sortBy', state.sortBy);
  if (state.sortDirection !== defaults.sortDirection) params.set('sortDirection', state.sortDirection);
  if (state.pageSize !== defaults.pageSize) params.set('pageSize', String(state.pageSize));
  if (state.page !== defaults.page) params.set('page', String(state.page));
  return params;
}

/** True when any list filter/sort/page param is present (a pasted link states its own state). */
export function hasExplicitAssetListState(input: SearchInput): boolean {
  const params = toSearchParams(input);
  return LIST_PARAM_KEYS.some((key) => params.has(key));
}

/**
 * The existing list-state → API mapping, shared by the server page and the client
 * fetch so SSR and client cannot drift. UI array state stays arrays; the API
 * currently takes the first `status`/`client_id`/`agent_status`.
 */
export function buildAssetQueryParams(
  state: AssetListUrlState,
  overrides: Partial<AssetQueryParams> = {},
  options: AssetListUrlOptions = {},
): AssetQueryParams {
  const checkoutEnabled = options.checkoutEnabled === true;
  const rmmManaged =
    state.rmmManaged.length === 0
      ? undefined
      : state.rmmManaged.includes('managed') && state.rmmManaged.includes('unmanaged')
        ? undefined
        : state.rmmManaged.includes('managed');

  return {
    search: state.search || undefined,
    source_id: state.sourceId || undefined,
    status: state.statuses.length > 0 ? state.statuses[0] : undefined,
    asset_types: state.types.length > 0 ? state.types : undefined,
    client_id: state.clientIds.find(isGuid),
    agent_status: state.agentStatuses.length > 0 ? (state.agentStatuses[0] as AssetQueryParams['agent_status']) : undefined,
    rmm_managed: rmmManaged,
    group_id: isGuid(state.group) ? state.group : undefined,
    ownership: state.ownership || undefined,
    in_custody: state.inCustody === '' ? undefined : state.inCustody === 'yes',
    last_audit_result: state.audit === '' || state.audit === 'stale90' ? undefined : state.audit,
    not_audited_days: state.audit === 'stale90' ? 90 : undefined,
    holder_kind: checkoutEnabled && state.holderKind ? state.holderKind : undefined,
    checkout_overdue: checkoutEnabled && state.overdue === 'overdue' ? true : undefined,
    checkout_acceptance_state: checkoutEnabled && state.acceptance ? state.acceptance : undefined,
    include_extension_data: true,
    sort_by: state.sortBy,
    sort_direction: state.sortDirection,
    ...overrides,
  };
}

/**
 * `returnFilters` is itself a query string, so it is encoded exactly once here
 * (when placed in a href) and decoded exactly once on the way out.
 */
export function encodeReturnFilters(params: URLSearchParams | string): string {
  const query = typeof params === 'string' ? params : params.toString();
  return encodeURIComponent(query);
}

export function decodeReturnFilters(value: string | null | undefined): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

/**
 * Builds `/msp/assets/<id>[/edit][?returnFilters=<encoded once>]`. `returnFilters`
 * is the raw (un-encoded) list query string, e.g. `status=active&client=abc`.
 */
export function assetDetailHref(
  assetId: string,
  options: { edit?: boolean; returnFilters?: string | null } = {},
): string {
  // Two literal paths (not a computed suffix) so the route link-graph contract sees the edit page.
  const base = options.edit ? `/msp/assets/${assetId}/edit` : `/msp/assets/${assetId}`;
  return options.returnFilters ? `${base}?${RETURN_FILTERS_PARAM}=${encodeReturnFilters(options.returnFilters)}` : base;
}

/**
 * Reads the raw (decoded once) `returnFilters` query from a location search string
 * or a URLSearchParams (whose `get` already decodes once, so it is not decoded again).
 */
export function readReturnFiltersFromSearch(search: string | URLSearchParams | null | undefined): string {
  if (!search) return '';
  const params = typeof search === 'string' ? new URLSearchParams(search.startsWith('?') ? search.slice(1) : search) : search;
  return params.get(RETURN_FILTERS_PARAM) ?? '';
}

/**
 * The next `location.search` for the list: the encoded list state, plus every
 * param this module does not own (e.g. `intent`) and the `view` param.
 * `viewId` undefined keeps the current `view`; null drops it; a string sets it.
 * This is the one place the list URL is composed, so a view apply can write
 * filters and `view` together in a single history write.
 */
export function buildAssetListSearch(
  currentSearch: string,
  state: AssetListUrlState,
  options: AssetListUrlOptions & { viewId?: string | null } = {},
): string {
  const current = toSearchParams(currentSearch);
  const next = encodeAssetListFilters(state, options);
  const owned = new Set<string>(LIST_PARAM_KEYS);
  current.forEach((value, key) => {
    if (key !== 'view' && !owned.has(key)) next.append(key, value);
  });
  const viewId = options.viewId === undefined ? current.get('view') : options.viewId;
  if (viewId) next.set('view', viewId);
  const search = next.toString();
  return search ? `?${search}` : '';
}

/** Stable identity of the query the list fetches (paging excluded). */
export function assetListQueryKey(state: AssetListUrlState, options: AssetListUrlOptions = {}): string {
  const checkoutEnabled = options.checkoutEnabled === true;
  return JSON.stringify({
    search: state.search,
    sourceId: state.sourceId,
    status: state.statuses,
    type: state.types,
    client: state.clientIds,
    agentStatus: state.agentStatuses,
    rmmManaged: state.rmmManaged,
    group: state.group,
    ownership: state.ownership,
    inCustody: state.inCustody,
    audit: state.audit,
    holderKind: checkoutEnabled ? state.holderKind : '',
    overdue: checkoutEnabled ? state.overdue : '',
    acceptance: checkoutEnabled ? state.acceptance : '',
    pageSize: state.pageSize,
    sortBy: state.sortBy,
    sortDirection: state.sortDirection,
  });
}
