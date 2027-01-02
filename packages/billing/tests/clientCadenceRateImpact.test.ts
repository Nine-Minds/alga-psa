import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: [] as any[],
  values: vi.fn(),
  joins: vi.fn(),
  tables: [] as string[],
  predicates: [] as unknown[][],
  profileCycles: new Map<string, string>(),
  blockPrices: new Map<string, number>(),
  termsCalls: [] as unknown[][],
}));
vi.mock('../../../shared/billingClients/billingProfileCadence', () => ({
  loadLineCycleOverrides: async () => mocks.profileCycles,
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
vi.mock('../../../shared/billingClients/prepaidBlockPrice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../shared/billingClients/prepaidBlockPrice')>()),
  loadPrepaidBlockPriceTerms: async (_conn: unknown, tenant: string, lineIds: string[]) => {
    mocks.termsCalls.push([tenant, lineIds]);
    return new Map([...mocks.blockPrices].filter(([lineId]) => lineIds.includes(lineId)).map(([lineId, price]) => [lineId, {
      contractLineId: lineId, blockMinutes: 600, storedPrice: price, provenance: 'custom' as const,
      soldAsServiceId: null, catalogPrices: [], schedules: [],
    }]));
  },
}));

import { getClientCadenceRateImpact } from '../../../shared/billingClients/clientCadenceLineFrequency';

const impact = (asOfDate?: string) => getClientCadenceRateImpact({} as any, {
  tenant: 'tenant-1', clientId: 'client-1', asOfDate,
});

describe('client cycle change per-period fees', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [];
    mocks.profileCycles.clear();
    mocks.blockPrices.clear();
    mocks.termsCalls.length = 0;
    mocks.tables.length = 0;
    mocks.predicates.length = 0;
    mocks.values.mockResolvedValue(new Map());
  });

  it('counts an Hourly cadence block and uses its block fee, not its hourly rate', async () => {
    mocks.rows = [{ contract_line_id: 'block', contract_line_type: 'Hourly',
      custom_rate: 15000, prepaid_issue_mode: 'cadence' }];
    mocks.blockPrices.set('block', 90000);
    expect(await impact('2026-12-02')).toEqual({ clientCadenceLineCount: 1, exampleLinePeriodCents: 90000 });
    expect(mocks.termsCalls).toEqual([['tenant-1', ['block']]]);
    expect(mocks.joins).toHaveBeenCalledWith(expect.anything(), 'contract_line_prepaid_blocks as pb',
      'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  });

  it('excludes a line that bills on the cycle of its billing profile', async () => {
    mocks.rows = [{ contract_line_id: 'block', contract_line_type: 'Hourly',
      custom_rate: 15000, prepaid_issue_mode: 'cadence' }];
    mocks.blockPrices.set('block', 90000);
    mocks.profileCycles.set('block', 'quarterly');
    expect(await impact()).toMatchObject({ clientCadenceLineCount: 0 });
  });

  it('excludes consumption-issued blocks and ordinary hourly or usage charges', async () => {
    mocks.rows = [
      { contract_line_type: 'Hourly', custom_rate: 15000 },
      { contract_line_type: 'Hourly', prepaid_issue_mode: 'consumption' },
      { contract_line_type: 'Usage', custom_rate: 2000 },
    ];
    expect(await impact()).toEqual({ clientCadenceLineCount: 0, exampleLinePeriodCents: null });
  });

  it('uses resolved fixed member valuation for the example and counts each fee line once', async () => {
    mocks.rows = [{ contract_line_id: 'mixed', contract_id: 'contract-1', contract_line_type: 'Fixed', custom_rate: 60000 },
      { contract_line_id: 'block', contract_line_type: 'Hourly', prepaid_issue_mode: 'cadence' }];
    mocks.blockPrices.set('block', 90000);
    mocks.values.mockResolvedValue(new Map([['contract-1', { linePeriodCentsByLine: new Map([['mixed', 70000]]) }]]));
    expect(await impact()).toEqual({ clientCadenceLineCount: 2, exampleLinePeriodCents: 70000 });
  });

  it('keeps the warning count when the example fee is unavailable or zero', async () => {
    mocks.rows = [{ contract_line_id: 'block', contract_line_type: 'Hourly', prepaid_issue_mode: 'cadence' }];
    mocks.blockPrices.set('block', 0);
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

  it('excludes ended coverage at the change boundary without excluding future starts', async () => {
    await impact('2026-12-02');
    expect(mocks.predicates).toContainEqual(['whereNull', 'cc.end_date']);
    expect(mocks.predicates).toContainEqual(['orWhere', 'cc.end_date', '>=', '2026-12-02']);
    expect(mocks.predicates).toContainEqual(['whereNull', 'cl.end_date']);
    expect(mocks.predicates).toContainEqual(['orWhere', 'cl.end_date', '>', '2026-12-02']);
    expect(mocks.predicates.some(([, column]) => column === 'cc.start_date' || column === 'cl.start_date')).toBe(false);
  });

  it('uses today for an immediate cycle change', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await impact();
    expect(mocks.predicates).toContainEqual(['orWhere', 'cc.end_date', '>=', today]);
    expect(mocks.predicates).toContainEqual(['orWhere', 'cl.end_date', '>', today]);
  });
});
