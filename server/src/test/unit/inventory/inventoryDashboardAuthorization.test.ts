import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type { OverdueAdvanceVendorReturn } from '@alga-psa/inventory/lib/dashboardQueries';

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  createTenantKnex: vi.fn(),
  queryReturns: vi.fn(),
  filterReadableAssets: vi.fn(),
  ghostTicketNarrowing: vi.fn(),
  queryGhostUsageReport: vi.fn(),
  applyRmaClientScope: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (user: { user_id: string; tenant: string }, ctx: { tenant: string }) => unknown) =>
    () => fn({ user_id: 'user', tenant: 'tenant' }, { tenant: 'tenant' }),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: (db: Knex, fn: (trx: Knex) => unknown) => fn(db),
  resolveEffectiveTimeZone: async () => 'UTC',
  // The vendor-return gate looks up each asset's current client before the record check.
  tenantDb: () => ({
    table: () => ({
      whereIn: () => ({
        select: async () => [
          { asset_id: 'restricted-asset', client_id: 'restricted-client' },
          { asset_id: 'readable-asset', client_id: 'readable-client' },
        ],
      }),
    }),
  }),
}));
// Both scopes this dashboard applies are asserted below. Their SQL runs on a real database in
// rmaReadAuthorization.db.test.ts and ghostUsage.db.test.ts.
vi.mock('@alga-psa/inventory/lib/ghostUsageScope', () => ({ ghostTicketNarrowing: mocks.ghostTicketNarrowing }));
vi.mock('@alga-psa/inventory/lib/ghostUsage', () => ({ queryGhostUsageReport: mocks.queryGhostUsageReport }));
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({ reportAccessRefusal: async () => null }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ narrowing: async () => ({ apply: mocks.applyRmaClientScope }) }),
}));
vi.mock('@alga-psa/authorization/clientReadScope', () => ({ resolveClientReadScope: async () => ({ narrowed: false }) }));
vi.mock('@alga-psa/assets/lib/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({}),
  filterReadableAssets: mocks.filterReadableAssets,
}));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveTenantCurrency: async () => 'EUR' }));
// queryGhostWeek stays real: it is where the ghost-usage ticket scope is applied.
vi.mock('@alga-psa/inventory/lib/dashboardQueries', async (importOriginal) => ({
  queryOverdueAdvanceVendorReturns: mocks.queryReturns,
  queryGhostWeek: (await importOriginal<typeof import('@alga-psa/inventory/lib/dashboardQueries')>()).queryGhostWeek,
  queryUnbilled: async () => ({ from_stock: { rows: [] }, dropship: { so_count: 0, amount: 0 } }),
  querySalesOrderPriceCreep: async () => [],
  queryQuotePriceCreep: async () => ({ count: 0, at_risk: 0, numbers: [] }),
  queryRmaReceivables: async () => ({ rows: [] }),
  queryDeployments: async () => [],
  queryQuotePipeline: async () => ({ count: 0, amount: 0 }),
  querySalesOrderPipeline: async () => ({}),
  queryInvoicedWeek: async () => 0,
  queryDeadStock: async () => null,
  queryValueWowDeltaByCurrency: async () => [],
  totalMoneyByCurrency: () => 0,
  queryOverdueLoaners: async () => [],
  queryCountApprovals: async () => [],
  queryOpenVendorBills: async () => [],
  queryBillCreep: async () => [],
  queryWarrantyExpiring: async () => ({ count: 0, clients: [] }),
  queryVanTechNames: async () => new Map(),
  queryVanJobsToday: async () => new Map(),
  queryInboundTransfers: async () => new Map(),
}));
// Client scope resolution has its own coverage (and the dashboard's database tests); nothing narrows here.
vi.mock('@alga-psa/reporting/lib/reports/clientScope', () => ({
  resolveReportClientScope: async () => ({ narrowed: false, narrowAnchors: () => undefined }),
}));

import { TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { getInventoryDashboardData } from '@alga-psa/inventory/actions/inventoryDashboardActions';

// Other dashboard sources have no rows; only the vendor returns under test contribute attention.
function emptyDashboardDb(): Knex {
  const query: Record<string, unknown> = {
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
    first: async () => undefined,
  };
  for (const method of ['where', 'andWhere', 'whereIn', 'whereNotNull', 'whereRaw', 'andWhereRaw', 'join', 'leftJoin', 'joinRaw', 'modify', 'groupBy', 'orderBy', 'orderByRaw', 'select', 'count', 'sum']) {
    query[method] = () => query;
  }
  query.as = () => query;
  return Object.assign(() => query, { raw: () => ({}), from: () => query }) as unknown as Knex;
}

const narrowGhostTickets = () => {};

const returns: OverdueAdvanceVendorReturn[] = [
  {
    rma_id: 'hidden', rma_number: 'RMA-HIDDEN', rma_reference: 'PRIVATE-VENDOR-REF',
    asset_id: 'restricted-asset', client_id: 'restricted-client',
    return_by: '2026-11-01', overdue_days: 4, days_until_due: -4,
  },
  {
    rma_id: 'visible', rma_number: 'RMA-VISIBLE', rma_reference: null,
    asset_id: 'readable-asset', client_id: 'readable-client',
    return_by: '2026-11-07', overdue_days: 0, days_until_due: 2,
  },
];

describe('inventory dashboard vendor-return authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasPermission.mockResolvedValue(true);
    mocks.createTenantKnex.mockResolvedValue({ knex: emptyDashboardDb() });
    mocks.queryReturns.mockResolvedValue(returns);
    mocks.filterReadableAssets.mockImplementation(async (_trx, _tenant, _ctx, assets) =>
      assets.filter((asset: { asset_id: string }) => asset.asset_id === 'readable-asset'));
    mocks.applyRmaClientScope.mockImplementation((query) => query);
    mocks.ghostTicketNarrowing.mockResolvedValue(narrowGhostTickets);
    mocks.queryGhostUsageReport.mockResolvedValue({ funnel: { candidates: 3 }, candidates: [], worklist: [] });
  });

  it('narrows the ghost-usage tile by ticket scope and the RMA rows by client scope', async () => {
    const result = await getInventoryDashboardData();

    expect(mocks.ghostTicketNarrowing).toHaveBeenCalledWith(
      expect.anything(), 'tenant', { user_id: 'user', tenant: 'tenant' });
    expect(mocks.queryGhostUsageReport).toHaveBeenCalledWith(
      expect.anything(), 'tenant', expect.anything(), 500, narrowGhostTickets);
    expect(result).toMatchObject({ ghost_week: { count: 3 } });

    // This week's RMAs are narrowed, and the receivables query is handed the same narrowing.
    expect(mocks.applyRmaClientScope).toHaveBeenCalled();
    expect(mocks.queryReturns).toHaveBeenCalledWith(
      expect.anything(), 'tenant', expect.anything(), expect.any(String), expect.any(Function));
    mocks.applyRmaClientScope.mockClear();
    const narrowRmaCases = mocks.queryReturns.mock.calls[0][4];
    narrowRmaCases('rma-query');
    expect(mocks.applyRmaClientScope).toHaveBeenCalledWith('rma-query');
  });

  it('withholds ghost usage when the viewer may not use ticket reports', async () => {
    mocks.ghostTicketNarrowing.mockRejectedValue(new TicketPopulationPermissionError());

    const result = await getInventoryDashboardData();

    expect(mocks.queryGhostUsageReport).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ghost_week: null, unbilled: { ghost: null } });
  });

  it('omits unreadable returns from attention and urgent counts while retaining readable returns', async () => {
    const result = await getInventoryDashboardData();

    expect(result.attention).toEqual([
      expect.objectContaining({
        id: 'rma-vendor-return-visible', name: 'RMA-VISIBLE', band: 'amber',
        action: { key: 'view', href: '/msp/inventory/rma?rmaId=visible' },
      }),
    ]);
    expect(result.header).toMatchObject({ attention_count: 1, urgent_count: 0 });
  });

  it('returns no vendor-return attention or counts when all assets are unreadable', async () => {
    mocks.filterReadableAssets.mockResolvedValue([]);

    const result = await getInventoryDashboardData();

    expect(result.attention).toEqual([]);
    expect(result.header).toMatchObject({ attention_count: 0, urgent_count: 0 });
  });

  it('refuses the dashboard before reading data when inventory read is denied', async () => {
    mocks.hasPermission.mockResolvedValue(false);

    expect(await getInventoryDashboardData()).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
    expect(mocks.queryReturns).not.toHaveBeenCalled();
  });
});
