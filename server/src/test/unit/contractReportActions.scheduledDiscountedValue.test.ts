/**
 * Contract reports value a contract at what the engine will bill: the active
 * pricing schedule ahead of the line rate, net of the recurring contract
 * discounts.
 *
 * The report path is asserted end to end (`getContractRevenueReport` consumes
 * `getContractMonthlyValuesByAssignment` verbatim), because the defect was
 * visible exactly there: a 500.00 line with an active 900.00 schedule reported
 * 500.00 while the invoice billed 900.00.
 *
 * Schedule selection, discount scope and the discount arithmetic are pure
 * TypeScript, so they are exercised here with a stubbed knex. The SQL-side
 * active-definition filter (`is_active`) is covered by the
 * DB-backed cases in
 * `server/src/test/infrastructure/billing/invoices/contractRecurringValueReporting.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const reportAccessRefusal = vi.fn(async () => null);

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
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
  builder.whereIn = vi.fn((column: string, values: unknown[]) => {
    const key = column.split('.').at(-1)!;
    result = result.filter((row) => !(key in row) || values.includes(row[key]));
    return builder;
  });
  builder.whereNotIn = vi.fn(() => builder);
  builder.whereRaw = vi.fn(() => builder);
  builder.whereNull = vi.fn(() => builder);
  builder.whereNotNull = vi.fn(() => builder);
  builder.orWhere = vi.fn(() => builder);
  builder.orderBy = vi.fn(() => builder);
  builder.join = vi.fn(() => builder);
  builder.leftJoin = vi.fn(() => builder);
  builder.groupBy = vi.fn(() => builder);
  builder.select = vi.fn(() => builder);
  builder.first = vi.fn(async () => result[0]);
  builder.andWhere = vi.fn((arg: any) => {
    if (typeof arg === 'function') {
      const callbackBuilder = {
        whereNull: vi.fn(() => callbackBuilder),
        orWhere: vi.fn(() => callbackBuilder),
      };
      arg.call(callbackBuilder, callbackBuilder);
    }
    return builder;
  });
  builder.then = (onFulfilled: any, onRejected: any) => Promise.resolve(result).then(onFulfilled, onRejected);
  builder.catch = (onRejected: any) => Promise.resolve(result).catch(onRejected);
  builder.finally = (handler: any) => Promise.resolve(result).finally(handler);
  return builder;
}

const CONTRACT_ID = 'contract-1';
const CLIENT_CONTRACT_ID = 'cc-1';

interface Fixture {
  lines: Array<Record<string, unknown>>;
  members?: Array<Record<string, unknown>>;
  assignments?: Array<Record<string, unknown>>;
  clients?: Array<Record<string, unknown>>;
  settings?: Array<Record<string, unknown>>;
  prepaidBlocks?: Array<Record<string, unknown>>;
  contracts?: Array<Record<string, unknown>>;
  profiles?: Array<Record<string, unknown>>;
  cycles?: Array<Record<string, unknown>>;
  schedules?: Array<Record<string, unknown>>;
  lineDiscounts?: Array<Record<string, unknown>>;
  assignmentDiscounts?: Array<Record<string, unknown>>;
}

function buildKnex(fixture: Fixture) {
  const assignment = {
    client_contract_id: CLIENT_CONTRACT_ID,
    client_id: 'client-1',
    is_active: true,
    start_date: '2026-01-01',
    end_date: null,
    contract_id: CONTRACT_ID,
    contract_name: 'Managed IT Services',
    contract_status: 'active',
    client_name: 'Oz Industries',
    currency_code: 'USD',
  };

  const knex: any = vi.fn((table: string) => {
    switch (table) {
      // Revenue report inputs.
      case 'invoice_charges as ic':
        return buildThenableQuery([]);
      case 'client_contracts as cc':
        return buildThenableQuery(fixture.assignments?.map((row) => ({ ...assignment, ...row })) ?? [assignment]);
      // Shared valuation inputs.
      case 'contract_lines as cln':
        return buildThenableQuery(fixture.lines);
      case 'contract_pricing_schedules':
        return buildThenableQuery(fixture.schedules ?? []);
      case 'contract_line_service_configuration as clsc':
        return buildThenableQuery(fixture.members ?? []);
      case 'contract_line_services':
      case 'service_prices':
      case 'recurring_service_periods':
      case 'contract_line_service_configuration':
      case 'contract_line_unit_pricing_revisions as rev':
        return buildThenableQuery([]);
      case 'contract_line_prepaid_blocks':
        return buildThenableQuery(fixture.prepaidBlocks ?? []);
      case 'client_billing_settings':
        return buildThenableQuery(fixture.settings ?? []);
      case 'client_contracts':
        return buildThenableQuery(fixture.assignments ?? [assignment]);
      case 'clients':
        return buildThenableQuery(fixture.clients ?? [{ client_id: 'client-1', billing_cycle: 'monthly' }]);
      case 'client_billing_profiles':
        return buildThenableQuery(fixture.profiles ?? []);
      case 'client_billing_cycles':
        return buildThenableQuery(fixture.cycles ?? []);
      case 'contracts':
        return buildThenableQuery(fixture.contracts ?? [{ contract_id: CONTRACT_ID, currency_code: 'USD' }]);
      case 'default_billing_settings':
        return buildThenableQuery([{ default_currency_code: 'USD' }]);
      case 'discounts as d':
        return buildThenableQuery((fixture.lineDiscounts ?? []).map((row, i) => ({ discount_id: `line-discount-${i}`, start_date: '2026-01-01', end_date: null, ...row })));
      case 'discounts as legacy_d':
        return buildThenableQuery((fixture.assignments ?? [assignment]).filter((assignment) =>
          fixture.lineDiscounts?.some((row) => row.scope == null && row.client_contract_id === assignment.client_contract_id)));
      case 'contract_discount_assignments as a':
        return buildThenableQuery((fixture.assignmentDiscounts ?? []).map((row, i) => ({ discount_id: `assignment-discount-${i}`, start_date: '2026-01-01', end_date: null, ...row })));
      default:
        throw new Error(`Unexpected table ${table}`);
    }
  });
  knex.raw = vi.fn((sql: string) => sql);
  return knex;
}

const bundleLine = (overrides: Record<string, unknown> = {}) => ({
  contract_line_id: 'line-1',
  contract_id: CONTRACT_ID,
  contract_line_type: 'Fixed',
  billing_frequency: 'monthly',
  custom_rate: 50000,
  ...overrides,
});

const schedule = (overrides: Record<string, unknown> = {}) => ({
  schedule_id: 'schedule-1',
  contract_id: CONTRACT_ID,
  contract_line_id: null,
  effective_date: '2026-01-01',
  end_date: null,
  custom_rate: 90000,
  ...overrides,
});

async function reportedMonthlyRecurring(fixture: Fixture): Promise<number> {
  createTenantKnex.mockResolvedValue({ knex: buildKnex(fixture) });
  const { getContractRevenueReport } = await import('@alga-psa/billing/actions/contractReportActions');
  const result = await getContractRevenueReport();
  if (!Array.isArray(result)) {
    throw new Error('expected report rows');
  }
  expect(result).toHaveLength(1);
  return result[0].monthly_recurring;
}

describe('contract reports value a contract at the engine rate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the active pricing schedule rate, not the line rate', async () => {
    // The defect: 500.00 line + active 900.00 schedule reported 500.00.
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      schedules: [schedule()],
    })).toBe(90000);
  });

  it('ignores expired and future pricing schedules', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      schedules: [
        schedule({ schedule_id: 'expired', effective_date: '2025-12-01', end_date: '2026-01-01', custom_rate: 20000 }),
        schedule({ schedule_id: 'future', effective_date: '2026-09-01', custom_rate: 70000 }),
      ],
    })).toBe(50000);
  });

  it('prefers a line-scoped schedule over the contract-wide one, per line', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [
        bundleLine(),
        bundleLine({ contract_line_id: 'line-2', custom_rate: 10000 }),
      ],
      schedules: [
        schedule({ schedule_id: 'contract-wide' }),
        schedule({ schedule_id: 'line-scoped', contract_line_id: 'line-1', custom_rate: 60000 }),
      ],
    // line-1 takes its line-scoped 60000; line-2 falls to the contract-wide 90000.
    })).toBe(150000);
  });

  it('lets a null-rate latest schedule block older schedules and fall to the line rate', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      schedules: [
        schedule({ schedule_id: 'older', effective_date: '2026-01-01', custom_rate: 90000 }),
        schedule({ schedule_id: 'latest-null', effective_date: '2026-05-01', custom_rate: null }),
      ],
    })).toBe(50000);
  });

  it('nets a line-attached percentage discount off the scheduled rate', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      schedules: [schedule()],
      lineDiscounts: [{
        client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: 'line-1',
        scope: 'line',
        discount_type: 'percentage',
        value: 0.1,
      }],
    // 90000 scheduled − 10%
    })).toBe(81000);
  });

  it('nets a line-attached fixed discount in the line cadence, before monthly normalization', async () => {
    expect(await reportedMonthlyRecurring({
      // 30000 per quarter, less $60.00 of that quarter, is 8000 a month.
      lines: [bundleLine({ billing_frequency: 'quarterly', custom_rate: 30000 })],
      lineDiscounts: [{
        client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: 'line-1',
        scope: 'line',
        discount_type: 'fixed',
        value: 60,
      }],
    })).toBe(8000);
  });

  it('nets assignment-attached discounts off the monthly fixed gross', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      assignmentDiscounts: [
        { client_contract_id: CLIENT_CONTRACT_ID, scope: 'contract', discount_type: 'percentage', value: 0.25 },
        // A fixed assignment discount is treated as a monthly amount.
        { client_contract_id: CLIENT_CONTRACT_ID, scope: 'contract', discount_type: 'fixed', value: 150 },
      ],
    // 50000 − 12500 − 15000
    })).toBe(22500);
  });

  it('ignores a service-scoped discount, which reduces no recurring fixed charge', async () => {
    // A recurring fixed charge is persisted serviceless, so the invoice's
    // service-scoped discount lowers nothing on the fixed lines: reporting
    // 990.00 against an invoice of 1100.00 was worse than not netting at all.
    expect(await reportedMonthlyRecurring({
      lines: [
        bundleLine({ custom_rate: 90000 }),
        bundleLine({ contract_line_id: 'line-2', custom_rate: 20000 }),
      ],
      lineDiscounts: [{
        client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: 'line-1',
        scope: 'service',
        discount_type: 'percentage',
        value: 0.1,
      }],
      assignmentDiscounts: [
        { client_contract_id: CLIENT_CONTRACT_ID, scope: 'service', discount_type: 'percentage', value: 0.1 },
        // An item-scoped row targets one invoice item: never a recurring base.
        { client_contract_id: CLIENT_CONTRACT_ID, scope: 'item', discount_type: 'fixed', value: 100 },
      ],
    })).toBe(110000);
  });

  it('applies a contract-scoped percentage attached to one line across the contract', async () => {
    // Scope decides the base; a line link on a contract-scoped definition is
    // an eligibility trigger, never an implicit narrowing.
    expect(await reportedMonthlyRecurring({
      lines: [
        bundleLine({ custom_rate: 90000 }),
        bundleLine({ contract_line_id: 'line-2', custom_rate: 20000 }),
      ],
      lineDiscounts: [{
        client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: 'line-1',
        scope: 'contract',
        discount_type: 'percentage',
        value: 0.1,
      }],
    // 10% of the whole 110000 gross, as the invoice takes it.
    })).toBe(99000);
  });

  it('ignores a line-scoped discount with no line to scope to', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      assignmentDiscounts: [
        // Line-scoped but assignment-attached: the evaluator finds no line in
        // scope, so the invoice reduces nothing.
        { client_contract_id: CLIENT_CONTRACT_ID, scope: 'line', discount_type: 'percentage', value: 0.5 },
      ],
    })).toBe(50000);
  });

  it('floors a discount larger than the line at zero', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      lineDiscounts: [{
        client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: 'line-1',
        scope: 'line',
        discount_type: 'fixed',
        value: 900,
      }],
    })).toBe(0);
  });

  it('keeps a legacy scope-less discount on its invoice-wide base', async () => {
    // Rows written before `discounts.scope` existed stay invoice-wide, and the
    // contract's fixed charges are part of that base.
    expect(await reportedMonthlyRecurring({
      lines: [
        bundleLine({ custom_rate: 90000 }),
        bundleLine({ contract_line_id: 'line-2', custom_rate: 20000 }),
      ],
      lineDiscounts: [{
        client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: 'line-1',
        scope: null,
        discount_type: 'percentage',
        value: 0.1,
      }],
    })).toBe(99000);
  });

  const legacyFixture = (scope: string | null = null): Fixture => ({
    lines: [bundleLine({ custom_rate: 10000 }), bundleLine({ contract_id: 'contract-2', contract_line_id: 'line-2', custom_rate: 10000 })],
    assignments: [
      { client_contract_id: CLIENT_CONTRACT_ID, contract_id: CONTRACT_ID, client_id: 'client-1', start_date: '2026-01-01', is_active: true },
      { client_contract_id: 'cc-2', contract_id: 'contract-2', client_id: 'client-1', start_date: '2026-01-01', is_active: true },
    ],
    contracts: [{ contract_id: CONTRACT_ID, currency_code: 'USD' }, { contract_id: 'contract-2', currency_code: 'USD' }],
    lineDiscounts: [{ discount_id: 'legacy', client_contract_id: CLIENT_CONTRACT_ID, contract_line_id: 'line-1',
      scope, discount_type: 'percentage', value: 0.1 }],
  });

  it.each([['percentage', 0.1, 9000], ['fixed', 30, 8500]] as const)(
    'allocates a legacy %s discount once across the client, including single-contract reads', async (discountType, value, expected) => {
      const fixture = legacyFixture();
      Object.assign(fixture.lineDiscounts![0], { discount_type: discountType, value });
      const { getContractMonthlyFixedValuesByContract, getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
      const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
      expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([expected, expected]);
      const { buildAutomaticDiscountPolicies } = await import('@alga-psa/billing/services/invoiceAutomaticAdjustments');
      const { evaluateContractInvoiceAdjustments } = await import('@alga-psa/shared/billingClients/contractInvoiceAdjustments');
      const invoice = evaluateContractInvoiceAdjustments({
        charges: [CLIENT_CONTRACT_ID, 'cc-2'].map((assignmentId, index) => ({
          item_id: `invoice-item-${index}`, client_contract_id: assignmentId,
          description: '', quantity: 1, unit_price: 10000, net_amount: 10000,
        })),
        automaticDiscounts: buildAutomaticDiscountPolicies(fixture.lineDiscounts!),
      });
      expect([...values.values()].reduce((sum, row) => sum + row.monthlyValueCents, 0)).toBe(invoice.netAmount);
      for (const [contractId, assignmentId] of [[CONTRACT_ID, CLIENT_CONTRACT_ID], ['contract-2', 'cc-2']]) {
        const overview = await getContractMonthlyFixedValuesByContract(buildKnex(fixture), 'tenant-1', [contractId], '2026-06-15');
        expect([...overview.keys()]).toEqual([contractId]);
        expect(overview.get(contractId)?.monthlyValueCents).toBe(expected);
        const report = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', [assignmentId], '2026-06-15');
        expect([...report.keys()]).toEqual([assignmentId]);
        expect(report.get(assignmentId)?.monthlyValueCents).toBe(expected);
      }
    },
  );

  it.each(['invoice', 'contract'])('keeps explicit %s discounts assignment-restricted', async (scope) => {
    const { getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(legacyFixture(scope)), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([9000, 10000]);
  });

  it.each(['assignment', 'line'] as const)('keeps legacy discounts within the resolved %s invoice profile', async (boundary) => {
    const fixture = legacyFixture();
    fixture.profiles = [
      { client_id: 'client-1', billing_profile_id: 'main', is_default: true, is_active: true, bills_separately: false },
      { client_id: 'client-1', billing_profile_id: 'separate', is_default: false, is_active: true, bills_separately: true },
    ];
    if (boundary === 'assignment') fixture.assignments![1].billing_profile_id = 'separate';
    else fixture.lines[1].billing_profile_id = 'separate';
    const { getContractMonthlyFixedValuesByContract, getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([9000, 10000]);
    const overview = await getContractMonthlyFixedValuesByContract(buildKnex(fixture), 'tenant-1', ['contract-2'], '2026-06-15');
    expect(overview.get('contract-2')?.monthlyValueCents).toBe(10000);
  });

  it.each(['non-separate', 'inactive', 'line override'] as const)('shares discounts when profiles roll onto one invoice: %s', async (kind) => {
    const fixture = legacyFixture();
    fixture.profiles = [
      { client_id: 'client-1', billing_profile_id: 'main', is_default: true, is_active: true, bills_separately: false },
      { client_id: 'client-1', billing_profile_id: 'segment', is_default: false, is_active: kind !== 'inactive', bills_separately: kind !== 'non-separate' },
    ];
    fixture.assignments![1].billing_profile_id = 'segment';
    if (kind === 'line override') fixture.lines[1].billing_profile_id = 'main';
    const { getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([9000, 9000]);
  });

  it.each([false, true])('splits an assignment by line profile before admitting attachments (both: %s)', async (bothProfiles) => {
    const fixture = legacyFixture();
    fixture.profiles = [
      { client_id: 'client-1', billing_profile_id: 'main', is_default: true, is_active: true, bills_separately: false },
      { client_id: 'client-1', billing_profile_id: 'separate', is_default: false, is_active: true, bills_separately: true },
    ];
    fixture.lines.push(bundleLine({ contract_line_id: 'line-3', custom_rate: 10000, billing_profile_id: 'separate' }));
    if (bothProfiles) fixture.lineDiscounts!.push({ ...fixture.lineDiscounts![0], contract_line_id: 'line-3' });
    const { getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([bothProfiles ? 18000 : 19000, 9000]);
  });

  it('preserves the assignment restriction on a legacy assignment attachment', async () => {
    const fixture = legacyFixture();
    fixture.assignmentDiscounts = [{ ...fixture.lineDiscounts![0], source_identity: 'assignment-discount' }];
    fixture.lineDiscounts = [];
    const { getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([9000, 10000]);
  });

  it.each([
    ['2026-06-01', '2026-06-10', 9000],
    ['2026-06-20', null, 9000],
    ['2026-05-01', '2026-06-01', 10000],
    ['2026-07-01', null, 10000],
  ])('admits legacy discounts by invoice window (%s to %s), without charge-window narrowing', async (start, end, expected) => {
    const fixture = legacyFixture();
    fixture.lines![1].cadence_owner = 'contract';
    fixture.assignments![1].start_date = '2026-01-15';
    Object.assign(fixture.lineDiscounts![0], { start_date: start, end_date: end });
    const { getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([expected, expected]);
  });

  it.each(['client', 'currency', 'inactive'])('does not spread a legacy discount to a different %s invoice base', async (boundary) => {
    const fixture = legacyFixture();
    if (boundary === 'client') fixture.assignments![1].client_id = 'client-2';
    if (boundary === 'currency') fixture.contracts![1].currency_code = 'EUR';
    if (boundary === 'inactive') fixture.assignments![1].is_active = false;
    const { getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', undefined, '2026-06-15');
    expect([...values.values()].map((row) => row.monthlyValueCents)).toEqual([9000, 10000]);
  });

  it('leaves an undiscounted, unscheduled contract on its line rate', async () => {
    expect(await reportedMonthlyRecurring({ lines: [bundleLine()] })).toBe(50000);
  });
  it('uses the non-calendar service period containing the valuation date', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine()],
      cycles: [{ client_id: 'client-1', period_start_date: '2026-06-15', period_end_date: '2026-07-15' }],
      schedules: [schedule({ end_date: '2026-06-10' })],
    })).toBe(50000);
  });

  it('uses contract-anniversary boundaries independently of normalization', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine({ cadence_owner: 'contract' })],
      assignments: [{ client_contract_id: CLIENT_CONTRACT_ID, contract_id: CONTRACT_ID, start_date: '2026-01-15', is_active: true }],
      schedules: [schedule({ end_date: '2026-06-10' })],
    })).toBe(50000);
  });

  it('does not cap a contract-scoped fixed discount at its attachment line', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine({ custom_rate: 10000 }), bundleLine({ contract_line_id: 'line-2', custom_rate: 90000 })],
      lineDiscounts: [{ client_contract_id: CLIENT_CONTRACT_ID, contract_line_id: 'line-1', scope: 'contract', discount_type: 'fixed', value: 200 }],
    })).toBe(80000);
  });

  it('honors priority and remaining capacity for overlapping scopes', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine({ custom_rate: 10000 }), bundleLine({ contract_line_id: 'line-2', custom_rate: 90000 })],
      lineDiscounts: [
        { client_contract_id: CLIENT_CONTRACT_ID, contract_line_id: 'line-1', scope: 'line', discount_type: 'percentage', value: 1, priority: 2 },
        { client_contract_id: CLIENT_CONTRACT_ID, contract_line_id: 'line-2', scope: 'contract', discount_type: 'percentage', value: 0.1, priority: 1 },
      ],
    })).toBe(81000);
  });

  it('settles a definition linked to two lines only once', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine({ custom_rate: 10000 }), bundleLine({ contract_line_id: 'line-2', custom_rate: 90000 })],
      lineDiscounts: ['line-1', 'line-2'].map((line) => ({ discount_id: 'same', client_contract_id: CLIENT_CONTRACT_ID,
        contract_line_id: line, scope: 'contract', discount_type: 'percentage', value: 0.1 })),
    })).toBe(90000);
  });

  it('nets service-scoped recurring product discounts', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine({ custom_rate: null })],
      members: [{ contract_line_id: 'line-1', service_id: 'product', config_id: 'config', quantity: 1,
        item_kind: 'product', pricing_basis: 'unit', custom_rate: 10000, default_rate: 10000 }],
      assignmentDiscounts: [{ client_contract_id: CLIENT_CONTRACT_ID, scope: 'service', scope_service_id: 'product', discount_type: 'percentage', value: 0.1 }],
    })).toBe(9000);
  });

  it.each([0, 20000])('nets only the sold service prepaid fee with a %i fixed fee alongside', async (fixedFee) => {
    const fixture: Fixture = {
      lines: [bundleLine({ custom_rate: fixedFee })],
      prepaidBlocks: [{ contract_line_id: 'line-1', block_price: 10000, sold_as_service_id: 'prepaid-service' }],
      assignmentDiscounts: [{ client_contract_id: CLIENT_CONTRACT_ID, scope: 'service',
        scope_service_id: 'prepaid-service', discount_type: 'percentage', value: 0.1 }],
    };
    expect(await reportedMonthlyRecurring(fixture)).toBe(fixedFee + 9000);
    const { getContractMonthlyFixedValuesByContract } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyFixedValuesByContract(buildKnex(fixture), 'tenant-1', [CONTRACT_ID], '2026-06-15');
    expect(values.get(CONTRACT_ID)?.linePeriodCentsByLine.get('line-1')).toBe(fixedFee + 10000);
  });

  // pg hands DATE columns back as local-midnight Dates. East of UTC an instant
  // read of one lands a day early, which is why the engine's loader normalizes
  // them; the valuation reads the same column and must match.
  it.each(['America/New_York', 'Asia/Tokyo'])('keeps a pg DATE schedule boundary on its stored day in %s', async (timezone) => {
    const original = process.env.TZ;
    process.env.TZ = timezone;
    try {
      // The valued June period is [2026-06-01, 2026-07-01): an end date of
      // June 2 still covers it, June 1 does not. Read as an instant east of
      // UTC, June 2 becomes June 1 and the rate disappears a day early.
      for (const [endDay, expected] of [['2026-06-02', 90000], ['2026-06-01', 50000]] as const) {
        expect(await reportedMonthlyRecurring({
          lines: [bundleLine()],
          schedules: [schedule({
            effective_date: new Date('2026-01-01T00:00:00'),
            end_date: new Date(`${endDay}T00:00:00`),
          })],
        })).toBe(expected);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it.each(['America/New_York', 'Asia/Tokyo'])('reconstructs UTC coverage in %s, including reference anchors', async (timezone) => {
    const original = process.env.TZ;
    process.env.TZ = timezone;
    try {
      for (const cadenceOwner of ['client', 'contract']) {
        expect(await reportedMonthlyRecurring({
          lines: [bundleLine({ cadence_owner: cadenceOwner })],
          schedules: [schedule()],
          clients: [{ client_id: 'client-1', billing_cycle: 'bi-weekly' }],
          settings: [{ client_id: 'client-1', billing_cycle_anchor_day_of_week: 1,
            billing_cycle_anchor_reference_date: '2026-01-05' }],
        })).toBe(90000);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it('keeps historical assignment discounts out of the current overview rollup', async () => {
    const { getContractMonthlyFixedValuesByContract } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const values = await getContractMonthlyFixedValuesByContract(buildKnex({
      lines: [bundleLine()],
      assignments: [
        { client_contract_id: CLIENT_CONTRACT_ID, contract_id: CONTRACT_ID, start_date: '2026-01-01', is_active: true },
        { client_contract_id: 'old', contract_id: CONTRACT_ID, start_date: '2025-01-01', end_date: '2025-12-31', is_active: false },
      ],
      assignmentDiscounts: [{ client_contract_id: 'old', scope: 'contract', discount_type: 'fixed', value: 100 }],
    }), 'tenant-1', [CONTRACT_ID], '2026-06-15');
    expect(values.get(CONTRACT_ID)?.monthlyValueCents).toBe(50000);
  });

  it.each(['line', 'contract'] as const)('nets %s discounts overlapping service coverage, not just the as-of day', async (scope) => {
    for (const [start, end, expected] of [
      ['2026-06-01', '2026-06-10', 45000],
      ['2026-06-20', null, 45000],
      ['2026-05-01', '2026-06-01', 50000],
      ['2026-07-01', null, 50000],
    ] as const) {
      const row = { client_contract_id: CLIENT_CONTRACT_ID, scope, discount_type: 'percentage', value: 0.1,
        start_date: start, end_date: end };
      expect(await reportedMonthlyRecurring({
        lines: [bundleLine()],
        ...(scope === 'line' ? { lineDiscounts: [{ ...row, contract_line_id: 'line-1' }] } : { assignmentDiscounts: [row] }),
      })).toBe(expected);
    }
  });

  it('checks discount overlap against each line service period', async () => {
    expect(await reportedMonthlyRecurring({
      lines: [bundleLine(), bundleLine({ contract_line_id: 'line-2', cadence_owner: 'contract' })],
      assignments: [{ client_contract_id: CLIENT_CONTRACT_ID, contract_id: CONTRACT_ID, client_id: 'client-1',
        start_date: '2026-01-15', is_active: true }],
      assignmentDiscounts: [{ client_contract_id: CLIENT_CONTRACT_ID, scope: 'contract', discount_type: 'percentage',
        value: 0.1, start_date: '2026-06-01', end_date: '2026-06-10' }],
      // Only the calendar June line overlaps; the anniversary starts June 15.
    })).toBe(95000);
  });

  it.each([
    ['inactive', { is_active: false }],
    ['future', { start_date: '2026-07-01' }],
    ['expired', { end_date: '2026-05-31' }],
  ])('keeps a sole %s assignment net in both overview and report', async (_label, overrides) => {
    const { getContractMonthlyFixedValuesByContract, getContractMonthlyValuesByAssignment } = await import('@alga-psa/shared/billingClients/contractMonthlyValue');
    const fixture: Fixture = {
      lines: [bundleLine()],
      assignments: [{ client_contract_id: CLIENT_CONTRACT_ID, contract_id: CONTRACT_ID, client_id: 'client-1',
        start_date: '2026-01-01', is_active: true, ...overrides }],
      assignmentDiscounts: [{ client_contract_id: CLIENT_CONTRACT_ID, scope: 'contract', discount_type: 'percentage', value: 0.1 }],
    };
    const overview = await getContractMonthlyFixedValuesByContract(buildKnex(fixture), 'tenant-1', [CONTRACT_ID], '2026-06-15');
    const assignments = await getContractMonthlyValuesByAssignment(buildKnex(fixture), 'tenant-1', [CLIENT_CONTRACT_ID], '2026-06-15');
    expect(overview.get(CONTRACT_ID)?.monthlyValueCents).toBe(45000);
    expect(assignments.get(CLIENT_CONTRACT_ID)?.monthlyValueCents).toBe(45000);
    // Revenue excludes inactive assignments; its shared value map still nets them.
    if (_label !== 'inactive') expect(await reportedMonthlyRecurring(fixture)).toBe(45000);
    expect(overview.get(CONTRACT_ID)?.linePeriodCentsByLine.get('line-1')).toBe(50000);
  });

});
