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
      .toMatchObject({ agent_statuses: ['offline'], rmm_managed: true, in_custody: false, not_audited_days: 90, last_audit_result: undefined, statuses: ['active'], page: 1, limit: 10 });
    // Both sides of the managed choice together leave nothing out.
    expect(assetListQuery({ ...baseline, values: { agent: ['managed', 'unmanaged'] } }).rmm_managed).toBeUndefined();
  });

  it('asks the server for every ticked status and agent state', () => {
    expect(assetListQuery({ ...baseline, values: { ...baseline.values, status: ['active', 'in_repair'], agent: ['online', 'managed', 'offline'] } }))
      .toMatchObject({ statuses: ['active', 'in_repair'], agent_statuses: ['online', 'offline'], rmm_managed: true });
    expect(assetListQuery(baseline)).toMatchObject({ statuses: undefined, agent_statuses: undefined });
  });

  it('gives a saved view the filters it had, and takes them back', () => {
    const filters = { statuses: ['active'], types: ['server'], clientIds: ['c1'], agentStatuses: ['online'], rmmManaged: ['managed'] };
    expect(toAssetViewFilters(assetListValues(filters))).toEqual(filters);
  });
});
