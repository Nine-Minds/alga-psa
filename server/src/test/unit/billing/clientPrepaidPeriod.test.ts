import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import { queryClientPrepaidPeriod } from '../../../../../packages/reporting/src/lib/clientMetrics/clientPrepaidPeriod';

const state = vi.hoisted(() => ({
  rows: [] as any[], allowance: {} as any, cadence: 'monthly',
  members: [] as { bucket_id: string; service_id: string; service_name: string }[],
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(),
  tenantDb: () => ({ tenantJoin: vi.fn(), table: query }),
}));
vi.mock('@alga-psa/shared/billingClients/hourBlockService', () => ({ blockOwnerAtDate: vi.fn() }));
vi.mock('@alga-psa/shared/billingClients/bucketUsageService', async (original) => ({
  ...await original<any>(),
  computePoolContributionsByService: vi.fn(async () => []),
  calculatePeriod: vi.fn(async (_conn, _tenant, _client, _line, date) => {
    const start = state.cadence === 'quarterly' ? '2026-01-01' : `${date.slice(0, 7)}-01`;
    return { periodStart: Temporal.PlainDate.from(start),
      periodEnd: Temporal.PlainDate.from(start).add({ months: state.cadence === 'quarterly' ? 3 : 1 }).subtract({ days: 1 }),
      billingFrequency: state.cadence, storedFrequencyWindow: null };
  }),
}));

// Predicate-aware retained ledger reads exercise the real billing window
// reconciliation, including history outside the selected reporting interval.
function query(table: string) {
  let rows = table.startsWith('bucket_usage') ? [...state.rows]
    : table.startsWith('client_contracts') ? [state.allowance]
    : table.startsWith('contract_line_bucket_services') ? [...state.members] : [];
  const builder: any = {
    where: (key: any, op?: any, value?: any) => {
      if (typeof key === 'function') return builder;
      if (typeof key === 'object') {
        for (const [column, expected] of Object.entries(key)) builder.where(column, expected);
      } else {
        const column = key.split('.').at(-1);
        rows = rows.filter(row => {
          const left = row[column];
          return value === undefined ? left === op : op === '<=' ? left <= value : left >= value;
        });
      }
      return builder;
    },
    andWhere: (...args: any[]) => builder.where(...args),
    whereIn: (key: string, values: string[]) => {
      const column = key.split('.').at(-1)!;
      rows = rows.filter(row => values.includes(row[column]));
      return builder;
    },
    whereNotNull: () => builder,
    leftJoin: () => builder,
    orderBy: (key: string, direction = 'asc') => {
      const column = key.split('.').at(-1)!;
      rows.sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (direction === 'desc' ? -1 : 1));
      return builder;
    },
    select: () => builder,
    then: (resolve: (value: any[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(rows.map(row => ({ ...row }))).then(resolve, reject),
    first: async () => rows[0],
  };
  return builder;
}

const retained = (overrides = {}) => ({ tenant: 'tenant', client_id: 'client', bucket_id: 'bucket',
  contract_line_id: 'line', usage_id: 'recorded', period_start: '2026-01-01', period_end: '2026-01-31',
  total_minutes: 600, minutes_used: 180, rolled_over_minutes: 60, ...overrides });
const report = (fromDay = '2026-02-01', toDay = '2026-02-28') => queryClientPrepaidPeriod({} as any, 'tenant', 'client', {
  fromDay, toDay, from: new Date(`${fromDay}T00:00:00Z`),
  to: new Date(`${Temporal.PlainDate.from(toDay).add({ days: 1 })}T00:00:00Z`),
} as any);

beforeEach(() => {
  state.cadence = 'monthly';
  state.allowance = { client_id: 'client', bucket_id: 'bucket', contract_line_id: 'line',
    total_minutes: 600, allow_rollover: true, is_active: true, start_date: '2026-01-01' };
  state.rows = [retained()];
  state.members = [];
});

describe('unused service-summary allowances', () => {
  it('labels an unused unnamed pool with its first service by ID', async () => {
    state.allowance.contract_line_name = 'Managed Support';
    state.members = [
      { bucket_id: 'bucket', service_id: '2', service_name: 'Backup' },
      { bucket_id: 'bucket', service_id: '1', service_name: 'Help Desk' },
    ];
    expect(await report()).toEqual([expect.objectContaining({
      label: 'Managed Support - Help Desk', serviceName: 'Help Desk', usedHours: 0,
    })]);
  });

  it('ignores foreign ledgers for reuse and legacy window conflicts on a shared contract', async () => {
    state.cadence = 'quarterly';
    state.rows.push(retained({ client_id: 'other', usage_id: 'foreign', rolled_over_minutes: 300,
      period_start: '2026-02-01', period_end: '2026-02-28' }));
    expect(await report()).toEqual([expect.objectContaining({
      bucketKey: 'pool:bucket:2026-02-01', rolloverHours: 7, remainingHours: 17,
    })]);
    state.rows.shift();
    expect(await report()).toEqual([expect.objectContaining({
      bucketKey: 'pool:bucket:2026-01-01', rolloverHours: 0, remainingHours: 10,
    })]);
  });

  it('carries unused base from a retained period outside the report, without compounding rollover', async () => {
    expect(await report()).toEqual([expect.objectContaining({ purchasedHours: 10, usedHours: 0, rolloverHours: 7, remainingHours: 17 })]);
    expect(state.rows).toEqual([retained()]);
  });
  it.each([
    ['disabled', false, [retained()], 0],
    ['overdrawn', true, [retained({ minutes_used: 660 })], 0],
    ['gap', true, [retained({ period_start: '2025-12-01', period_end: '2025-12-31' })], 0],
    ['empty history', true, [], 0],
  ])('does not invent carry with %s', async (_name, enabled, rows, expected) => {
    state.allowance.allow_rollover = enabled;
    state.rows = rows as any[];
    expect((await report())[0].rolloverHours).toBe(expected);
  });
  it('reports an unknown balance, not a failure, where recorded periods conflict with the cadence', async () => {
    // The only ledger row starts mid-quarter and has no recognisable cadence,
    // so the resolver refuses January; February onwards is recorded.
    state.cadence = 'quarterly';
    state.rows = [retained({ period_start: '2026-02-10', period_end: '2026-03-31' })];
    const result = await report('2026-01-01', '2026-03-31');
    expect(result).toHaveLength(2);
    expect(result.find(row => row.periodStart === '2026-01-01')).toMatchObject({
      periodEnd: '2026-02-09', purchasedHours: 10, usedHours: null, remainingHours: null, rolloverHours: null,
    });
    expect(result.find(row => row.periodStart === '2026-02-10')).toMatchObject({ usedHours: 3, rolloverHours: 1 });
  });
  it.each(['2026-01-01', '2026-02-01'])('preserves monthly allowances under quarterly cadence from %s', async from => {
    state.cadence = 'quarterly';
    const result = await report(from, '2026-03-31');
    expect(result.map(row => [row.periodStart, row.periodEnd])).toEqual([
      ...(from === '2026-01-01' ? [['2026-01-01', '2026-01-31']] : []),
      ['2026-02-01', '2026-02-28'], ['2026-03-01', '2026-03-31'],
    ]);
    expect(result.find(row => row.periodStart === '2026-02-01')).toMatchObject({ remainingHours: 17, rolloverHours: 7 });
    expect(state.rows).toEqual([retained()]);
  });
});
