/**
 * Compile-only SQL-shape test (no DB): the tenant facade must emit the tenant
 * distribution-key equality on the write-off report's users join. Citus rejects
 * co-located distributed outer joins without it — this exact missing predicate
 * was the production write-off report failure (see
 * docs/plans/2026-07-06-inventory-citus-errors-plan.md).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import knexLib from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import { CodedError } from '@alga-psa/ui/lib/errorHandling';
import { assertReportAccess } from '@alga-psa/reporting/catalog/assertReportAccess';
import { runWithReportExecutionClock } from '@alga-psa/reporting/lib/reportExecutionClock';
import { marginReport, openPosWidget, openSosWidget, writeOffReport } from './inventoryReportingActions';

const createTenantKnexMock = vi.hoisted(() => vi.fn());
const withTransactionMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

// This suite is about the report's SQL shape and its currency fallback. The catalog gate in front of
// it (internal-only, inventory:read, tier, and the refusal for a client-restricted viewer) has its own
// coverage in packages/reporting/src/catalog, so it is stubbed to "allowed" here rather than having
// every case drag a product lookup and a licence read along with it.
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({
  assertReportAccess: vi.fn(async () => undefined),
  reportAccessRefusal: vi.fn(async () => null),
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: createTenantKnexMock,
    withTransaction: withTransactionMock,
  };
});

describe('inventoryReportingActions SQL shape', () => {
  const knex = knexLib({ client: 'pg' });
  const TENANT = '00000000-0000-0000-0000-000000000001';

  it('write-off users join carries the tenant distribution key (inferred, no rootTenantColumn)', () => {
    const scopedDb = tenantDb(knex, TENANT);
    const q = scopedDb.table('stock_movements as sm');
    scopedDb.tenantJoin(q, 'users as u', 'u.user_id', 'sm.performed_by', { type: 'left' });
    const { sql } = q.select('sm.movement_id').toSQL();

    expect(sql).toContain('left join "users" as "u"');
    expect(sql).toContain('"u"."tenant" = "sm"."tenant"');
  });

  it('write-off location joins carry the tenant distribution key on both aliases', () => {
    const scopedDb = tenantDb(knex, TENANT);
    const q = scopedDb.table('stock_movements as sm');
    scopedDb.tenantJoin(q, 'stock_locations as floc', 'floc.location_id', 'sm.from_location_id', { type: 'left' });
    scopedDb.tenantJoin(q, 'stock_locations as tloc', 'tloc.location_id', 'sm.to_location_id', { type: 'left' });
    const { sql } = q.select('sm.movement_id').toSQL();

    expect(sql).toContain('"floc"."tenant" = "sm"."tenant"');
    expect(sql).toContain('"tloc"."tenant" = "sm"."tenant"');
  });
});

function makeQueryBuilder<T>(result: T[]) {
  const builder = {
    joinRaw: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    join: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    groupBy: vi.fn().mockReturnThis(),
    orderBy: vi.fn(async () => result),
  };
  return builder;
}

function makeBillingSettingsQuery(currencyCode: string | null) {
  return {
    where: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    first: vi.fn(async () => (
      currencyCode ? { default_currency_code: currencyCode } : undefined
    )),
  };
}

function makeReportTransaction({
  currencyCode,
  groupedRows = [],
}: {
  currencyCode: string | null;
  groupedRows?: Array<Record<string, unknown>>;
}) {
  const trx = vi.fn((tableName: string) => {
    if (tableName === 'stock_movements as sm') {
      return makeQueryBuilder(groupedRows);
    }
    if (tableName === 'default_billing_settings') {
      return makeBillingSettingsQuery(currencyCode);
    }
    throw new Error(`Unexpected table ${tableName}`);
  });
  return Object.assign(trx, {
    raw: vi.fn((sql: string) => sql),
  });
}

describe('marginReport currency', () => {
  const TENANT = '00000000-0000-0000-0000-000000000001';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockResolvedValue(true);
    withTransactionMock.mockImplementation(async (knex, callback) => callback(knex));
  });

  it('uses tenant midnights for scheduled margin, write-off rows and totals across DST', async () => {
    const conn = knexLib({ client: 'pg' });
    const movements: Array<{ sql: string; bindings: unknown[] }> = [];
    conn.client.runner = (builder: any) => ({ run: async () => {
      const query = builder.toSQL();
      if (query.sql.includes('"stock_movements"')) movements.push(query);
      return query.sql.includes('"default_billing_settings"') ? { default_currency_code: 'USD' } : [];
    } });
    createTenantKnexMock.mockResolvedValue({ knex: conn });
    try {
      await runWithReportExecutionClock({ tenant: TENANT, today: '2026-04-12', timeZone: 'America/New_York' }, async () => {
        for (const report of [marginReport, writeOffReport]) {
          await (report as any)({ user_id: 'reader' }, { tenant: TENANT }, { from: '2026-03-01', to: '2026-03-31' });
        }
      });
      for (const report of [marginReport, writeOffReport]) {
        await (report as any)({ user_id: 'reader' }, { tenant: TENANT }, {
          from: '2026-03-01', to: '2026-03-31', timeZone: 'America/New_York',
        });
      }
      expect(movements).toHaveLength(6);
      for (const query of movements) {
        expect(query.sql).toContain('"sm"."created_at" >= ? and "sm"."created_at" < ?');
        expect(query.bindings).toEqual(expect.arrayContaining(['2026-03-01T05:00:00.000Z', '2026-04-01T04:00:00.000Z']));
      }
    } finally {
      await conn.destroy();
    }
  });

  it('returns the tenant default billing currency', async () => {
    const trx = makeReportTransaction({
      currencyCode: 'EUR',
      groupedRows: [
        {
          service_id: 'service-1',
          service_name: 'Router',
          sku: 'RTR-1',
          qty_sold: '2',
          revenue_cents: '30000',
          cogs_cents: '12000',
        },
      ],
    });
    createTenantKnexMock.mockResolvedValue({ knex: trx });

    const report = await (marginReport as any)(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: TENANT },
      {},
    );

    expect(report).toMatchObject({
      currency_code: 'EUR',
      total_revenue_cents: 30000,
      total_cogs_cents: 12000,
      total_margin_cents: 18000,
    });
  });

  /**
   * `from`/`to` are tenant midnights expressed as UTC instants, so a New York
   * November window ends at 2026-12-01T04:59:59.999Z. Readers that print or
   * name the window need the calendar dates, not a slice of that instant.
   */
  it('reports the write-off window as tenant calendar dates', async () => {
    const conn = knexLib({ client: 'pg' });
    conn.client.runner = (builder: any) => ({ run: async () => (
      builder.toSQL().sql.includes('"default_billing_settings"') ? { default_currency_code: 'USD' } : []
    ) });
    createTenantKnexMock.mockResolvedValue({ knex: conn });
    try {
      const report = await runWithReportExecutionClock(
        { tenant: TENANT, today: '2026-12-05', timeZone: 'America/New_York' },
        () => (writeOffReport as any)(
          { user_id: 'user-1', user_type: 'internal' },
          { tenant: TENANT },
          { from: '2026-11-01', to: '2026-11-30' },
        ),
      );

      expect(report.to).toBe('2026-12-01T04:59:59.999Z');
      expect(report).toMatchObject({ from_date: '2026-11-01', to_date: '2026-11-30' });
    } finally {
      await conn.destroy();
    }
  });

  it('falls back to USD when billing settings do not exist', async () => {
    const trx = makeReportTransaction({ currencyCode: null });
    createTenantKnexMock.mockResolvedValue({ knex: trx });

    const report = await (marginReport as any)(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: TENANT },
      {},
    );

    expect(report.currency_code).toBe('USD');
  });
});

/**
 * Which sentence a failure reads as. The shared reporting mapper claims some of the same Postgres codes
 * these reports do, and it answers them in terms of "report records" — so the order the two are tried in
 * decides whether the reader is told which control on *this* screen to fix.
 */
describe('inventory report error messages', () => {
  const TENANT = '00000000-0000-0000-0000-000000000001';
  const user = { user_id: 'user-1', user_type: 'internal' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockResolvedValue(true);
    withTransactionMock.mockImplementation(async (knex: unknown, callback: any) => callback(knex));
  });

  it('names the date range for a malformed window, not a "report record"', async () => {
    createTenantKnexMock.mockRejectedValue(Object.assign(new Error('invalid input syntax'), { code: '22P02' }));

    const result = await (marginReport as any)(user, { tenant: TENANT }, {});

    expect(result).toEqual({
      actionError: 'Choose a valid report date range.',
      messageKey: 'features/inventory:errors.reporting.invalidDateRange',
    });
  });

  it('names an inventory record for a vanished reference', async () => {
    createTenantKnexMock.mockRejectedValue(Object.assign(new Error('fk violation'), { code: '23503' }));

    const result = await (marginReport as any)(user, { tenant: TENANT }, {});

    expect(result).toMatchObject({
      messageKey: 'features/inventory:errors.shared.inventoryRecordInvalid',
    });
  });

  it('still lets a catalogued refusal keep its own key', async () => {
    createTenantKnexMock.mockResolvedValue({ knex: makeReportTransaction({ currencyCode: 'USD' }) });
    vi.mocked(assertReportAccess).mockRejectedValueOnce(
      new CodedError(
        'Permission denied: this report is not included in the tenant plan',
        'PERMISSION_DENIED',
        'msp/reports:errors.report.access.planRequired',
      ),
    );

    const result = await (marginReport as any)(user, { tenant: TENANT }, {});

    expect(result).toMatchObject({
      messageKey: 'msp/reports:errors.report.access.planRequired',
    });
  });
});

describe('open order widgets need the order permission as well as inventory:read', () => {
  it.each([
    ['openPosWidget', openPosWidget, 'purchase_order'],
    ['openSosWidget', openSosWidget, 'sales_order'],
  ] as const)('%s refuses without the order read permission, before querying', async (_name, widget, resource) => {
    createTenantKnexMock.mockClear();
    vi.mocked(hasPermission).mockImplementation(async (_user, checked) => checked === 'inventory');

    const result = await (widget as any)({ user_id: 'user' }, { tenant: 'tenant' });

    expect(result).toMatchObject({ permissionError: `Permission denied: ${resource} read required` });
    expect(createTenantKnexMock).not.toHaveBeenCalled();
    vi.mocked(hasPermission).mockImplementation(async () => true);
  });
});
