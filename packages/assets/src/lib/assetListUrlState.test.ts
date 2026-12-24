import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ASSET_LIST_URL_STATE,
  assetDetailHref,
  assetListQueryKey,
  buildAssetListSearch,
  buildAssetQueryParams,
  decodeReturnFilters,
  encodeAssetListFilters,
  encodeReturnFilters,
  hasExplicitAssetListState,
  parseAssetListFilters,
  readReturnFiltersFromSearch,
  type AssetListUrlState,
} from './assetListUrlState';
import { assetQuerySchema } from './schemas/asset.schema';

const C1 = '7e57a55e-0000-4000-8000-000000000001';
const C2 = '7e57a55e-0000-4000-8000-000000000002';
const G1 = '7e57a55e-0000-4000-8000-0000000000a1';

const FULL: AssetListUrlState = {
  search: 'laptop 50%',
  sourceId: 'SRC-1',
  statuses: ['active', 'spare'],
  types: ['workstation', 'server'],
  clientIds: [C1, C2],
  agentStatuses: ['online'],
  rmmManaged: ['managed'],
  group: G1,
  ownership: 'msp',
  inCustody: 'yes',
  audit: 'stale90',
  holderKind: 'user',
  overdue: 'overdue',
  acceptance: 'pending',
  sortBy: 'name',
  sortDirection: 'asc',
  pageSize: 25,
  page: 3,
};
const ON = { checkoutEnabled: true };

describe('assetListUrlState', () => {
  it('round-trips every field', () => {
    const params = encodeAssetListFilters(FULL, ON);
    expect(parseAssetListFilters(params, ON)).toEqual(FULL);
  });

  it('omits defaults and empty values, and never writes view', () => {
    expect(encodeAssetListFilters(DEFAULT_ASSET_LIST_URL_STATE, ON).toString()).toBe('');
    expect(encodeAssetListFilters(FULL, ON).has('view')).toBe(false);
  });

  it('writes parameters in a stable order with comma-joined arrays', () => {
    const keys = Array.from(encodeAssetListFilters(FULL, ON).keys());
    expect(keys).toEqual([
      'search', 'sourceId', 'status', 'type', 'client', 'agentStatus', 'rmmManaged', 'group', 'ownership',
      'inCustody', 'audit', 'holderKind', 'overdue', 'acceptance', 'sortBy', 'sortDirection', 'pageSize', 'page',
    ]);
    expect(encodeAssetListFilters(FULL, ON).get('status')).toBe('active,spare');
  });

  it('accepts repeated params, comma lists, strings and records', () => {
    expect(parseAssetListFilters('status=a&status=b,c').statuses).toEqual(['a', 'b', 'c']);
    expect(parseAssetListFilters('?type=server').types).toEqual(['server']);
    expect(parseAssetListFilters({ status: ['a', 'b'], client: C1, page: undefined }).clientIds).toEqual([C1]);
  });

  it('ignores invalid enum and number values instead of throwing', () => {
    const state = parseAssetListFilters(
      'ownership=bogus&inCustody=maybe&audit=x&sortDirection=up&page=0&pageSize=-5&rmmManaged=managed,wat',
      ON,
    );
    expect(state).toEqual({ ...DEFAULT_ASSET_LIST_URL_STATE, rmmManaged: ['managed'] });
    expect(parseAssetListFilters('page=abc&pageSize=1.5').page).toBe(1);
  });

  it('gates checkout params on checkoutEnabled in both directions', () => {
    expect(encodeAssetListFilters(FULL).has('holderKind')).toBe(false);
    expect(encodeAssetListFilters(FULL).has('overdue')).toBe(false);
    const parsed = parseAssetListFilters('holderKind=user&overdue=overdue&acceptance=pending&status=active');
    expect(parsed.holderKind).toBe('');
    expect(parsed.overdue).toBe('');
    expect(parsed.acceptance).toBe('');
    expect(parsed.statuses).toEqual(['active']);
    expect(parseAssetListFilters('holderKind=user&acceptance=bogus', ON)).toMatchObject({ holderKind: 'user', acceptance: '' });
  });

  it('detects explicit list state', () => {
    expect(hasExplicitAssetListState('')).toBe(false);
    expect(hasExplicitAssetListState('view=v1&intent=new-asset')).toBe(false);
    expect(hasExplicitAssetListState('?status=active')).toBe(true);
    expect(hasExplicitAssetListState({ page: '2' })).toBe(true);
  });

  describe('non-GUID client/group values', () => {
    const bad = 'client=not-a-uuid,' + C1 + '&group=bogus';

    it('drops them while keeping valid entries in order without duplicates', () => {
      const parsed = parseAssetListFilters(bad);
      expect(parsed.clientIds).toEqual([C1]);
      expect(parsed.group).toBe('');
      expect(parseAssetListFilters(`client=${C2},x,${C1},${C2}`).clientIds).toEqual([C2, C1]);
    });

    it('keeps a valid group', () => {
      expect(parseAssetListFilters(`group=${G1}`).group).toBe(G1);
    });

    it('rewrites the address bar without the bad values', () => {
      const search = buildAssetListSearch('?client=not-a-uuid&group=bogus', parseAssetListFilters('client=not-a-uuid&group=bogus'));
      expect(search).toBe('');
      const kept = buildAssetListSearch(`?${bad}`, parseAssetListFilters(bad));
      expect(kept).toBe(`?client=${C1}`);
    });

    it('produces API params that pass assetQuerySchema', () => {
      const params = buildAssetQueryParams(parseAssetListFilters(bad));
      expect(params.client_id).toBe(C1);
      expect(params.group_id).toBeUndefined();
      expect(assetQuerySchema.safeParse(params).success).toBe(true);
    });

    it('guards state that never went through the parser', () => {
      const params = buildAssetQueryParams({ ...DEFAULT_ASSET_LIST_URL_STATE, clientIds: ['abc', C2], group: 'bogus' });
      expect(params.client_id).toBe(C2);
      expect(params.group_id).toBeUndefined();
    });
  });

  describe('buildAssetQueryParams', () => {
    it('maps the existing list semantics', () => {
      const params = buildAssetQueryParams(FULL, { page: 3, limit: 25 }, ON);
      expect(params).toMatchObject({
        search: 'laptop 50%',
        source_id: 'SRC-1',
        status: 'active',
        asset_types: ['workstation', 'server'],
        client_id: C1,
        agent_status: 'online',
        rmm_managed: true,
        group_id: G1,
        ownership: 'msp',
        in_custody: true,
        last_audit_result: undefined,
        not_audited_days: 90,
        holder_kind: 'user',
        checkout_overdue: true,
        checkout_acceptance_state: 'pending',
        include_extension_data: true,
        sort_by: 'name',
        sort_direction: 'asc',
        page: 3,
        limit: 25,
      });
    });

    it('treats both rmm values as no filter, unmanaged as false, and audit verdicts directly', () => {
      expect(buildAssetQueryParams({ ...FULL, rmmManaged: ['managed', 'unmanaged'] }).rmm_managed).toBeUndefined();
      expect(buildAssetQueryParams({ ...FULL, rmmManaged: ['unmanaged'] }).rmm_managed).toBe(false);
      expect(buildAssetQueryParams({ ...FULL, audit: 'never' })).toMatchObject({ last_audit_result: 'never', not_audited_days: undefined });
    });

    it('drops checkout filters unless checkoutEnabled', () => {
      const params = buildAssetQueryParams(FULL);
      expect(params.holder_kind).toBeUndefined();
      expect(params.checkout_overdue).toBeUndefined();
      expect(params.checkout_acceptance_state).toBeUndefined();
    });
  });

  describe('returnFilters', () => {
    const raw = `status=active&client=${C1}&search=a%26b`;

    it('encodes exactly once and decodes exactly once', () => {
      const href = assetDetailHref('asset-1', { returnFilters: raw });
      expect(href).toBe(`/msp/assets/asset-1?returnFilters=${encodeURIComponent(raw)}`);
      expect(href.split('?')[1].match(/%2526/g)).toBeTruthy(); // the inner %26 was encoded once more, not twice
      const query = new URL(href, 'http://x').searchParams.get('returnFilters');
      expect(query).toBe(raw);
      expect(readReturnFiltersFromSearch(href.split('?')[1])).toBe(raw);
      expect(decodeReturnFilters(encodeReturnFilters(raw))).toBe(raw);
      expect(parseAssetListFilters(query!).search).toBe('a&b');
    });

    it('builds detail and edit hrefs, with and without filters', () => {
      expect(assetDetailHref('a1')).toBe('/msp/assets/a1');
      expect(assetDetailHref('a1', { edit: true })).toBe('/msp/assets/a1/edit');
      expect(assetDetailHref('a1', { edit: true, returnFilters: '' })).toBe('/msp/assets/a1/edit');
      expect(assetDetailHref('a1', { edit: true, returnFilters: 'status=x' })).toBe('/msp/assets/a1/edit?returnFilters=status%3Dx');
    });

    it('reads from search strings and URLSearchParams, and tolerates bad input', () => {
      expect(readReturnFiltersFromSearch(new URLSearchParams({ returnFilters: raw }))).toBe(raw);
      expect(readReturnFiltersFromSearch(null)).toBe('');
      expect(decodeReturnFilters('%E0%A4%A')).toBe('');
      expect(decodeReturnFilters(null)).toBe('');
    });
  });

  describe('buildAssetListSearch', () => {
    it('keeps unrelated params and view by default, sets or drops view on request', () => {
      const state = { ...DEFAULT_ASSET_LIST_URL_STATE, statuses: ['active'] };
      expect(buildAssetListSearch('?view=v1&intent=new-asset&status=old', state)).toBe('?status=active&intent=new-asset&view=v1');
      expect(buildAssetListSearch('?view=v1', state, { viewId: 'v2' })).toBe('?status=active&view=v2');
      expect(buildAssetListSearch('?view=v1', state, { viewId: null })).toBe('?status=active');
      expect(buildAssetListSearch('?status=old', DEFAULT_ASSET_LIST_URL_STATE)).toBe('');
    });
  });

  it('query key ignores paging and checkout params when checkout is off', () => {
    const a = assetListQueryKey({ ...FULL, page: 1 });
    expect(assetListQueryKey({ ...FULL, page: 9 })).toBe(a);
    expect(assetListQueryKey({ ...FULL, holderKind: '' })).toBe(a);
    expect(assetListQueryKey({ ...FULL, holderKind: '' }, ON)).not.toBe(assetListQueryKey(FULL, ON));
  });
});
