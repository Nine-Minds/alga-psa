import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unused allowances have to read the same in Contract Reports and in the Client
 * Service Summary.
 *
 * `bucket_usage` rows are written lazily, so the first read of a fresh period
 * finds no ledger row at all and the hours carried in from the previous period
 * are stored nowhere. Defaulting that carry to zero made a ten-hour allowance
 * with seven unused hours show seventeen available hours in the summary and ten
 * here. Both now resolve the window through the one read-only helper,
 * `readBucketPeriod`.
 */

const createTenantKnex = vi.fn();
const readBucketPeriod = vi.fn();

const poolRow = (overrides: Record<string, unknown> = {}) => ({
  contract_id: 'contract-1',
  contract_name: 'Acme Managed Services',
  client_id: 'client-1',
  client_name: 'Acme',
  bucket_id: 'bucket-1',
  contract_line_id: 'line-1',
  allow_rollover: true,
  pool_total_minutes: 600,
  assignment_client_id: 'client-1',
  client_contract_id: 'assignment-1',
  used_minutes: null,
  overage_minutes: null,
  rolled_over_minutes: null,
  ...overrides,
});

let rows: any[] = [];

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: (...args: any[]) => createTenantKnex(...args),
    tenantDb: (conn: any) => ({
      table: (t: string) => conn(t),
      subquery: (t: string) => conn(t),
      unscoped: (t: string) => conn(t),
      tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
        o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    }),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({ reportAccessRefusal: vi.fn(async () => null) }));
vi.mock('@alga-psa/reporting/lib/reports/clientScope', () => ({
  clientScopedTenantDb: async (knex: any) => ({
    table: (t: string) => knex(t),
    subquery: (t: string) => knex(t),
    unscoped: (t: string) => knex(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));
vi.mock('@alga-psa/reporting/lib/clientMetrics/readBucketPeriod', () => ({
  readBucketPeriod: (...args: any[]) => readBucketPeriod(...args),
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrlsBatch: async () => new Map() }));

function buildThenableQuery(result: () => any[]) {
  const builder: any = {};
  for (const method of ['where', 'whereIn', 'whereNotIn', 'whereRaw', 'whereNull', 'whereNotNull', 'orderBy', 'join', 'leftJoin', 'groupBy', 'select', 'sum', 'max']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.andWhere = vi.fn((arg: any) => {
    if (typeof arg === 'function') arg.call(builder, builder);
    return builder;
  });
  builder.then = (onFulfilled: any, onRejected: any) => Promise.resolve(result()).then(onFulfilled, onRejected);
  builder.catch = (onRejected: any) => Promise.resolve(result()).catch(onRejected);
  builder.finally = (handler: any) => Promise.resolve(result()).finally(handler);
  return builder;
}

async function runReport() {
  const { getBucketUsageReport } = await import('@alga-psa/billing/actions/contractReportActions');
  return (await getBucketUsageReport()) as any[];
}

describe('bucket usage carries unused allowances like the service summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    const knex: any = vi.fn(() => buildThenableQuery(() => rows));
    knex.raw = vi.fn((sql: string) => sql);
    createTenantKnex.mockResolvedValue({ knex });
  });

  it('adds the inferred carry to capacity when the period has no ledger row yet', async () => {
    rows = [poolRow()];
    readBucketPeriod.mockResolvedValue({
      inferred: true,
      period_start: '2026-12-01',
      period_end: '2026-12-31',
      minutes_used: 0,
      rolled_over_minutes: 420,
    });

    const [row] = await runReport();

    // 10 purchased hours + 7 carried forward, exactly what the summary reports.
    expect(row.total_hours).toBe(17);
    expect(row.remaining_hours).toBe(17);
    expect(row.used_hours).toBe(0);
    expect(row.overage_hours).toBe(0);
    expect(readBucketPeriod).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      'client-1',
      { bucket_id: 'bucket-1', contract_line_id: 'line-1', total_minutes: 600, allow_rollover: true },
      expect.any(String),
      'assignment-1',
    );
  });

  it('keeps a retained ledger row authoritative and never re-infers it', async () => {
    rows = [poolRow({ used_minutes: 300, rolled_over_minutes: 60, overage_minutes: 0 })];

    const [row] = await runReport();

    expect(readBucketPeriod).not.toHaveBeenCalled();
    expect(row.total_hours).toBe(11);
    expect(row.used_hours).toBe(5);
    expect(row.remaining_hours).toBe(6);
  });

  it('falls back to no carry when the cadence resolver cannot place the day', async () => {
    rows = [poolRow()];
    readBucketPeriod.mockResolvedValue(null);

    const [row] = await runReport();

    expect(row.total_hours).toBe(10);
    expect(row.remaining_hours).toBe(10);
  });
});
