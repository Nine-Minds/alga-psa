import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: [] as any[],
  values: vi.fn(),
  joins: vi.fn(),
  tables: [] as string[],
  predicates: [] as unknown[][],
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_conn: unknown, tenant: string) => {
    expect(tenant).toBe('tenant-1');
    const query: any = {};
    for (const method of ['where', 'andWhere', 'whereNull', 'orWhere', 'whereNotNull', 'distinct']) {
      query[method] = (...args: unknown[]) => {
        mocks.predicates.push([method, ...args]);
        // The system-managed-default exclusion is a nested builder.
        if (typeof args[0] === 'function') (args[0] as (builder: unknown) => void)(query);
        return query;
      };
    }
    query.select = async () => mocks.rows;
    return {
      table: (name: string) => {
        mocks.tables.push(name);
        return query;
      },
      tenantJoin: mocks.joins,
    };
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
    mocks.tables.length = 0;
    mocks.predicates.length = 0;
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

  // The confirmation states that each counted line will charge its full rate
  // every new period. That is false of a line the engine never bills, so the
  // count — and the example amount it offers — read the engine's live-line
  // definition: assignment, contract header and line all active.
  it('counts only the lines the engine considers live', async () => {
    await impact();
    expect(mocks.tables[0]).toBe('client_contracts as cc');
    expect(mocks.joins).toHaveBeenCalledWith(expect.anything(), 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
    expect(mocks.joins).toHaveBeenCalledWith(expect.anything(), 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');
    for (const predicate of [
      ['where', 'cc.is_active', true],
      ['where', 'ct.is_active', true],
      ['where', 'cl.is_active', true],
      ['where', 'cl.cadence_owner', 'client'],
      ['whereNotNull', 'cl.billing_timing'],
      ['andWhere', 'cc.client_id', 'client-1'],
    ]) {
      expect(mocks.predicates).toContainEqual(predicate);
    }
    // One row per line even when a contract is assigned to the client twice.
    expect(mocks.predicates).toContainEqual(['distinct']);
  });
});
