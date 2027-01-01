import { describe, expect, it } from 'vitest';
import { commercialTimeEntryRowFilter } from '../../../../test-utils/commercialTimeEntryMock';
import {
  applyHourlyBillableTimeEligibilityFilters,
  applyHourlyBillableTimeWindowFilters,
  classifyRecurringBillableActivityOutcome,
  classifyUsageServicePeriodStatus,
  isHourlyTimeEntryEligibleForWindow,
  isProbeOutcomeNoBillableActivity,
  resolveUsageBilledServiceIds,
  type HourlyTimeEligibilityFixtureRow,
  type UsagePeriodTotalFixtureRow,
  type UsageTrackingFixtureRow,
} from '../../../../../packages/billing/src/lib/billing/recurringBillableActivityProbe';

/**
 * T006: Verifies that the shared probe predicate (`isHourlyTimeEntryEligibleForWindow`)
 * and the Knex query builder predicates used by `BillingEngine`'s hourly loader
 * (`applyHourlyBillableTimeEligibilityFilters` + `applyHourlyBillableTimeWindowFilters`)
 * agree on every fixture (approved, unapproved, invoiced, zero-duration,
 * non-billable/internal, fixed-price project, uniquely assignable unassigned,
 * carried-window time, and boundary timestamps).
 */

type FilterRow = HourlyTimeEligibilityFixtureRow & {
  id: string;
  tenant: string;
  entry_id: string;
};

/**
 * Minimal Knex-like query evaluator that executes the exact clauses attached by
 * `applyHourlyBillableTimeEligibilityFilters` and `applyHourlyBillableTimeWindowFilters`
 * against an in-memory fixture set so we prove SQL-builder and JS-predicate parity.
 */
function runKnexPredicateFilter(
  rows: FilterRow[],
  build: (qb: any) => void,
): string[] {
  const colVal = (row: FilterRow, col: string): unknown => {
    switch (col) {
      case 'time_entries.tenant':
        return row.tenant;
      case 'time_entries.invoiced':
        return row.invoiced;
      case 'time_entries.service_id':
        return row.service_id;
      case 'time_entries.billable_duration':
        return row.billable_duration;
      case 'time_entries.contract_line_id':
        return row.contract_line_id;
      case 'time_entries.work_item_type':
        return row.work_item_type;
      case 'time_entries.approval_status':
        return row.approval_status;
      case 'time_entries.start_time':
        return row.start_time;
      case 'time_entries.end_time':
        return row.end_time;
      case 'project_tasks.task_id':
        return row.project_task_id ?? null;
      case 'tickets.ticket_id':
        return row.ticket_id ?? null;
      case 'projects.client_id':
        return row.project_client_id ?? null;
      case 'tickets.client_id':
        return row.ticket_client_id ?? null;
      case 'projects.project_id':
        return row.project_id ?? null;
      default:
        throw new Error(`Unexpected column in predicate test: ${col}`);
    }
  };

  const toComparable = (val: unknown): number | string => {
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val)) {
      return Date.parse(val.length === 10 ? `${val}T00:00:00.000Z` : val);
    }
    return val as number | string;
  };

  const makeGroup = () => {
    const clauses: Array<{ op: 'and' | 'or'; fn: (row: FilterRow) => boolean }> = [];
    const add = (op: 'and' | 'or', fn: (row: FilterRow) => boolean) => {
      clauses.push({ op, fn });
      return qb;
    };

    const evalComparison = (col: string, operatorOrValue: unknown, maybeVal?: unknown) => {
      const operator = maybeVal === undefined ? '=' : String(operatorOrValue);
      const expected = maybeVal === undefined ? operatorOrValue : maybeVal;
      return (row: FilterRow) => {
        const actual = colVal(row, col);
        switch (operator) {
          case '=':
            return actual === expected;
          case '>':
            return Number(actual) > Number(expected);
          case '>=':
            return toComparable(actual) >= toComparable(expected);
          case '<':
            return toComparable(actual) < toComparable(expected);
          default:
            throw new Error(`Unsupported operator ${operator}`);
        }
      };
    };

    const qb: any = {
      where(arg1: unknown, arg2?: unknown, arg3?: unknown) {
        if (typeof arg1 === 'function') {
          const child = makeGroup();
          arg1.call(child.qb, child.qb);
          return add('and', child.evaluate);
        }
        if (typeof arg1 === 'object' && arg1 !== null) {
          const entries = Object.entries(arg1);
          return add('and', (row) => entries.every(([k, v]) => colVal(row, k) === v));
        }
        return add('and', evalComparison(String(arg1), arg2, arg3));
      },
      orWhere(arg1: unknown, arg2?: unknown, arg3?: unknown) {
        if (typeof arg1 === 'function') {
          const child = makeGroup();
          arg1.call(child.qb, child.qb);
          return add('or', child.evaluate);
        }
        return add('or', evalComparison(String(arg1), arg2, arg3));
      },
      whereRaw(sql: string) {
        const commercialOnly = commercialTimeEntryRowFilter(sql);
        if (commercialOnly) {
          return add('and', commercialOnly);
        }
        throw new Error(`Unexpected whereRaw SQL: ${sql}`);
      },
      whereIn(col: string, values: unknown[]) {
        return add('and', (row) => values.includes(colVal(row, col)));
      },
      orWhereNotIn(col: string, values: unknown[]) {
        return add('or', (row) => !values.includes(colVal(row, col)));
      },
      whereNull(col: string) {
        return add('and', (row) => colVal(row, col) == null);
      },
      whereNotNull(col: string) {
        return add('and', (row) => colVal(row, col) != null);
      },
    };

    const evaluate = (row: FilterRow): boolean => {
      if (clauses.length === 0) return true;
      let acc = clauses[0].fn(row);
      for (let i = 1; i < clauses.length; i += 1) {
        const clause = clauses[i];
        acc = clause.op === 'or' ? acc || clause.fn(row) : acc && clause.fn(row);
      }
      return acc;
    };

    return { qb, evaluate };
  };

  const root = makeGroup();
  build(root.qb);
  return rows.filter(root.evaluate).map((r) => r.id);
}

describe('recurringBillableActivityProbe: shared hourly predicate parity (T006)', () => {
  const baseParams = {
    tenant: 'tenant-1',
    clientId: 'client-1',
    contractLineId: 'line-1',
    configuredServiceIds: ['svc-hourly', 'svc-shared'],
    uniquelyAssignableServiceIds: ['svc-hourly'],
    fixedPriceProjectIds: ['proj-fixed'],
    servicePeriodStartExclusive: '2025-02-01',
    servicePeriodEndExclusive: '2025-03-01',
    carriedWindows: [
      { startInclusive: '2025-01-01', endExclusive: '2025-02-01' },
    ],
  };

  const baseEntry: FilterRow = {
    id: 'base',
    entry_id: 'base',
    tenant: 'tenant-1',
    invoiced: false,
    billing_mode: 'commercial',
    billable_duration: 60,
    approval_status: 'APPROVED',
    service_id: 'svc-hourly',
    contract_line_id: 'line-1',
    work_item_type: 'ticket',
    ticket_id: 'ticket-1',
    ticket_client_id: 'client-1',
    project_task_id: null,
    project_id: null,
    project_client_id: null,
    start_time: '2025-02-10T10:00:00.000Z',
    end_time: '2025-02-10T11:00:00.000Z',
  };

  const fixtures: Array<{ row: FilterRow; expected: boolean; label: string }> = [
    {
      label: 'approved billable ticket time inside current window',
      row: { ...baseEntry, id: 'eligible-current' },
      expected: true,
    },
    {
      label: 'unapproved time inside current window',
      row: { ...baseEntry, id: 'unapproved', approval_status: 'PENDING' },
      expected: false,
    },
    {
      label: 'already invoiced time inside current window',
      row: { ...baseEntry, id: 'already-invoiced', invoiced: true },
      expected: false,
    },
    {
      label: 'zero billable duration',
      row: { ...baseEntry, id: 'zero-duration', billable_duration: 0 },
      expected: false,
    },
    {
      label: 'non-billable operational time (billing_mode = operational)',
      row: { ...baseEntry, id: 'non-billable-operational', billing_mode: 'operational' },
      expected: false,
    },
    {
      label: 'approved assigned time in carried-forward (billed/skipped) window',
      row: {
        ...baseEntry,
        id: 'carried-window-assigned',
        start_time: '2025-01-15T09:00:00.000Z',
        end_time: '2025-01-15T10:00:00.000Z',
      },
      expected: true,
    },
    {
      label: 'unassigned time in carried-forward window (carried time requires explicit line assignment)',
      row: {
        ...baseEntry,
        id: 'carried-window-unassigned',
        contract_line_id: null,
        start_time: '2025-01-15T09:00:00.000Z',
        end_time: '2025-01-15T10:00:00.000Z',
      },
      expected: false,
    },
    {
      label: 'unassigned time in current window with uniquely assignable service',
      row: {
        ...baseEntry,
        id: 'unique-unassigned-current',
        contract_line_id: null,
        service_id: 'svc-hourly',
      },
      expected: true,
    },
    {
      label: 'unassigned time in current window with non-unique shared service',
      row: {
        ...baseEntry,
        id: 'non-unique-unassigned-current',
        contract_line_id: null,
        service_id: 'svc-shared',
      },
      expected: false,
    },
    {
      label: 'time on a fixed-price project excluded',
      row: {
        ...baseEntry,
        id: 'fixed-price-project',
        work_item_type: 'project_task',
        ticket_id: null,
        ticket_client_id: null,
        project_task_id: 'task-1',
        project_id: 'proj-fixed',
        project_client_id: 'client-1',
      },
      expected: false,
    },
    {
      label: 'time outside both current and carried windows (too old)',
      row: {
        ...baseEntry,
        id: 'outside-window-old',
        start_time: '2024-12-20T10:00:00.000Z',
        end_time: '2024-12-20T11:00:00.000Z',
      },
      expected: false,
    },
    {
      label: 'time ending at exclusive period end boundary',
      row: {
        ...baseEntry,
        id: 'boundary-end-exclusive',
        start_time: '2025-02-28T23:00:00.000Z',
        end_time: '2025-03-01T00:00:00.000Z',
      },
      expected: false,
    },
  ];

  it('agrees between the pure probe predicate and the engine Knex filter builders on every fixture', () => {
    const allRows = fixtures.map((f) => f.row);
    const engineMatchedIds = runKnexPredicateFilter(allRows, (qb) => {
      applyHourlyBillableTimeEligibilityFilters(qb, baseParams);
      applyHourlyBillableTimeWindowFilters(qb, baseParams);
    });
    const probeMatchedIds = allRows
      .filter((row) => isHourlyTimeEntryEligibleForWindow(row, baseParams))
      .map((row) => row.id);

    const expectedIds = fixtures.filter((f) => f.expected).map((f) => f.row.id);

    expect(probeMatchedIds).toEqual(expectedIds);
    expect(engineMatchedIds).toEqual(expectedIds);
    expect(probeMatchedIds).toEqual(engineMatchedIds);
  });
});

describe('recurringBillableActivityProbe: usage classification parity with BillingEngine', () => {
  const baseUsageParams = {
    clientId: 'client-1',
    contractLineId: 'line-usage-1',
    serviceId: 'svc-usage-1',
    servicePeriodStart: '2025-01-01',
    servicePeriodEndExclusive: '2025-02-01',
  };

  it('mirrors BillingEngine usageBilledServiceIds selection (system default exclusion, explicit config precedence, Usage-line fallback)', () => {
    expect(
      resolveUsageBilledServiceIds({
        isSystemManagedDefault: true,
        contractLineType: 'Usage',
        explicitUsageConfigServiceIds: ['svc-1'],
        lineServiceIds: ['svc-1', 'svc-2'],
      }),
    ).toEqual([]);

    expect(
      resolveUsageBilledServiceIds({
        isSystemManagedDefault: false,
        contractLineType: 'Hourly',
        explicitUsageConfigServiceIds: ['svc-usage-explicit'],
        lineServiceIds: ['svc-hourly', 'svc-usage-explicit'],
      }),
    ).toEqual(['svc-usage-explicit']);

    expect(
      resolveUsageBilledServiceIds({
        isSystemManagedDefault: false,
        contractLineType: 'Usage',
        explicitUsageConfigServiceIds: [],
        lineServiceIds: ['svc-fallback-1', 'svc-fallback-2'],
      }),
    ).toEqual(['svc-fallback-1', 'svc-fallback-2']);

    expect(
      resolveUsageBilledServiceIds({
        isSystemManagedDefault: false,
        contractLineType: 'Fixed',
        explicitUsageConfigServiceIds: [],
        lineServiceIds: ['svc-fixed-only'],
      }),
    ).toEqual([]);
  });

  it('classifies period_total with no usage_period_totals row as unreported -> usage_records_missing (NOT noBillableActivity)', () => {
    const serviceStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'period_total',
      isUniquelyAssignable: true,
      usagePeriodTotalRows: [],
    });
    expect(serviceStatus).toBe('unreported');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [serviceStatus],
    });
    expect(outcome).toBe('usage_records_missing');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('classifies period_total with a recorded row as billable -> billable_activity (NOT noBillableActivity)', () => {
    const totals: UsagePeriodTotalFixtureRow[] = [
      {
        client_id: 'client-1',
        client_contract_line_id: 'line-usage-1',
        service_id: 'svc-usage-1',
        lifecycle_state: 'recorded',
        period_start: '2025-01-01',
        period_end: '2025-01-31',
      },
    ];
    const serviceStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'period_total',
      isUniquelyAssignable: true,
      usagePeriodTotalRows: totals,
    });
    expect(serviceStatus).toBe('billable');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [serviceStatus],
    });
    expect(outcome).toBe('billable_activity');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('classifies period_total with only a billed row as already_invoiced (NOT noBillableActivity)', () => {
    const totals: UsagePeriodTotalFixtureRow[] = [
      {
        client_id: 'client-1',
        client_contract_line_id: 'line-usage-1',
        service_id: 'svc-usage-1',
        lifecycle_state: 'billed',
        period_start: '2025-01-01',
        period_end: '2025-01-31',
      },
    ];
    const serviceStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'period_total',
      isUniquelyAssignable: true,
      usagePeriodTotalRows: totals,
    });
    expect(serviceStatus).toBe('already_invoiced');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [serviceStatus],
    });
    expect(outcome).toBe('already_invoiced');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('classifies additive with no usage_tracking rows as missing_usage -> usage_records_missing (NOT noBillableActivity)', () => {
    const serviceStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'additive',
      isUniquelyAssignable: true,
      usageTrackingRows: [],
    });
    expect(serviceStatus).toBe('missing_usage');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [serviceStatus],
    });
    expect(outcome).toBe('usage_records_missing');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('classifies additive with ambiguous unassigned usage_tracking across multiple lines as attribution_excluded (NOT noBillableActivity)', () => {
    const trackingRows: UsageTrackingFixtureRow[] = [
      {
        client_id: 'client-1',
        service_id: 'svc-usage-1',
        contract_line_id: null,
        invoiced: false,
        usage_date: '2025-01-15T12:00:00.000Z',
      },
    ];
    const serviceStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'additive',
      isUniquelyAssignable: false,
      usageTrackingRows: trackingRows,
    });
    expect(serviceStatus).toBe('attribution_excluded');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [serviceStatus],
    });
    expect(outcome).toBe('attribution_excluded');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('classifies additive with eligible uninvoiced usage_tracking (explicit or uniquely assignable) as billable -> billable_activity', () => {
    const explicitRows: UsageTrackingFixtureRow[] = [
      {
        client_id: 'client-1',
        service_id: 'svc-usage-1',
        contract_line_id: 'line-usage-1',
        invoiced: false,
        usage_date: '2025-01-10T00:00:00.000Z',
      },
    ];
    expect(
      classifyUsageServicePeriodStatus({
        ...baseUsageParams,
        measurementMode: 'additive',
        isUniquelyAssignable: false,
        usageTrackingRows: explicitRows,
      }),
    ).toBe('billable');

    const uniqueUnassignedRows: UsageTrackingFixtureRow[] = [
      {
        client_id: 'client-1',
        service_id: 'svc-usage-1',
        contract_line_id: null,
        invoiced: false,
        usage_date: '2025-01-10T00:00:00.000Z',
      },
    ];
    const uniqueStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'additive',
      isUniquelyAssignable: true,
      usageTrackingRows: uniqueUnassignedRows,
    });
    expect(uniqueStatus).toBe('billable');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [uniqueStatus],
    });
    expect(outcome).toBe('billable_activity');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('classifies additive with only invoiced eligible usage_tracking as already_invoiced (NOT noBillableActivity)', () => {
    const invoicedRows: UsageTrackingFixtureRow[] = [
      {
        client_id: 'client-1',
        service_id: 'svc-usage-1',
        contract_line_id: 'line-usage-1',
        invoiced: true,
        usage_date: '2025-01-10T00:00:00.000Z',
      },
    ];
    const serviceStatus = classifyUsageServicePeriodStatus({
      ...baseUsageParams,
      measurementMode: 'additive',
      isUniquelyAssignable: true,
      usageTrackingRows: invoicedRows,
    });
    expect(serviceStatus).toBe('already_invoiced');

    const outcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [serviceStatus],
    });
    expect(outcome).toBe('already_invoiced');
    expect(isProbeOutcomeNoBillableActivity(outcome)).toBe(false);
  });

  it('emits no_billable_activity only when there is no hourly activity and no usage service statuses', () => {
    const emptyOutcome = classifyRecurringBillableActivityOutcome({
      hasHourlyBillableActivity: false,
      usageServiceStatuses: [],
    });
    expect(emptyOutcome).toBe('no_billable_activity');
    expect(isProbeOutcomeNoBillableActivity(emptyOutcome)).toBe(true);

    // Mixed usage statuses: billable takes precedence over unreported, unreported over attribution_excluded/already_invoiced
    expect(
      classifyRecurringBillableActivityOutcome({
        hasHourlyBillableActivity: false,
        usageServiceStatuses: ['unreported', 'billable'],
      }),
    ).toBe('billable_activity');
    expect(
      classifyRecurringBillableActivityOutcome({
        hasHourlyBillableActivity: false,
        usageServiceStatuses: ['already_invoiced', 'missing_usage'],
      }),
    ).toBe('usage_records_missing');
    expect(
      classifyRecurringBillableActivityOutcome({
        hasHourlyBillableActivity: false,
        hasUnapprovedHourlyTime: true,
        usageServiceStatuses: [],
      }),
    ).toBe('unapproved_billable_time');
    expect(
      classifyRecurringBillableActivityOutcome({
        hasHourlyBillableActivity: true,
        hasUnapprovedHourlyTime: true,
        usageServiceStatuses: [],
      }),
    ).toBe('billable_activity');
    expect(
      classifyRecurringBillableActivityOutcome({
        hasHourlyBillableActivity: false,
        usageServiceStatuses: ['already_invoiced', 'attribution_excluded'],
      }),
    ).toBe('attribution_excluded');
  });
});
