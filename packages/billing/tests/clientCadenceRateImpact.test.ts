import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rows: [] as any[], values: vi.fn(), joins: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_conn: unknown, tenant: string) => {
    expect(tenant).toBe('tenant-1');
    const query: any = {
      where: vi.fn(() => query),
      select: vi.fn(async () => mocks.rows),
    };
    return { table: () => query, tenantJoin: mocks.joins };
  },
}));
vi.mock('../../../shared/billingClients/contractMonthlyValue', () => ({
  getContractMonthlyFixedValuesByContract: mocks.values,
}));

import { getClientCadenceRateImpact } from '../../../shared/billingClients/clientCadenceLineFrequency';

const impact = () => getClientCadenceRateImpact({} as any, { tenant: 'tenant-1', clientId: 'client-1' });

describe('client cycle change per-period fees', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [];
    mocks.values.mockResolvedValue(new Map());
  });

  it('counts an Hourly cadence block and uses its block fee, not its hourly rate', async () => {
    mocks.rows = [{ contract_line_id: 'block', contract_line_type: 'Hourly',
      custom_rate: 15000, prepaid_issue_mode: 'cadence', prepaid_block_price: '90000' }];
    expect(await impact()).toEqual({ clientCadenceLineCount: 1, exampleLinePeriodCents: 90000 });
    expect(mocks.joins).toHaveBeenCalledWith(expect.anything(), 'contract_line_prepaid_blocks as pb',
      'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  });

  it('excludes consumption-issued blocks and ordinary hourly or usage charges', async () => {
    mocks.rows = [
      { contract_line_type: 'Hourly', custom_rate: 15000 },
      { contract_line_type: 'Hourly', prepaid_issue_mode: 'consumption', prepaid_block_price: 90000 },
      { contract_line_type: 'Usage', custom_rate: 2000 },
    ];
    expect(await impact()).toEqual({ clientCadenceLineCount: 0, exampleLinePeriodCents: null });
  });

  it('uses resolved fixed member valuation for the example and counts each fee line once', async () => {
    mocks.rows = [{ contract_line_id: 'mixed', contract_id: 'contract-1', contract_line_type: 'Fixed', custom_rate: 60000 },
      { contract_line_id: 'block', contract_line_type: 'Hourly', prepaid_issue_mode: 'cadence', prepaid_block_price: 90000 }];
    mocks.values.mockResolvedValue(new Map([['contract-1', { linePeriodCentsByLine: new Map([['mixed', 70000]]) }]]));
    expect(await impact()).toEqual({ clientCadenceLineCount: 2, exampleLinePeriodCents: 70000 });
  });

  it('keeps the warning count when the example fee is unavailable or zero', async () => {
    mocks.rows = [{ contract_line_type: 'Hourly', prepaid_issue_mode: 'cadence', prepaid_block_price: 0 }];
    expect(await impact()).toEqual({ clientCadenceLineCount: 1, exampleLinePeriodCents: null });
  });
});
