import { assetListViewFiltersSchema } from '@alga-psa/list-views';
import { createAssetListViewAdapter } from './assetListViewAdapter';
import { describe, expect, it } from 'vitest';
import { readListAddress, writeListAddress } from '@alga-psa/ui/lib/listAddress';
import { ASSET_LIST_PARAMS, assetListQuery, assetListValues, openAssetList, toAssetViewFilters } from './assetListAddress';

const { state: baseline } = openAssetList(null);
const read = (address: string) => readListAddress(new URLSearchParams(address), ASSET_LIST_PARAMS, baseline);

describe('the address of the asset list', () => {
  it('writes the chosen filters and reads the same back', () => {
    const state = { ...baseline, search: 'dock', values: { ...baseline.values, type: ['server', 'printer'], agent: ['offline', 'managed'], overdue: true, audit: 'stale90' as const } };
    const address = writeListAddress(new URLSearchParams(), ASSET_LIST_PARAMS, state, baseline);
    expect(read(address.toString())).toEqual(state);
    expect(writeListAddress(new URLSearchParams(), ASSET_LIST_PARAMS, baseline, baseline).toString()).toBe('');
  });

  it('asks the server for what the filters say', () => {
    expect(assetListQuery({ ...baseline, values: { ...baseline.values, agent: ['offline', 'managed'], custody: 'no', audit: 'stale90', status: ['active'] } }))
      .toMatchObject({ agent_status: 'offline', rmm_managed: true, in_custody: false, not_audited_days: 90, last_audit_result: undefined, status: 'active', page: 1, limit: 25 });
    // Both sides of the managed choice together leave nothing out.
    expect(assetListQuery({ ...baseline, values: { agent: ['managed', 'unmanaged'] } }).rmm_managed).toBeUndefined();
  });

  it('gives a saved view the filters it had, and takes them back', () => {
    const filters = { statuses: ['active'], types: ['server'], clientIds: ['c1'], agentStatuses: ['online'], rmmManaged: ['managed'] };
    expect(toAssetViewFilters(assetListValues(filters))).toEqual(filters);
  });

  it('restores column and advanced filters through a saved view and URL without dropping multi-select values', () => {
    const values = { ...baseline.values, status: ['active', 'retired'], agent: ['offline', 'online'],
      os: 'Windows 11', model: 'Latitude', patching: 'failed' as const, coverage: 'expired' as const,
      held_by: 'Rosa', overdue: true, audit: 'stale90' as const, ownership: 'client' as const, sourceId: 'RMM-1' };
    const sort = { by: 'model', direction: 'asc' as const };
    const adapter = createAssetListViewAdapter({ defaultPageSize: 25 });
    const saved = adapter.capture({ filters: toAssetViewFilters(values), pageSize: 100, sort });
    expect(assetListViewFiltersSchema.parse(saved.filters)).toEqual(saved.filters);
    const restored = adapter.apply(saved, { filters: {}, sort, pageSize: 25 });
    expect(assetListValues(restored.filters)).toEqual(values);
    const state = { ...baseline, values, sort, pageSize: 100 };
    expect(read(writeListAddress(new URLSearchParams(), ASSET_LIST_PARAMS, state, baseline).toString())).toEqual(state);
    expect(assetListQuery(state)).toMatchObject({
      statuses: values.status, agent_statuses: values.agent, status: undefined, agent_status: undefined,
      column_filters: { model: 'Latitude', os: 'Windows 11', patching: 'failed', coverage: 'expired', held_by: 'Rosa' },
      ownership: 'client', checkout_overdue: true, source_id: 'RMM-1', not_audited_days: 90,
      sort_by: 'model', sort_direction: 'asc', limit: 100,
    });
  });
});
