import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commercialTimeEntryRowFilter } from '../../../../test-utils/commercialTimeEntryMock';

type Row = Record<string, any>;

function normalizeTableName(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0].trim();
}

function normalizeColumn(column: string): string {
  return column
    .replace(/^LOWER\(/i, '')
    .replace(/^DATE\(/i, '')
    .replace(/\)$/g, '')
    .replace(/^.*\./, '')
    .replace(/\s+as\s+.*$/i, '')
    .trim();
}

function compareValues(left: any, right: any) {
  if (left == null && right == null) {
    return 0;
  }
  if (left == null) {
    return -1;
  }
  if (right == null) {
    return 1;
  }
  return String(left).localeCompare(String(right));
}

function applyOperator(rowValue: any, operator: string, expected: any) {
  switch (operator) {
    case '=':
      return rowValue === expected;
    case '>=':
      return String(rowValue) >= String(expected);
    case '<=':
      return String(rowValue) <= String(expected);
    case '>':
      return String(rowValue) > String(expected);
    case '<':
      return String(rowValue) < String(expected);
    default:
      throw new Error(`Unsupported operator ${operator}`);
  }
}

function buildPredicate(
  columnOrCriteria: string | Record<string, any>,
  operatorOrValue?: any,
  maybeValue?: any,
) {
  if (typeof columnOrCriteria === 'object') {
    return (row: Row) =>
      Object.entries(columnOrCriteria).every(([column, expected]) =>
        row[normalizeColumn(column)] === expected,
      );
  }

  const column = normalizeColumn(columnOrCriteria);
  const operator = maybeValue === undefined ? '=' : operatorOrValue;
  const expected = maybeValue === undefined ? operatorOrValue : maybeValue;
  return (row: Row) => applyOperator(row[column], operator, expected);
}

function createQueryBuilder(rows: Row[]) {
  let resultRows = [...rows];

  const builder: any = {
    join: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    select: vi.fn(() => builder),
    where: vi.fn((columnOrCriteria: string | Record<string, any> | ((nestedBuilder: any) => void), operatorOrValue?: any, maybeValue?: any) => {
      if (typeof columnOrCriteria === 'function') {
        const clauses: Array<{ type: 'and' | 'or'; predicate: (row: Row) => boolean }> = [];
        const nestedBuilder = {
          where: (nestedColumnOrCriteria: string | Record<string, any>, nestedOperatorOrValue?: any, nestedMaybeValue?: any) => {
            clauses.push({
              type: 'and',
              predicate: buildPredicate(nestedColumnOrCriteria, nestedOperatorOrValue, nestedMaybeValue),
            });
            return nestedBuilder;
          },
          orWhere: (nestedColumnOrCriteria: string | Record<string, any>, nestedOperatorOrValue?: any, nestedMaybeValue?: any) => {
            clauses.push({
              type: 'or',
              predicate: buildPredicate(nestedColumnOrCriteria, nestedOperatorOrValue, nestedMaybeValue),
            });
            return nestedBuilder;
          },
          whereNull: (column: string) => {
            const normalized = normalizeColumn(column);
            clauses.push({
              type: 'and',
              predicate: (row: Row) => row[normalized] == null,
            });
            return nestedBuilder;
          },
          whereNotNull: (column: string) => {
            const normalized = normalizeColumn(column);
            clauses.push({
              type: 'and',
              predicate: (row: Row) => row[normalized] != null,
            });
            return nestedBuilder;
          },
          orWhereNull: (column: string) => {
            const normalized = normalizeColumn(column);
            clauses.push({
              type: 'or',
              predicate: (row: Row) => row[normalized] == null,
            });
            return nestedBuilder;
          },
          orWhereNotNull: (column: string) => {
            const normalized = normalizeColumn(column);
            clauses.push({
              type: 'or',
              predicate: (row: Row) => row[normalized] != null,
            });
            return nestedBuilder;
          },
          // client scoping is asserted by the in-process period match, not by this emulation
          whereIn: () => nestedBuilder,
          orWhereIn: () => nestedBuilder,
        };

        columnOrCriteria.call(nestedBuilder, nestedBuilder);
        resultRows = resultRows.filter((row) => {
          if (clauses.length === 0) {
            return true;
          }

          return clauses.reduce((matches, clause, index) => {
            const clauseResult = clause.predicate(row);
            if (index === 0) {
              return clauseResult;
            }
            return clause.type === 'or' ? matches || clauseResult : matches && clauseResult;
          }, false);
        });
        return builder;
      }

      const predicate = buildPredicate(columnOrCriteria, operatorOrValue, maybeValue);
      resultRows = resultRows.filter((row) => predicate(row));
      return builder;
    }),
    orWhere: vi.fn((columnOrCriteria: string | Record<string, any>, operatorOrValue?: any, maybeValue?: any) => {
      const predicate = buildPredicate(columnOrCriteria, operatorOrValue, maybeValue);
      const matchingRows = rows.filter((row) => predicate(row));
      const seen = new Set(resultRows);
      resultRows = [...resultRows, ...matchingRows.filter((row) => !seen.has(row))];
      return builder;
    }),
    whereIn: vi.fn((column: string, values: any[]) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => values.includes(row[normalized]));
      return builder;
    }),
    whereNotIn: vi.fn((column: string, values: any[]) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => !values.includes(row[normalized]));
      return builder;
    }),
    whereNull: vi.fn((column: string) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => row[normalized] == null);
      return builder;
    }),
    whereNotNull: vi.fn((column: string) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => row[normalized] != null);
      return builder;
    }),
    whereRaw: vi.fn((sql: string, args: any[] = []) => {
      const loweredLikeMatch = sql.match(/LOWER\((.+)\)\s+LIKE\s+\?/i);
      if (loweredLikeMatch) {
        const column = normalizeColumn(loweredLikeMatch[1] ?? '');
        const needle = String(args[0] ?? '').toLowerCase().replaceAll('%', '');
        resultRows = resultRows.filter((row) =>
          String(row[column] ?? '').toLowerCase().includes(needle),
        );
        return builder;
      }

      const dateCompareMatch = sql.match(/DATE\((.+)\)\s*(>=|<=)\s+\?/i);
      if (dateCompareMatch) {
        const column = normalizeColumn(dateCompareMatch[1] ?? '');
        const operator = dateCompareMatch[2] ?? '=';
        const expected = String(args[0] ?? '');
        resultRows = resultRows.filter((row) =>
          applyOperator(String(row[column] ?? '').slice(0, 10), operator, expected),
        );
        return builder;
      }

      const commercialOnly = commercialTimeEntryRowFilter(sql);
      if (commercialOnly) {
        resultRows = resultRows.filter(commercialOnly);
        return builder;
      }

      throw new Error(`Unsupported whereRaw expression: ${sql}`);
    }),
    orderBy: vi.fn((column: string, direction: 'asc' | 'desc' = 'asc') => {
      const normalized = normalizeColumn(column);
      resultRows = [...resultRows].sort((left, right) => {
        const comparison = compareValues(left[normalized], right[normalized]);
        return direction === 'desc' ? -comparison : comparison;
      });
      return builder;
    }),
    limit: vi.fn((count: number) => {
      resultRows = resultRows.slice(0, count);
      return builder;
    }),
    offset: vi.fn((count: number) => {
      resultRows = resultRows.slice(count);
      return builder;
    }),
    count: vi.fn(() => {
      resultRows = [{ count: resultRows.length }];
      return builder;
    }),
    first: vi.fn(async () => resultRows[0]),
    then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(resultRows).then(resolve, reject),
  };

  return builder;
}

const mocks = vi.hoisted(() => {
  const rowsByTable: Record<string, Row[]> = {};
  const missingTables = new Set<string>();

  const trx = vi.fn((tableName: string) => {
    const normalizedTableName = normalizeTableName(tableName);
    if (missingTables.has(normalizedTableName)) {
      throw new Error(`relation "${normalizedTableName}" does not exist`);
    }

    const rows = rowsByTable[normalizedTableName] ?? [];
    // These rows stand for periods joined to their contract line, which is active unless a test says otherwise.
    return createQueryBuilder(normalizedTableName === 'recurring_service_periods'
      ? rows.map((row) => ({ is_active: true, ...row }))
      : rows);
  }) as any;
  trx.raw = vi.fn((sql: string) => sql);

  return {
    missingTables,
    rowsByTable,
    trx,
    createTenantKnex: vi.fn(async () => ({ knex: trx })),
    resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
    withTransaction: vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) =>
      callback(trx),
    ),
  };
});

const engineMocks = vi.hoisted(() => ({
  previewFixedChargeAmountsForInvoiceWindow: vi.fn(async () => new Map<string, number>()),
}));

vi.mock('../../../../../packages/billing/src/lib/billing/billingEngine', async (importOriginal) => {
  const actual = await importOriginal<any>();
  // Only the fixed-amount preview is stubbed; the rest of the engine stays real
  // so unresolved non-contract charge reads keep working.
  class PreviewSpyBillingEngine extends actual.BillingEngine {
    previewFixedChargeAmountsForInvoiceWindow(...args: any[]) {
      return engineMocks.previewFixedChargeAmountsForInvoiceWindow(...(args as []));
    }
  }
  return { ...actual, BillingEngine: PreviewSpyBillingEngine };
});

// Not under test here: the stranded arrears-only line gap query has its own coverage, and the
// hand-rolled knex mock below does not model its recurring_service_periods query shape.
vi.mock('../../../../../packages/billing/src/actions/arrearsOnlyLineGaps', () => ({
  fetchStrandedArrearsOnlyLineGaps: vi.fn(async () => []),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        {
          user_id: 'user-1',
          tenant: 'tenant-1',
        },
        { tenant: 'tenant-1' },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', async () => {
  const { localDateForInstant } = await vi.importActual<typeof import('../../../../../packages/db/src/lib/workDate')>(
    '../../../../../packages/db/src/lib/workDate',
  );
  const { Temporal } = await import('@js-temporal/polyfill');

  return {
  localDateForInstant,
  resolveTenantToday: async () =>
    localDateForInstant(Temporal.Now.instant(), await mocks.resolveEffectiveTimeZone()),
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
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: mocks.withTransaction,
  resolveEffectiveTimeZone: mocks.resolveEffectiveTimeZone,
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<unknown>) => callback()),
  getTenantContext: vi.fn(async () => 'tenant-1'),
  };
});

const { getAvailableRecurringDueWork, getAvailableBillingPeriods } = await import(
  '../../../../../packages/billing/src/actions/billingAndTax'
);

describe('recurring due-work reader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mocks.resolveEffectiveTimeZone.mockResolvedValue('UTC');
    mocks.missingTables.clear();

    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-2',
        client_name: 'Bravo Co',
        billing_cycle_id: 'cycle-2025-02',
        billing_cycle: 'monthly',
        period_start_date: '2025-02-01',
        period_end_date: '2025-03-01',
        effective_date: '2025-02-01',
        invoice_id: null,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_name: 'Ignored Invoiced Client',
        billing_cycle_id: 'cycle-ignored',
        billing_cycle: 'monthly',
        period_start_date: '2025-01-01',
        period_end_date: '2025-02-01',
        effective_date: '2025-01-01',
        invoice_id: 'invoice-existing',
      },
    ];

    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_contract_line_id: 'assignment-1',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-01-01',
        end_date: null,
        is_active: true,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-2',
        client_contract_line_id: 'assignment-2',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-01-01',
        end_date: null,
        is_active: true,
      },
    ];

    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-contract-1',
        schedule_key: 'schedule:tenant-1:line-1:contract:arrears',
        period_key: 'period:2025-03-08:2025-04-08',
        lifecycle_state: 'generated',
        cadence_owner: 'contract',
        service_period_start: '2025-03-08',
        service_period_end: '2025-04-08',
        invoice_window_start: '2025-04-08',
        invoice_window_end: '2025-05-08',
        invoice_charge_detail_id: null,
        client_id: 'client-9',
        client_name: 'Zenith Health',
        billing_cycle_id: null,
        contract_id: 'contract-1',
        contract_name: 'Zenith Annual Support',
        contract_line_id: 'line-1',
        contract_line_name: 'Managed Services',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-client-1',
        schedule_key: 'schedule:tenant-1:assignment-1:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-1',
        contract_line_name: 'Acme Retainer',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-client-arrears-1',
        schedule_key: 'schedule:tenant-1:assignment-3:client:arrears',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-04-01',
        invoice_window_end: '2025-05-01',
        invoice_charge_detail_id: null,
        client_id: 'client-3',
        client_name: 'Wonder Co',
        billing_cycle_id: null,
        contract_id: 'contract-3',
        contract_name: 'Wonder Retainer',
        contract_line_id: 'assignment-3',
        contract_line_name: 'Wonder Fixed Fee',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-archived',
        schedule_key: 'schedule:tenant-1:line-archived:contract:arrears',
        period_key: 'period:2025-01-01:2025-02-01',
        lifecycle_state: 'archived',
        cadence_owner: 'contract',
        service_period_start: '2025-01-01',
        service_period_end: '2025-02-01',
        invoice_window_start: '2025-02-01',
        invoice_window_end: '2025-03-01',
        invoice_charge_detail_id: null,
        client_id: 'client-10',
        client_name: 'Archived Client',
        billing_cycle_id: null,
        contract_id: 'contract-archived',
        contract_name: 'Archived Contract',
        contract_line_id: 'line-archived',
        contract_line_name: 'Archived Line',
      },
    ];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('T001/T002: due-work reader loads persisted client-cadence and contract-cadence rows when `client_contract_lines` is absent', async () => {
    mocks.missingTables.add('client_contract_lines');

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
    });

    expect(result.total).toBe(3);
    expect(result.invoiceCandidates.map((candidate) => ({
      clientName: candidate.clientName,
      cadenceSource: candidate.cadenceSources[0],
      invoiceWindowEnd: candidate.windowEnd,
      executionIdentityKey: candidate.members[0]?.executionIdentityKey,
    }))).toEqual([
      {
        clientName: 'Zenith Health',
        cadenceSource: 'contract_anniversary',
        invoiceWindowEnd: '2025-05-08',
        executionIdentityKey:
          'contract_cadence_window:contract:client-9:contract-1:line-1:2025-04-08:2025-05-08',
      },
      {
        clientName: 'Wonder Co',
        cadenceSource: 'client_schedule',
        invoiceWindowEnd: '2025-05-01',
        executionIdentityKey:
          'client_cadence_window:client:client-3:schedule:tenant-1:assignment-3:client:arrears:period:2025-03-01:2025-04-01:2025-04-01:2025-05-01',
      },
      {
        clientName: 'Acme Co',
        cadenceSource: 'client_schedule',
        invoiceWindowEnd: '2025-04-01',
        executionIdentityKey:
          'client_cadence_window:client:client-1:schedule:tenant-1:assignment-1:client:advance:period:2025-03-01:2025-04-01:2025-03-01:2025-04-01',
      },
    ]);
  });

  it('T010: due-work reader pagination remains stable when rows include a mix of bridged and unbridged recurring windows', async () => {
    const firstPage = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 1,
    });
    const secondPage = await getAvailableRecurringDueWork({
      page: 2,
      pageSize: 1,
    });

    expect(firstPage.total).toBe(3);
    expect(firstPage.totalPages).toBe(3);
    expect(firstPage.invoiceCandidates.map((candidate) => candidate.members[0]?.executionIdentityKey)).toEqual([
      'contract_cadence_window:contract:client-9:contract-1:line-1:2025-04-08:2025-05-08',
    ]);
    expect(secondPage.invoiceCandidates.map((candidate) => candidate.members[0]?.executionIdentityKey)).toEqual([
      'client_cadence_window:client:client-3:schedule:tenant-1:assignment-3:client:arrears:period:2025-03-01:2025-04-01:2025-04-01:2025-05-01',
    ]);
    const thirdPage = await getAvailableRecurringDueWork({
      page: 3,
      pageSize: 1,
    });
    expect(thirdPage.invoiceCandidates.map((candidate) => candidate.members[0]?.executionIdentityKey)).toEqual([
      'client_cadence_window:client:client-1:schedule:tenant-1:assignment-1:client:advance:period:2025-03-01:2025-04-01:2025-03-01:2025-04-01',
    ]);
  });

  it('T011: due-work reader search by client name works for contract-cadence rows with no client billing-cycle record', async () => {
    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'zenith',
    });

    expect(result.total).toBe(1);
    expect(result.invoiceCandidates[0]).toMatchObject({
      clientName: 'Zenith Health',
      cadenceSources: ['contract_anniversary'],
    });
  });

  it('clientName filters the full candidate set before pagination and reports filtered totals', async () => {
    // Unfiltered order at pageSize 1: Zenith, Wonder, Acme — Acme sits on page 3.
    const unfiltered = await getAvailableRecurringDueWork({ page: 1, pageSize: 1 });
    const filtered = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 1,
      clientName: '  aCM ',
    });

    expect(filtered.invoiceCandidates.map((candidate) => candidate.clientName)).toEqual(['Acme Co']);
    expect(filtered.total).toBe(1);
    expect(filtered.totalPages).toBe(1);
    expect(unfiltered.total).toBe(3);
    expect(filtered.materializationGaps).toEqual(unfiltered.materializationGaps);

    const noMatch = await getAvailableRecurringDueWork({ page: 1, pageSize: 1, clientName: 'nomatch' });
    expect(noMatch.invoiceCandidates).toEqual([]);
    expect(noMatch.total).toBe(0);
    expect(noMatch.totalPages).toBe(0);
  });

  it('clientName does not narrow materializationGaps', async () => {
    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_name: 'Wonder Co',
        billing_cycle_id: 'cycle-2025-03',
        billing_cycle: 'monthly',
        period_start_date: '2025-03-01',
        period_end_date: '2025-04-01',
        effective_date: '2025-03-01',
        invoice_id: null,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_name: 'Wonder Co',
        billing_cycle_id: 'cycle-2025-04',
        billing_cycle: 'monthly',
        period_start_date: '2025-04-01',
        period_end_date: '2025-05-01',
        effective_date: '2025-04-01',
        invoice_id: null,
      },
    ];
    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_contract_line_id: 'assignment-3',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'arrears',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
    ];
    mocks.rowsByTable.recurring_service_periods = [];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      clientName: 'zenith',
    });

    expect(result.invoiceCandidates).toEqual([]);
    expect(result.materializationGaps).toEqual([
      expect.objectContaining({ clientId: 'client-3', clientName: 'Wonder Co' }),
    ]);
  });

  it('T012: due-work reader date filter operates on service-period-start dates for contract-cadence rows', async () => {
    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: {
        from: '2025-05-01',
        to: '2025-05-31',
      },
    });

    expect(result.total).toBe(0);
    expect(result.invoiceCandidates).toEqual([]);
  });

  it('T117: client-arrears rows stay visible by service-period filter but surface as not-yet-due until the selected to-date reaches the invoice window start', async () => {
    const beforeWindowStarts = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: {
        to: '2025-03-20',
      },
    });

    const blockedCandidate = beforeWindowStarts.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );

    // The invoice window has not opened yet, so the candidate is "not yet due"
    // (an arrears period still in progress) rather than blocked by a data
    // problem. It carries no alarming blockedReason and exposes the date the
    // window opens so the UI can say "Billable on <date>".
    expect(blockedCandidate).toMatchObject({
      servicePeriodStart: '2025-03-01',
      windowStart: '2025-04-01',
      canGenerate: false,
      notYetDue: true,
      availableOnDate: '2025-04-01',
      blockedReason: null,
    });

    const afterWindowStarts = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: {
        to: '2025-04-05',
      },
    });

    const readyCandidate = afterWindowStarts.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );

    expect(readyCandidate).toMatchObject({
      servicePeriodStart: '2025-03-01',
      windowStart: '2025-04-01',
      canGenerate: true,
      notYetDue: false,
      blockedReason: null,
    });
  });

  function installMarchArrearsClient3Row() {
    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-client-arrears-1',
        schedule_key: 'schedule:tenant-1:assignment-3:client:arrears',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        due_position: 'arrears',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-04-01',
        invoice_window_end: '2025-05-01',
        invoice_charge_detail_id: null,
        client_id: 'client-3',
        client_name: 'Wonder Co',
        billing_cycle_id: null,
        contract_id: 'contract-3',
        contract_name: 'Wonder Retainer',
        contract_line_id: 'assignment-3',
        contract_line_name: 'Wonder Fixed Fee',
      },
    ];
  }

  it('T-EC1: client-arrears calendar-month candidates surface month-end-close eligibility only on the final calendar day', async () => {
    installMarchArrearsClient3Row();

    // The billing-calendar "today" drives the flag: UTC timezone, so the tenant
    // local date equals the injected clock's UTC date.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-03-31T12:00:00.000Z'));

    const finalDay = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-03-31' },
    });
    const monthEndCandidate = finalDay.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    // 2025-03-31 is the last calendar day of the March service period
    // ([2025-03-01, 2025-04-01)) whose invoice window opens 2025-04-01.
    expect(monthEndCandidate).toMatchObject({
      servicePeriodStart: '2025-03-01',
      servicePeriodEnd: '2025-04-01',
      windowStart: '2025-04-01',
      canGenerate: false,
      notYetDue: true,
      availableOnDate: '2025-04-01',
      monthEndCloseEligible: true,
    });

    vi.setSystemTime(new Date('2025-03-30T12:00:00.000Z'));

    const dayBefore = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-03-30' },
    });
    const beforeCandidate = dayBefore.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    expect(beforeCandidate).toMatchObject({
      notYetDue: true,
      canGenerate: false,
      monthEndCloseEligible: false,
    });

    vi.setSystemTime(new Date('2025-04-01T12:00:00.000Z'));

    const windowOpened = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-04-01' },
    });
    const openCandidate = windowOpened.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    // Once the window opens, the ordinary generation path applies — the
    // manual month-end exception is no longer offered.
    expect(openCandidate).toMatchObject({
      notYetDue: false,
      canGenerate: true,
      monthEndCloseEligible: false,
    });
  });

  it('T-EC3: month-end flag tracks the billing-calendar today, not the search to-date', async () => {
    installMarchArrearsClient3Row();
    vi.useFakeTimers();

    // 2025-03-30T14:00Z is still 2025-03-30 in UTC but already
    // 2025-03-31T01:00 AEDT in Australia/Sydney — the final calendar day.
    // A search window ending EARLIER (matching the UTC date) must not hide the
    // flag, and a search ending LATER (after the window would open) must not
    // either: eligibility is decided by the tenant's billing calendar alone.
    vi.setSystemTime(new Date('2025-03-30T14:00:00.000Z'));
    mocks.resolveEffectiveTimeZone.mockResolvedValue('Australia/Sydney');

    const earlierSearch = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-03-30' },
    });
    const earlierCandidate = earlierSearch.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    expect(earlierCandidate).toMatchObject({
      monthEndCloseEligible: true,
      // asOf semantics are untouched: the window has not opened for this
      // search end, so the candidate is still surfaced as not-yet-due.
      canGenerate: false,
      notYetDue: true,
    });

    const laterSearch = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-04-10' },
    });
    const laterCandidate = laterSearch.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    expect(laterCandidate).toMatchObject({
      monthEndCloseEligible: true,
      canGenerate: true,
      notYetDue: false,
    });
  });

  it('T-EC4: month-end flag stays off when the billing-calendar today is not the final calendar day, even if the search to-date is', async () => {
    installMarchArrearsClient3Row();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-03-29T12:00:00.000Z'));
    mocks.resolveEffectiveTimeZone.mockResolvedValue('UTC');

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-03-31' },
    });
    const candidate = result.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    // The search says the 31st (the old code would have flagged it), but the
    // tenant's billing calendar reads the 29th — the server gate would reject
    // the close, so the listing must not offer it.
    expect(candidate).toMatchObject({
      notYetDue: true,
      canGenerate: false,
      monthEndCloseEligible: false,
    });
  });

  it('T-EC5: Sydney/UTC boundary — flag off when UTC still reads the final day but the tenant calendar has not reached it', async () => {
    installMarchArrearsClient3Row();
    vi.useFakeTimers();

    // 2025-03-31T05:00Z is already 2025-03-31 in UTC (naively the final day)
    // but still 2025-03-30T19:00 in Pacific/Honolulu (UTC-10) — the day before,
    // so the manual close must not be offered. A UTC-host "today" fallback would
    // wrongly flag it.
    vi.setSystemTime(new Date('2025-03-31T05:00:00.000Z'));
    mocks.resolveEffectiveTimeZone.mockResolvedValue('Pacific/Honolulu');

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      dateRange: { to: '2025-03-31' },
    });
    const candidate = result.invoiceCandidates.find(
      (candidate) => candidate.clientId === 'client-3',
    );
    expect(candidate).toMatchObject({
      monthEndCloseEligible: false,
    });
  });

  // Each instant falls on a different calendar day for the tenant and the server.
  // `boundary` is the later of the two days, so the server's clock and the
  // tenant's calendar give opposite answers for something dated on it.
  describe.each([
    {
      label: 'Sydney tenant, ahead of a UTC server',
      tenantZone: 'Australia/Sydney', serverZone: 'UTC', now: '2027-01-15T14:00:00.000Z',
      tenantDay: '2027-01-16', boundary: '2027-01-16',
    },
    {
      label: 'Honolulu tenant, behind a UTC server',
      tenantZone: 'Pacific/Honolulu', serverZone: 'UTC', now: '2027-01-15T05:00:00.000Z',
      tenantDay: '2027-01-14', boundary: '2027-01-15',
    },
    {
      // resolveEffectiveTimeZone returns UTC for a tenant with no saved zone.
      label: 'tenant with no timezone (UTC), behind a Sydney server',
      tenantZone: 'UTC', serverZone: 'Australia/Sydney', now: '2027-01-15T14:00:00.000Z',
      tenantDay: '2027-01-15', boundary: '2027-01-16',
    },
  ])('tenant-local cutoffs: $label', ({ tenantZone, serverZone, now, tenantDay, boundary }) => {
    const originalServerZone = process.env.TZ;

    beforeEach(() => {
      process.env.TZ = serverZone;
      vi.useFakeTimers();
      vi.setSystemTime(new Date(now));
      mocks.resolveEffectiveTimeZone.mockResolvedValue(tenantZone);
      mocks.rowsByTable.client_contracts = [];
    });

    afterEach(() => {
      if (originalServerZone === undefined) delete process.env.TZ;
      else process.env.TZ = originalServerZone;
    });

    async function dueWorkCandidate(dateRange?: { to: string }) {
      installMarchArrearsClient3Row();
      mocks.rowsByTable.client_billing_cycles = [];
      Object.assign(mocks.rowsByTable.recurring_service_periods[0], {
        service_period_start: '2026-12-16',
        service_period_end: boundary,
        invoice_window_start: boundary,
        invoice_window_end: '2027-02-16',
      });
      const result = await getAvailableRecurringDueWork({ page: 1, pageSize: 10, dateRange });
      return result.invoiceCandidates[0];
    }

    it('dates the default as-of day on the tenant calendar', async () => {
      const ready = tenantDay >= boundary;

      expect(await dueWorkCandidate()).toMatchObject({
        windowStart: boundary,
        canGenerate: ready,
        notYetDue: !ready,
      });
    });

    it('lets an explicit to-date win over the tenant calendar', async () => {
      const dayBefore = new Date(Date.parse(boundary) - 86_400_000).toISOString().slice(0, 10);

      expect(await dueWorkCandidate({ to: boundary })).toMatchObject({ canGenerate: true, notYetDue: false });
      expect(await dueWorkCandidate({ to: dayBefore })).toMatchObject({ canGenerate: false, notYetDue: true });
    });

    it('flags early billing periods against the tenant calendar', async () => {
      mocks.rowsByTable.client_billing_cycles = [
        {
          tenant: 'tenant-1',
          client_id: 'client-3',
          client_name: 'Wonder Co',
          billing_cycle_id: 'cycle-boundary',
          billing_cycle: 'monthly',
          period_start_date: '2026-12-16',
          period_end_date: boundary,
          effective_date: '2026-12-16',
          invoice_id: null,
        },
      ];

      const result = await getAvailableBillingPeriods({});

      expect(result.periods).toEqual([
        expect.objectContaining({ period_end_date: boundary, is_early: boundary > tenantDay }),
      ]);
    });
  });

  it('T118: client-arrears materialization gaps align to the following invoice window instead of inventing a same-period repair gap', async () => {
    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_name: 'Wonder Co',
        billing_cycle_id: 'cycle-2025-03',
        billing_cycle: 'monthly',
        period_start_date: '2025-03-01',
        period_end_date: '2025-04-01',
        effective_date: '2025-03-01',
        invoice_id: null,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_name: 'Wonder Co',
        billing_cycle_id: 'cycle-2025-04',
        billing_cycle: 'monthly',
        period_start_date: '2025-04-01',
        period_end_date: '2025-05-01',
        effective_date: '2025-04-01',
        invoice_id: null,
      },
    ];

    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-3',
        client_contract_line_id: 'assignment-3',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'arrears',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
    ];

    mocks.rowsByTable.recurring_service_periods = [];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
    });

    expect(result.invoiceCandidates).toEqual([]);
    expect(result.materializationGaps).toEqual([
      expect.objectContaining({
        clientId: 'client-3',
        scheduleKey: 'schedule:tenant-1:assignment-3:client:arrears',
        periodKey: 'period:2025-03-01:2025-04-01',
        servicePeriodStart: '2025-03-01',
        servicePeriodEnd: '2025-04-01',
        invoiceWindowStart: '2025-04-01',
        invoiceWindowEnd: '2025-05-01',
      }),
    ]);
  });

  it('T003: due-work reader resolves client-cadence materialization gaps from surviving tables when `client_contract_lines` is absent', async () => {
    mocks.missingTables.add('client_contract_lines');

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
    });

    expect(result.materializationGaps).toEqual([
      {
        executionIdentityKey:
          'client_cadence_window:client:client-2:schedule:tenant-1:assignment-2:client:advance:period:2025-02-01:2025-03-01:2025-02-01:2025-03-01',
        selectionKey:
          'recurring-run-selection:client_cadence_window:client:client-2:schedule:tenant-1:assignment-2:client:advance:period:2025-02-01:2025-03-01:2025-02-01:2025-03-01',
        clientId: 'client-2',
        clientName: 'Bravo Co',
        scheduleKey: 'schedule:tenant-1:assignment-2:client:advance',
        periodKey: 'period:2025-02-01:2025-03-01',
        billingCycleId: 'cycle-2025-02',
        invoiceWindowStart: '2025-02-01',
        invoiceWindowEnd: '2025-03-01',
        servicePeriodStart: '2025-02-01',
        servicePeriodEnd: '2025-03-01',
        reason: 'missing_service_period_materialization',
        detail:
          "This client's billing schedule changed, so these charges are out of date and need to be rebuilt before they can be invoiced.",
      },
    ]);
    expect(result.invoiceCandidates.map((candidate) => candidate.clientId)).not.toContain('client-2');
  });

  it('T119: backfill-materialized compatibility rows stay out of ready invoice work so the canonical repair gap remains visible', async () => {
    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: 'cycle-2025-03',
        billing_cycle: 'monthly',
        period_start_date: '2025-03-01',
        period_end_date: '2025-04-01',
        effective_date: '2025-03-01',
        invoice_id: null,
      },
    ];

    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_contract_line_id: 'assignment-canonical',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_contract_line_id: 'assignment-compatibility',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
    ];

    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-backfill-compatibility',
        schedule_key: 'schedule:tenant-1:assignment-compatibility:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        reason_code: 'backfill_materialization',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: 'cycle-2025-03',
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-compatibility',
        contract_line_name: 'Compatibility Fixed Fee',
      },
    ];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'Acme',
    });

    expect(result.invoiceCandidates).toEqual([]);
    expect(result.materializationGaps).toEqual([
      expect.objectContaining({
        clientId: 'client-1',
        scheduleKey: 'schedule:tenant-1:assignment-canonical:client:advance',
        periodKey: 'period:2025-03-01:2025-04-01',
        reason: 'missing_service_period_materialization',
      }),
    ]);
  });

  it('T120: singleton backfill-materialized rows remain ready when they already satisfy the canonical execution identity', async () => {
    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-hourly',
        client_name: 'AI Med Consult',
        billing_cycle_id: 'cycle-2025-03',
        billing_cycle: 'monthly',
        period_start_date: '2025-03-01',
        period_end_date: '2025-04-01',
        effective_date: '2025-03-01',
        invoice_id: null,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-hourly',
        client_name: 'AI Med Consult',
        billing_cycle_id: 'cycle-2025-04',
        billing_cycle: 'monthly',
        period_start_date: '2025-04-01',
        period_end_date: '2025-05-01',
        effective_date: '2025-04-01',
        invoice_id: null,
      },
    ];

    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-hourly',
        client_contract_line_id: 'assignment-hourly',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'arrears',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
    ];

    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-ai-med-hourly',
        schedule_key: 'schedule:tenant-1:assignment-hourly:client:arrears',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        reason_code: 'backfill_materialization',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-04-01',
        invoice_window_end: '2025-05-01',
        invoice_charge_detail_id: null,
        client_id: 'client-hourly',
        client_name: 'AI Med Consult',
        billing_cycle_id: 'cycle-2025-04',
        contract_id: 'contract-hourly',
        contract_name: 'Software Development Services',
        contract_line_id: 'assignment-hourly',
        contract_line_name: 'Software Development Services - Hourly',
      },
    ];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'AI Med',
    });

    expect(result.materializationGaps).toEqual([]);
    expect(result.invoiceCandidates).toHaveLength(1);
    expect(result.invoiceCandidates[0]).toMatchObject({
      clientId: 'client-hourly',
      clientName: 'AI Med Consult',
      servicePeriodStart: '2025-03-01',
      servicePeriodEnd: '2025-04-01',
      windowStart: '2025-04-01',
      windowEnd: '2025-05-01',
      cadenceSources: ['client_schedule'],
    });
  });

  it('T106: due-work candidate grouping keeps one parent candidate per client + invoice window while surfacing financial split reasons', async () => {
    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-split-1',
        schedule_key: 'schedule:tenant-1:assignment-1:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-1',
        contract_line_name: 'Acme Retainer',
        client_contract_id: 'cc-1',
        currency_code: 'USD',
        tax_source: 'internal',
        export_shape_key: 'default-export',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-split-2',
        schedule_key: 'schedule:tenant-1:assignment-2:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-2',
        contract_line_name: 'Acme Backup',
        client_contract_id: 'cc-1',
        currency_code: 'EUR',
        tax_source: 'pending_external',
        export_shape_key: 'default-export',
      },
    ];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'Acme',
    });

    expect(result.invoiceCandidates).toHaveLength(1);
    expect(result.invoiceCandidates[0]?.memberCount).toBe(2);
    expect(result.invoiceCandidates[0]?.splitReasons).toContain('financial_constraint');
  });

  it('T030: same-client no-PO recurring rows group into one parent candidate that remains combinable on PO scope', async () => {
    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-contract-scope-1',
        schedule_key: 'schedule:tenant-1:assignment-1:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-1',
        contract_line_name: 'Acme Retainer',
        client_contract_id: 'cc-1',
        po_required: false,
        currency_code: 'USD',
        tax_source: 'internal',
        export_shape_key: 'default-export',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-contract-scope-2',
        schedule_key: 'schedule:tenant-1:assignment-2:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-2',
        contract_line_name: 'Acme Backup',
        client_contract_id: 'cc-2',
        po_required: false,
        currency_code: 'USD',
        tax_source: 'internal',
        export_shape_key: 'default-export',
      },
    ];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'Acme',
    });

    expect(result.invoiceCandidates).toHaveLength(1);
    expect(result.invoiceCandidates[0]?.memberCount).toBe(2);
    expect(result.invoiceCandidates[0]?.splitReasons).toContain('single_contract');
    expect(result.invoiceCandidates[0]?.splitReasons).not.toContain('purchase_order_scope');
  });

  it('T031: same-client rows with incompatible PO scopes remain grouped in one parent candidate but carry purchase-order split reasons', async () => {
    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-po-scope-1',
        schedule_key: 'schedule:tenant-1:assignment-1:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-1',
        contract_line_name: 'Acme Retainer',
        client_contract_id: 'cc-1',
        po_required: true,
        currency_code: 'USD',
        tax_source: 'internal',
        export_shape_key: 'default-export',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-po-scope-2',
        schedule_key: 'schedule:tenant-1:assignment-2:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-2',
        contract_line_name: 'Acme Backup',
        client_contract_id: 'cc-2',
        po_required: true,
        currency_code: 'USD',
        tax_source: 'internal',
        export_shape_key: 'default-export',
      },
    ];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'Acme',
    });

    expect(result.invoiceCandidates).toHaveLength(1);
    expect(result.invoiceCandidates[0]?.memberCount).toBe(2);
    expect(result.invoiceCandidates[0]?.splitReasons).toContain('single_contract');
    expect(result.invoiceCandidates[0]?.splitReasons).toContain('purchase_order_scope');
  });

  it('T039: a client-cadence materialization gap blocks sibling assignment candidates that share the same client invoice window', async () => {
    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: 'cycle-2025-03',
        billing_cycle: 'monthly',
        period_start_date: '2025-03-01',
        period_end_date: '2025-04-01',
        effective_date: '2025-03-01',
        invoice_id: null,
      },
    ];

    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_contract_line_id: 'assignment-line-ready',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_contract_line_id: 'assignment-line-gap',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-03-01',
        end_date: null,
        is_active: true,
      },
    ];

    mocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-ready',
        schedule_key: 'schedule:tenant-1:assignment-line-ready:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: 'cycle-2025-03',
        contract_id: 'contract-2',
        contract_name: 'Acme Monthly Support',
        contract_line_id: 'assignment-line-ready',
        contract_line_name: 'Acme Ready',
        client_contract_id: 'cc-ready',
        currency_code: 'USD',
        tax_source: 'internal',
        export_shape_key: 'default-export',
      },
    ];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'Acme',
    });

    expect(result.materializationGaps).toEqual([
      expect.objectContaining({
        clientId: 'client-1',
        scheduleKey: 'schedule:tenant-1:assignment-line-gap:client:advance',
        periodKey: 'period:2025-03-01:2025-04-01',
      }),
    ]);
    expect(result.invoiceCandidates).toHaveLength(1);
    // Gaps describe obligations with no persisted row, so production blocks the
    // whole client invoice window as partially materialized.
    expect(result.invoiceCandidates[0]).toMatchObject({
      canGenerate: false,
      blockedReason:
        'Recurring service periods are partially materialized for this window. Repair service periods before generation.',
      memberCount: 1,
    });
    expect(result.invoiceCandidates[0]?.members[0]?.scheduleKey).toBe(
      'schedule:tenant-1:assignment-line-ready:client:advance',
    );
  });

  it('T040: Date-valued billing cycle rows are normalized before client-cadence materialization gap sorting', async () => {
    mocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: 'cycle-2025-03',
        billing_cycle: 'monthly',
        period_start_date: new Date('2025-03-01T00:00:00.000Z'),
        period_end_date: new Date('2025-04-01T00:00:00.000Z'),
        effective_date: new Date('2025-03-01T00:00:00.000Z'),
        invoice_id: null,
      },
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_name: 'Acme Co',
        billing_cycle_id: 'cycle-2025-02',
        billing_cycle: 'monthly',
        period_start_date: new Date('2025-02-01T00:00:00.000Z'),
        period_end_date: new Date('2025-03-01T00:00:00.000Z'),
        effective_date: new Date('2025-02-01T00:00:00.000Z'),
        invoice_id: null,
      },
    ];

    mocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-1',
        client_contract_line_id: 'assignment-line-gap',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-02-01',
        end_date: null,
        is_active: true,
      },
    ];

    mocks.rowsByTable.recurring_service_periods = [];

    const result = await getAvailableRecurringDueWork({
      page: 1,
      pageSize: 10,
      searchTerm: 'Acme',
    });

    expect(result.materializationGaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          clientId: 'client-1',
          billingCycleId: 'cycle-2025-03',
          servicePeriodStart: '2025-03-01',
          servicePeriodEnd: '2025-04-01',
          invoiceWindowStart: '2025-03-01',
          invoiceWindowEnd: '2025-04-01',
        }),
        expect.objectContaining({
          clientId: 'client-1',
          billingCycleId: 'cycle-2025-02',
          servicePeriodStart: '2025-02-01',
          servicePeriodEnd: '2025-03-01',
          invoiceWindowStart: '2025-02-01',
          invoiceWindowEnd: '2025-03-01',
        }),
      ]),
    );
  });

  describe('fixed-amount pricing runs after pagination', () => {
    const fixedRow = (suffix: string, windowStart: string, windowEnd: string) => ({
      tenant: 'tenant-1',
      record_id: `rsp-fixed-${suffix}`,
      schedule_key: `schedule:tenant-1:line-${suffix}:client:arrears`,
      period_key: `period:${windowStart}:${windowEnd}`,
      lifecycle_state: 'generated',
      cadence_owner: 'client',
      service_period_start: windowStart,
      service_period_end: windowEnd,
      invoice_window_start: windowStart,
      invoice_window_end: windowEnd,
      invoice_charge_detail_id: null,
      client_id: `client-${suffix}`,
      client_name: `Client ${suffix.toUpperCase()}`,
      billing_cycle_id: null,
      contract_id: `contract-${suffix}`,
      contract_name: `Contract ${suffix}`,
      contract_line_id: `line-${suffix}`,
      contract_line_name: `Line ${suffix}`,
      contract_line_type: 'Fixed',
      client_contract_id: `cc-${suffix}`,
    });

    beforeEach(() => {
      mocks.rowsByTable.client_billing_cycles = [];
      mocks.rowsByTable.client_contracts = [];
      mocks.rowsByTable.recurring_service_periods = [
        fixedRow('a', '2025-05-01', '2025-06-01'),
        fixedRow('b', '2025-04-01', '2025-05-01'),
        fixedRow('c', '2025-03-01', '2025-04-01'),
      ];
      engineMocks.previewFixedChargeAmountsForInvoiceWindow.mockImplementation(
        async (clientId: string) => new Map([[`line-${clientId.replace('client-', '')}`, 4500]]),
      );
    });

    it('T121: prices only the visible page of invoice candidates', async () => {
      const result = await getAvailableRecurringDueWork({ page: 1, pageSize: 1 });

      expect(result.total).toBe(3);
      expect(result.totalPages).toBe(3);
      expect(result.invoiceCandidates).toHaveLength(1);
      expect(result.invoiceCandidates[0]?.clientId).toBe('client-a');
      expect(result.invoiceCandidates[0]?.members[0]?.amountCents).toBe(4500);
      expect(engineMocks.previewFixedChargeAmountsForInvoiceWindow).toHaveBeenCalledTimes(1);
      expect(engineMocks.previewFixedChargeAmountsForInvoiceWindow).toHaveBeenCalledWith(
        'client-a',
        '2025-05-01',
        '2025-06-01',
        expect.anything(),
      );
    });

    it('T122: prices the requested page rather than the first one', async () => {
      const result = await getAvailableRecurringDueWork({ page: 3, pageSize: 1 });

      expect(result.invoiceCandidates[0]?.clientId).toBe('client-c');
      expect(result.invoiceCandidates[0]?.members[0]?.amountCents).toBe(4500);
      expect(engineMocks.previewFixedChargeAmountsForInvoiceWindow).toHaveBeenCalledTimes(1);
      expect(engineMocks.previewFixedChargeAmountsForInvoiceWindow).toHaveBeenCalledWith(
        'client-c',
        '2025-03-01',
        '2025-04-01',
        expect.anything(),
      );
    });
  });
});
