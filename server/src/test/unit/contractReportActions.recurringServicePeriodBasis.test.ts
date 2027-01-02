import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const reportAccessRefusal = vi.fn(async () => null);

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ id: 'user-1', user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

// The reports hub's access gate (internal-only, product, tier, permissions) and its client-scope
// narrowing are DB-backed and covered by their own contract tests in `packages/reporting`. These suites
// pin the contract-report arithmetic against a stubbed knex, so the gate is stubbed open and the report
// gets the plain tenant handle a subject nothing narrows is given.
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({
  reportAccessRefusal: (...args: any[]) => reportAccessRefusal(...args),
}));

vi.mock('@alga-psa/reporting/lib/reports/clientScope', async () => {
  const { tenantDb } = await import('@alga-psa/db');
  return {
    clientScopedTenantDb: async (conn: any, tenant: string) => tenantDb(conn, tenant),
  };
});

function buildThenableQuery(result: any[]) {
  const builder: any = {};
  builder.where = vi.fn(() => builder);
  builder.whereIn = vi.fn(() => builder);
  builder.whereNotIn = vi.fn(() => builder);
  builder.whereNotNull = vi.fn(() => builder);
  builder.orderBy = vi.fn(() => builder);
  builder.join = vi.fn(() => builder);
  builder.leftJoin = vi.fn(() => builder);
  builder.select = vi.fn(() => builder);
  builder.andWhere = vi.fn((arg: any) => {
    if (typeof arg === 'function') {
      const callbackBuilder = {
        whereNull: vi.fn(() => callbackBuilder),
        orWhere: vi.fn(() => callbackBuilder),
      };
      arg(callbackBuilder);
    }
    return builder;
  });
  builder.then = (onFulfilled: any, onRejected: any) => Promise.resolve(result).then(onFulfilled, onRejected);
  builder.catch = (onRejected: any) => Promise.resolve(result).catch(onRejected);
  builder.finally = (handler: any) => Promise.resolve(result).finally(handler);
  return builder;
}

function buildReportKnex(params: {
  revenueFacts: any[];
  assignments?: any[];
  contractLines?: any[];
}) {
  const assignments = params.assignments ?? [
    {
      client_contract_id: 'cc-1',
      client_id: 'client-1',
      is_active: true,
      start_date: '2025-01-01',
      end_date: null,
      contract_id: 'contract-1',
      contract_name: 'Managed Services',
      client_name: 'Acme Industries',
      currency_code: 'USD',
    },
  ];
  const contractLines = params.contractLines ?? [
    { contract_line_id: 'line-1', contract_id: 'contract-1', contract_line_type: 'Fixed', billing_frequency: 'monthly', custom_rate: 20000 },
  ];

  return vi.fn((table: string) => {
    if (table === 'invoice_charges as ic') {
      return buildThenableQuery(params.revenueFacts);
    }
    if (table === 'client_contracts as cc') {
      return buildThenableQuery(assignments);
    }
    if (table === 'contract_lines as cln') {
      return buildThenableQuery(contractLines);
    }
    if (table === 'contract_line_service_configuration as clsc') {
      return buildThenableQuery([]);
    }
    // Usage-config variability check reads the table without an alias.
    if (table === 'contract_line_service_configuration') {
      return buildThenableQuery([]);
    }
    if (table === 'contract_line_unit_pricing_revisions as rev') {
      return buildThenableQuery([]);
    }
    // The cadence-block pass reads each line's prepaid block configuration; none here.
    if (table === 'contract_line_prepaid_blocks') return buildThenableQuery([]);
    // Pricing schedules and recurring contract discounts are part of the
    // shared valuation; neither applies to these fixtures.
    if (table === 'contract_pricing_schedules') return buildThenableQuery([]);
    // No billing profile sets its own cycle in these fixtures.
    if (table === 'client_billing_profiles') return buildThenableQuery([]);
    if (table === 'client_contracts') return buildThenableQuery([]);
    throw new Error(`Unexpected table ${table}`);
  });
}

describe('contractReportActions recurring service-period basis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-06-15T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts YTD revenue by canonical recurring service period when detail rows exist and falls back to invoice date otherwise', async () => {
    const revenueFacts = [
      {
        item_id: 'charge-december-service',
        client_contract_id: 'cc-1',
        invoice_date: '2025-01-05',
        net_amount: 10000,
        item_detail_id: 'detail-december-service',
        service_period_end: '2024-12-31',
        allocated_amount: null,
      },
      {
        item_id: 'charge-january-service',
        client_contract_id: 'cc-1',
        invoice_date: '2025-02-01',
        net_amount: 12000,
        item_detail_id: 'detail-january-service',
        service_period_end: '2025-01-31',
        allocated_amount: null,
      },
      {
        item_id: 'charge-manual-fallback',
        client_contract_id: 'cc-1',
        invoice_date: '2025-03-01',
        net_amount: 5000,
        item_detail_id: null,
        service_period_end: null,
        allocated_amount: null,
      },
      {
        item_id: 'charge-advance-annual',
        client_contract_id: 'cc-1',
        invoice_date: '2024-12-20',
        net_amount: 30000,
        item_detail_id: 'detail-advance-annual',
        service_period_end: '2025-12-31',
        allocated_amount: null,
      },
    ];
    const assignments = [
      {
        client_contract_id: 'cc-1',
        client_id: 'client-1',
        is_active: true,
        start_date: '2025-01-01',
        end_date: null,
        contract_id: 'contract-1',
        contract_name: 'Managed Services',
        client_name: 'Acme Industries',
        currency_code: 'USD',
      },
    ];
    const contractLines = [
      { contract_line_id: 'line-1', contract_id: 'contract-1', contract_line_type: 'Fixed', billing_frequency: 'monthly', custom_rate: 20000 },
    ];

    const knex: any = vi.fn((table: string) => {
      if (table === 'invoice_charges as ic') {
        return buildThenableQuery(revenueFacts);
      }
      if (table === 'client_contracts as cc') {
        return buildThenableQuery(assignments);
      }
      if (table === 'contract_lines as cln') {
        return buildThenableQuery(contractLines);
      }
      if (table === 'contract_line_service_configuration as clsc') {
        return buildThenableQuery([]);
      }
      // Usage-config variability check reads the table without an alias.
      if (table === 'contract_line_service_configuration') {
        return buildThenableQuery([]);
      }
      if (table === 'contract_line_unit_pricing_revisions as rev') {
        return buildThenableQuery([]);
      }
      // The cadence-block pass reads each line's prepaid block configuration; none here.
      if (table === 'contract_line_prepaid_blocks') return buildThenableQuery([]);
      // Pricing schedules and recurring contract discounts are part of the
      // shared valuation; neither applies to these fixtures.
      if (table === 'contract_pricing_schedules') return buildThenableQuery([]);
      // No billing profile sets its own cycle in these fixtures.
      if (table === 'client_billing_profiles') return buildThenableQuery([]);
      if (table === 'client_contracts') return buildThenableQuery([]);
      throw new Error(`Unexpected table ${table}`);
    });

    createTenantKnex.mockResolvedValue({ knex });

    const { getContractRevenueReport } = await import('@alga-psa/billing/actions/contractReportActions');
    const [row] = await getContractRevenueReport();

    expect(row).toMatchObject({
      contract_name: 'Managed Services',
      client_name: 'Acme Industries',
      monthly_recurring: 20000,
      total_billed_ytd: 47000,
      status: 'active',
    });
  });

  it('T269: client-cadence report output stays parity-stable when recurring revenue facts move from invoice-date fallback to canonical detail periods', async () => {
    const legacyFacts = [
      {
        item_id: 'charge-january-service',
        client_contract_id: 'cc-1',
        invoice_date: '2025-02-01',
        net_amount: 12000,
        item_detail_id: null,
        service_period_end: null,
        allocated_amount: null,
      },
    ];
    const canonicalFacts = [
      {
        item_id: 'charge-january-service',
        client_contract_id: 'cc-1',
        invoice_date: '2025-02-01',
        net_amount: 12000,
        item_detail_id: 'detail-january-service',
        service_period_end: '2025-01-31',
        allocated_amount: null,
      },
    ];

    createTenantKnex.mockResolvedValueOnce({ knex: buildReportKnex({ revenueFacts: legacyFacts }) });
    const { getContractRevenueReport } = await import('@alga-psa/billing/actions/contractReportActions');
    const legacyOutput = await getContractRevenueReport();

    createTenantKnex.mockResolvedValueOnce({ knex: buildReportKnex({ revenueFacts: canonicalFacts }) });
    const canonicalOutput = await getContractRevenueReport();

    expect(canonicalOutput).toEqual(legacyOutput);
    expect(canonicalOutput).toEqual([
      {
        contract_name: 'Managed Services',
        client_id: 'client-1',
        client_name: 'Acme Industries',
        logoUrl: null,
        monthly_recurring: 20000,
        total_billed_ytd: 12000,
        has_variable_usage: false,
        currency_code: 'USD',
        status: 'active',
      },
    ]);
  });
});
