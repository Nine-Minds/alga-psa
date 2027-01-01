import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const reportAccessRefusal = vi.fn(async () => null);

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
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

function buildThenableQuery(result: any) {
  const builder: any = {};
  builder.where = vi.fn(() => builder);
  builder.whereIn = vi.fn(() => builder);
  builder.whereNotNull = vi.fn(() => builder);
  builder.join = vi.fn(() => builder);
  builder.leftJoin = vi.fn(() => builder);
  builder.select = vi.fn(() => builder);
  builder.groupBy = vi.fn(() => builder);
  builder.orderBy = vi.fn(() => builder);
  builder.sum = vi.fn(() => builder);
  builder.max = vi.fn(() => builder);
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

describe('contractReportActions expiration report service-period basis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-06-15T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [false, 'manual', 'auto', 'manual'],
    [true, 'auto', null, 'manual'],
    [undefined, 'auto', undefined, 'manual'],
    [true, 'manual', 'auto', 'auto'],
    [false, 'auto', null, 'auto'],
    [false, null, 'auto', 'auto'],
    [false, 'none', 'auto', 'none'],
  ])('uses the job’s effective mode for defaults=%s raw=%s tenant=%s', async (useDefaults, rawMode, tenantMode, expectedMode) => {
    const expirationRows = [
      {
        client_contract_id: 'cc-1',
        contract_id: 'contract-1',
        contract_name: 'Managed Services',
        client_name: 'Acme Industries',
        is_active: true,
        start_date: '2025-01-01',
        end_date: '2025-07-15',
        decision_due_date: '2025-06-30',
        renewal_mode: rawMode,
        use_tenant_renewal_defaults: useDefaults,
        tenant_default_renewal_mode: tenantMode,
        queue_status: 'open',
        monthly_value: 10000,
      },
      {
        client_contract_id: 'cc-1',
        contract_id: 'contract-1',
        contract_name: 'Managed Services',
        client_name: 'Acme Industries',
        is_active: true,
        start_date: '2025-01-01',
        end_date: '2025-07-15',
        decision_due_date: '2025-06-30',
        renewal_mode: rawMode,
        use_tenant_renewal_defaults: useDefaults,
        tenant_default_renewal_mode: tenantMode,
        queue_status: 'open',
        monthly_value: 5000,
      },
      {
        client_contract_id: 'cc-expired',
        contract_id: 'contract-expired',
        contract_name: 'Expired Agreement',
        client_name: 'Old Client',
        is_active: true,
        start_date: '2024-01-01',
        end_date: '2025-06-01',
        decision_due_date: '2025-05-20',
        renewal_mode: 'manual',
        use_tenant_renewal_defaults: false,
        tenant_default_renewal_mode: null,
        queue_status: 'resolved',
        monthly_value: 9000,
      },
    ];

    const knex: any = vi.fn((table: string) => {
      if (table === 'contracts as c') {
        return buildThenableQuery(expirationRows);
      }
      if (table === 'client_contracts as cc') {
        // Canonical valuation assignment scan (client_contract → contract → currency).
        return buildThenableQuery([
          {
            client_contract_id: 'cc-1',
            contract_id: 'contract-1',
            currency_code: 'USD',
          },
          {
            client_contract_id: 'cc-expired',
            contract_id: 'contract-expired',
            currency_code: 'USD',
          },
        ]);
      }
      if (table === 'contract_lines as cln') {
        return buildThenableQuery([
          {
            contract_line_id: 'line-1',
            contract_id: 'contract-1',
            contract_line_type: 'Fixed',
            billing_frequency: 'monthly',
            custom_rate: 15000,
          },
          {
            contract_line_id: 'line-expired',
            contract_id: 'contract-expired',
            contract_line_type: 'Fixed',
            billing_frequency: 'monthly',
            custom_rate: 9000,
          },
        ]);
      }
      if (table === 'contract_line_service_configuration as clsc') {
        return buildThenableQuery([]);
      }
      if (table === 'contract_line_unit_pricing_revisions as rev') {
        return buildThenableQuery([]);
      }
      if (table === 'contract_line_service_configuration') return buildThenableQuery([]);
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
    knex.raw = vi.fn((sql: string) => sql);

    createTenantKnex.mockResolvedValue({ knex });

    const { getContractExpirationReport } = await import('@alga-psa/billing/actions/contractReportActions');
    const result = await getContractExpirationReport();

    expect(result).toEqual([
      {
        contract_name: 'Managed Services',
        client_name: 'Acme Industries',
        end_date: '2025-07-15',
        decision_due_date: '2025-06-30',
        renewal_mode: expectedMode,
        queue_status: 'open',
        days_until_expiration: 30,
        monthly_value: 15000,
        has_variable_usage: false,
        currency_code: 'USD',
        auto_renew: expectedMode === 'auto',
      },
    ]);
  });
});
