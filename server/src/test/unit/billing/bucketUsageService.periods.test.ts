import { describe, expect, it, vi } from "vitest";
import { commercialTimeEntryRowFilter } from "../../../../test-utils/commercialTimeEntryMock";

import {
  findOrCreateCurrentBucketUsageRecord,
  reconcileBucketUsageRecord,
  updateBucketUsageMinutes,
} from "@alga-psa/billing/services/bucketUsageService";

type RecurringServicePeriodRow = {
  schedule_key: string;
  service_period_start: string;
  service_period_end: string;
};

type BucketUsageRow = {
  usage_id: string;
  tenant: string;
  client_id: string;
  contract_line_id: string;
  service_catalog_id: string;
  bucket_id: string;
  period_start: string;
  period_end: string;
  minutes_used: number;
  overage_minutes: number;
  rolled_over_minutes: number;
};

/**
 * Answers a `bucket_usage` read from the configured rows, honouring the
 * predicates the service actually sent: equality objects plus the
 * `period_start <= x` / `period_end >= y` range the window-identity read uses.
 * A read that forgot a predicate therefore sees different rows here, as it would
 * against Postgres.
 */
function matchRecordedBucketUsage(
  rows: BucketUsageRow[],
  whereCalls: unknown[][],
): BucketUsageRow[] {
  return rows.filter((row) =>
    whereCalls.every((args) => {
      const [first, operator, value] = args as [unknown, unknown, unknown];
      if (first && typeof first === "object") {
        return Object.entries(first as Record<string, unknown>)
          .every(([column, expected]) => String((row as Record<string, unknown>)[column]) === String(expected));
      }
      const column = String(first).split('.').at(-1)!;
      const left = String((row as Record<string, unknown>)[column]);
      if (args.length === 2) return left === String(operator);
      const right = String(value);
      if (operator === "<=") return left <= right;
      if (operator === ">=") return left >= right;
      if (operator === "<") return left < right;
      if (operator === ">") return left > right;
      return left === right;
    }),
  );
}

function buildBucketUsageTransaction(config: {
  cadenceOwner: "client" | "contract";
  clientContractId?: string;
  clientContractLineId: string;
  contractLineId: string;
  conflictingClientContractId?: string;
  /** Null means no service-period row matches, so the frequency fallback runs. */
  currentRecurringPeriod: RecurringServicePeriodRow | null;
  previousRecurringPeriod: RecurringServicePeriodRow | null;
  /** `contract_lines.billing_frequency`; a client-cadence line stores the client's cycle. */
  billingFrequency?: string;
  /** `clients.billing_cycle` of the client the bucket line is assigned to. */
  clientBillingCycle?: string;
  /** `client_contracts.start_date`, the anchor every derived window steps from. */
  planStartDate?: string;
  previousBucketUsage: BucketUsageRow;
  /**
   * The bucket's real `bucket_usage` rows. When supplied, every keyed read is
   * answered from them (instead of the call-ordered stubs), so a window the
   * service recomputes over recorded usage shows up as it would in the database.
   */
  recordedBucketUsage?: BucketUsageRow[];
  bucket?: Record<string, unknown> | null;
  members?: Array<Record<string, unknown>>;
}) {
  const state = {
    bucketUsageFirstCalls: 0,
    clientContractFirstCalls: 0,
    recurringServicePeriodCalls: 0,
    insertedRecord: null as Record<string, unknown> | null,
    tablesCalled: [] as string[],
    recurringWhereCalls: [] as unknown[][][],
    bucketUsageWhereCalls: [] as unknown[][][],
  };

  const members = config.members ?? [{ bucket_id: "bucket-1", contract_line_id: config.contractLineId, service_id: "service-1", burn_multiplier: 1 }];
  const listRowsFor = (tableName: string): unknown[] => {
    if (tableName === "client_contracts as cc") {
      // The service reads active assignments as a list (no `.first()`); the
      // primary assignment row must come back for the draw to resolve.
      const primary = {
        client_contract_id: config.clientContractId ?? "assignment-1",
        client_contract_line_id: config.clientContractLineId,
        contract_line_id: config.contractLineId,
        start_date: config.planStartDate ?? "2024-12-15",
        billing_frequency: config.billingFrequency ?? "monthly",
        cadence_owner: config.cadenceOwner,
        client_billing_cycle: config.clientBillingCycle ?? config.billingFrequency ?? "monthly",
      };
      if (config.conflictingClientContractId) {
        return [
          primary,
          {
            ...primary,
            client_contract_id: config.conflictingClientContractId,
          },
        ];
      }
      return [primary];
    }
    return [];
  };

  const trx: any = ((tableName: string) => {
    const baseTableName = tableName.split(/\s+as\s+/i)[0];
    if (baseTableName === "client_contract_lines") {
      throw new Error('relation "client_contract_lines" does not exist');
    }

    state.tablesCalled.push(tableName);
    const builder: any = {};
    const recurringCallIndex =
      tableName === "recurring_service_periods"
        ? state.recurringWhereCalls.push([]) - 1
        : -1;
    // The rollover lookup proves which cadence the previous period was stepped
    // back by, so its predicates are recorded too.
    const bucketUsageCallIndex =
      tableName === "bucket_usage"
        ? state.bucketUsageWhereCalls.push([]) - 1
        : -1;

    builder.where = vi.fn().mockImplementation((...args: unknown[]) => {
      if (recurringCallIndex >= 0) {
        state.recurringWhereCalls[recurringCallIndex].push(args);
      }
      if (bucketUsageCallIndex >= 0) {
        state.bucketUsageWhereCalls[bucketUsageCallIndex].push(args);
      }
      return builder;
    });
    builder.andWhere = vi.fn().mockImplementation((...args: unknown[]) => {
      if (recurringCallIndex >= 0) {
        state.recurringWhereCalls[recurringCallIndex].push(args);
      }
      if (bucketUsageCallIndex >= 0) {
        state.bucketUsageWhereCalls[bucketUsageCallIndex].push(args);
      }
      return builder;
    });
    builder.whereNotNull = vi.fn().mockImplementation(() => builder);
    builder.whereNotIn = vi.fn().mockImplementation(() => builder);
    builder.join = vi.fn().mockImplementation(() => builder);
    builder.leftJoin = vi.fn().mockImplementation(() => builder);
    builder.andOn = vi.fn().mockImplementation(() => builder);
    builder.andOnVal = vi.fn().mockImplementation(() => builder);
    builder.orderBy = vi.fn().mockImplementation(() => builder);
    builder.select = vi.fn().mockImplementation(() => builder);
    builder.sum = vi.fn().mockImplementation(() => builder);

    // List reads awaited directly.
    builder.then = (resolve: (value: unknown[]) => void) => {
      if (tableName === "bucket_usage") {
        resolve(matchRecordedBucketUsage(
          config.recordedBucketUsage ?? [],
          state.bucketUsageWhereCalls[bucketUsageCallIndex] ?? [],
        ));
        return;
      }
      resolve(listRowsFor(tableName));
    };

    builder.first = vi.fn().mockImplementation(async () => {
      if (tableName === "client_contracts as cc") {
        state.clientContractFirstCalls += 1;
        return {
          client_contract_id: config.clientContractId ?? "assignment-1",
          client_contract_line_id: config.clientContractLineId,
          contract_line_id: config.contractLineId,
          start_date: config.planStartDate ?? "2024-12-15",
          billing_frequency: config.billingFrequency ?? "monthly",
          cadence_owner: config.cadenceOwner,
          client_billing_cycle: config.clientBillingCycle ?? config.billingFrequency ?? "monthly",
        };
      }

      if (tableName === "recurring_service_periods") {
        state.recurringServicePeriodCalls += 1;
        return (state.recurringServicePeriodCalls === 1
          ? config.currentRecurringPeriod
          : config.previousRecurringPeriod) ?? undefined;
      }

      if (tableName === "bucket_usage") {
        state.bucketUsageFirstCalls += 1;
        if (config.recordedBucketUsage) {
          return matchRecordedBucketUsage(
            config.recordedBucketUsage,
            state.bucketUsageWhereCalls[bucketUsageCallIndex] ?? [],
          )[0];
        }
        if (state.bucketUsageFirstCalls === 1) {
          return undefined;
        }
        return config.previousBucketUsage;
      }

      if (tableName === "contract_line_bucket_services") {
        return members[0];
      }

      if (tableName === "contract_line_buckets") {
        if (config.bucket === null) {
          return undefined;
        }
        return config.bucket ?? {
          bucket_id: "bucket-1",
          contract_line_id: config.contractLineId,
          total_minutes: 2400,
          overage_rate: 0,
          allow_rollover: true,
          covers_all_services: false,
          after_hours_multiplier: null,
          business_hours_schedule_id: null,
        };
      }

      return undefined;
    });

    builder.insert = vi.fn().mockImplementation((payload: Record<string, unknown>) => {
      state.insertedRecord = payload;
      return {
        returning: vi.fn().mockResolvedValue([
          {
            usage_id: "usage-new",
            ...payload,
          },
        ]),
      };
    });

    return builder;
  }) as any;

  trx.raw = (value: string) => value;
  trx.client = {
    config: {
      tenant: "test-tenant",
    },
  };

  return { trx, state };
}

function buildBucketUsageUpdateTransaction(config: {
  currentUsage: Record<string, unknown>;
  members?: Array<Record<string, unknown>>;
  timeEntries?: Array<Record<string, unknown>>;
  usageRows?: Array<Record<string, unknown>>;
  updateCount?: number;
}) {
  const state = {
    tablesCalled: [] as string[],
    updates: [] as Array<{ tableName: string; payload: Record<string, unknown> }>,
  };

  const listRowsFor = (tableName: string): unknown[] => {
    if (tableName === "time_entries") {
      return config.timeEntries ?? [];
    }
    if (tableName === "usage_tracking") {
      return config.usageRows ?? [];
    }
    if (tableName === "contract_line_bucket_services") {
      return config.members ?? [];
    }
    return [];
  };

  const trx: any = ((tableName: string) => {
    state.tablesCalled.push(tableName);

    const builder: any = {};
    builder.where = vi.fn().mockImplementation(() => builder);
    builder.andWhere = vi.fn().mockImplementation(() => builder);
    builder.whereIn = vi.fn().mockImplementation(() => builder);
    builder.whereNull = vi.fn().mockImplementation(() => builder);
    builder.whereNotIn = vi.fn().mockImplementation(() => builder);
    builder.join = vi.fn().mockImplementation(() => builder);
    builder.leftJoin = vi.fn().mockImplementation(() => builder);
    builder.andOn = vi.fn().mockImplementation(() => builder);
    builder.andOnVal = vi.fn().mockImplementation(() => builder);
    builder.select = vi.fn().mockImplementation(() => builder);
    builder.sum = vi.fn().mockImplementation(() => builder);
    const rowFilters: Array<(row: Record<string, any>) => boolean> = [];
    builder.whereRaw = vi.fn().mockImplementation((sql: string) => {
      const commercialOnly = commercialTimeEntryRowFilter(sql);
      if (!commercialOnly) throw new Error(`Unsupported whereRaw expression: ${sql}`);
      rowFilters.push(commercialOnly);
      return builder;
    });
    builder.then = (resolve: (value: unknown[]) => void) => {
      resolve(listRowsFor(tableName).filter((row) => rowFilters.every((keep) => keep(row as Record<string, any>))));
    };

    builder.first = vi.fn().mockImplementation(async () => {
      if (tableName === "bucket_usage as bu") {
        return config.currentUsage;
      }
      return undefined;
    });
    builder.update = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      state.updates.push({ tableName, payload });
      return config.updateCount ?? 1;
    });

    return builder;
  }) as any;

  trx.raw = (value: string) => value;
  trx.fn = {
    now: vi.fn(() => "NOW"),
  };
  trx.client = {
    config: {
      tenant: "test-tenant",
    },
  };

  return { trx, state };
}

describe("bucketUsageService period selection", () => {
  it("T054: bucket recurring period resolution follows canonical recurring service periods for client cadence", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      currentRecurringPeriod: {
        schedule_key: "schedule-client",
        service_period_start: "2025-02-01",
        service_period_end: "2025-03-01",
      },
      previousRecurringPeriod: {
        schedule_key: "schedule-client",
        service_period_start: "2025-01-01",
        service_period_end: "2025-02-01",
      },
      previousBucketUsage: {
        usage_id: "usage-prev",
        tenant: "test-tenant",
        client_id: "client-1",
        contract_line_id: "plan-1",
        service_catalog_id: "service-1",
        bucket_id: "bucket-1",
        period_start: "2025-01-01",
        period_end: "2025-01-31",
        minutes_used: 1800,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      },
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-02-10T00:00:00Z",
    );

    expect(state.insertedRecord).toMatchObject({
      tenant: "test-tenant",
      client_id: "client-1",
      contract_line_id: "plan-1",
      service_catalog_id: "service-1",
      bucket_id: "bucket-1",
      period_start: "2025-02-01",
      period_end: "2025-02-28",
      rolled_over_minutes: 600,
    });
    expect(record).toMatchObject({
      usage_id: "usage-new",
      period_start: "2025-02-01",
      period_end: "2025-02-28",
      rolled_over_minutes: 600,
    });
    expect(state.tablesCalled).not.toContain("client_billing_cycles");
    expect(state.recurringWhereCalls[0]).toEqual(
      expect.arrayContaining([
        ["recurring_service_periods.tenant", "test-tenant"],
        [{ obligation_id: "plan-1", cadence_owner: "client" }],
      ]),
    );
  });

  it("T055: bucket recurring period resolution follows canonical recurring service periods for contract cadence", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "contract",
      clientContractLineId: "assignment-1",
      contractLineId: "plan-1",
      currentRecurringPeriod: {
        schedule_key: "schedule-contract",
        service_period_start: "2025-02-15",
        service_period_end: "2025-03-15",
      },
      previousRecurringPeriod: {
        schedule_key: "schedule-contract",
        service_period_start: "2025-01-15",
        service_period_end: "2025-02-15",
      },
      previousBucketUsage: {
        usage_id: "usage-prev",
        tenant: "test-tenant",
        client_id: "client-1",
        contract_line_id: "plan-1",
        service_catalog_id: "service-1",
        bucket_id: "bucket-1",
        period_start: "2025-01-15",
        period_end: "2025-02-14",
        minutes_used: 1200,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      },
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-02-20T00:00:00Z",
    );

    expect(state.insertedRecord).toMatchObject({
      tenant: "test-tenant",
      client_id: "client-1",
      contract_line_id: "plan-1",
      service_catalog_id: "service-1",
      bucket_id: "bucket-1",
      period_start: "2025-02-15",
      period_end: "2025-03-14",
      rolled_over_minutes: 1200,
    });
    expect(record).toMatchObject({
      usage_id: "usage-new",
      period_start: "2025-02-15",
      period_end: "2025-03-14",
      rolled_over_minutes: 1200,
    });
    expect(state.tablesCalled).not.toContain("client_billing_cycles");
    expect(state.recurringWhereCalls[0]).toEqual(
      expect.arrayContaining([
        ["recurring_service_periods.tenant", "test-tenant"],
        [{ obligation_id: "plan-1", cadence_owner: "contract" }],
      ]),
    );
  });

  // A client-cadence line now stores the CLIENT's billing cycle, and a client
  // may be billed weekly, bi-weekly or semi-annually — spellings the period
  // fallback used to reject with UNSUPPORTED_BILLING_FREQUENCY the moment no
  // service-period row matched. Every client cycle has to land here.
  it.each([
    { frequency: "weekly", periodStart: "2025-02-09", periodEnd: "2025-02-15" },
    { frequency: "bi-weekly", periodStart: "2025-02-09", periodEnd: "2025-02-22" },
    { frequency: "semi-annually", periodStart: "2024-12-15", periodEnd: "2025-06-14" },
  ])(
    "derives the bucket period from a $frequency client cycle when no service period matches",
    async ({ frequency, periodStart, periodEnd }) => {
      const { trx, state } = buildBucketUsageTransaction({
        cadenceOwner: "client",
        clientContractLineId: "plan-1",
        contractLineId: "plan-1",
        billingFrequency: frequency,
        currentRecurringPeriod: null,
        previousRecurringPeriod: null,
        previousBucketUsage: {
          usage_id: "usage-prev",
          tenant: "test-tenant",
          client_id: "client-1",
          contract_line_id: "plan-1",
          service_catalog_id: "service-1",
          bucket_id: "bucket-1",
          period_start: "2025-01-01",
          period_end: "2025-01-31",
          minutes_used: 0,
          overage_minutes: 0,
          rolled_over_minutes: 0,
        },
      });

      const record = await findOrCreateCurrentBucketUsageRecord(
        trx,
        "client-1",
        "service-1",
        "2025-02-10T00:00:00Z",
      );

      expect(state.insertedRecord).toMatchObject({ period_start: periodStart, period_end: periodEnd });
      expect(record).toMatchObject({ period_start: periodStart, period_end: periodEnd });
    },
  );

  // A PRESERVED legacy mismatch: the line still stores "quarterly" while its
  // client is billed monthly. The engine, the screens and the simulator all use
  // the client's month for such a line, so the bucket window and the rollover
  // lookup must follow the client's cycle too — not the stored label.
  it("bills a preserved quarterly client-cadence line on the client's monthly period when no service period matches", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      billingFrequency: "quarterly",
      clientBillingCycle: "monthly",
      currentRecurringPeriod: null,
      previousRecurringPeriod: null,
      previousBucketUsage: {
        usage_id: "usage-prev",
        tenant: "test-tenant",
        client_id: "client-1",
        contract_line_id: "plan-1",
        service_catalog_id: "service-1",
        bucket_id: "bucket-1",
        period_start: "2024-12-15",
        period_end: "2025-01-14",
        minutes_used: 1800,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      },
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-02-10T00:00:00Z",
    );

    // Monthly from the 2024-12-15 anchor. The stored quarterly value would have
    // produced 2024-12-15 — 2025-03-14.
    expect(state.insertedRecord).toMatchObject({ period_start: "2025-01-15", period_end: "2025-02-14" });
    expect(record).toMatchObject({ period_start: "2025-01-15", period_end: "2025-02-14" });
    // Rollover steps back one CLIENT period, so the previous window is
    // December's. Read [1] is the window-identity check (this bucket has no
    // recorded usage across the client window), so the rollover read is [2].
    expect(state.bucketUsageWhereCalls[2]).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ period_start: "2024-12-15", period_end: "2025-01-14" })],
      ]),
    );
    expect(state.insertedRecord).toMatchObject({ rolled_over_minutes: 600 });
  });

  // A bucket on a preserved mismatch already recorded minutes on the window the
  // STORED frequency produced. `bucket_usage` is unique on (tenant, bucket_id,
  // period_start), so recomputing the window over such a row would either break
  // the insert — aborting the time entry save that reconciles the draw — or open
  // a second record across days already counted.
  it.each([
    { frequency: 'quarterly', month: '01', materialized: false },
    { frequency: 'monthly', month: '01', materialized: false },
    { frequency: 'monthly', month: '02', materialized: false },
    { frequency: 'monthly', month: '03', materialized: false },
    { frequency: 'monthly', month: '02', materialized: true },
  ])("preserves recorded quarterly usage with $frequency stored in month $month (materialized: $materialized)", async ({ frequency, month, materialized }) => {
    const recordedQuarter = {
      usage_id: "usage-recorded-quarter",
      tenant: "test-tenant",
      client_id: "client-1",
      contract_line_id: "plan-1",
      service_catalog_id: "service-1",
      bucket_id: "bucket-1",
      period_start: "2025-01-01",
      period_end: "2025-03-31",
      minutes_used: 900,
      overage_minutes: 0,
      rolled_over_minutes: 0,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      billingFrequency: frequency,
      clientBillingCycle: "monthly",
      planStartDate: "2025-01-01",
      currentRecurringPeriod: materialized ? {
        schedule_key: 'schedule-client', service_period_start: '2025-02-01', service_period_end: '2025-03-01',
      } : null,
      previousRecurringPeriod: null,
      previousBucketUsage: recordedQuarter,
      recordedBucketUsage: [recordedQuarter],
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      `2025-${month}-15T00:00:00Z`,
    );

    // The client month (2025-01-01 — 2025-01-31) collides with this row's
    // period_start, so the recorded window stands and its minutes stay on it.
    expect(record).toMatchObject({ usage_id: "usage-recorded-quarter", minutes_used: 900 });
    expect(state.insertedRecord).toBeNull();

    // The draw callers record the new usage against the returned identity.
    const update = buildBucketUsageUpdateTransaction({
      currentUsage: { ...record, total_minutes: 2400 },
    });
    await updateBucketUsageMinutes(update.trx, record.usage_id, 60);
    expect(update.state.updates).toEqual([
      { tableName: 'bucket_usage', payload: { minutes_used: 960, overage_minutes: 0 } },
    ]);
  });

  // The common direction of the same mismatch: lines that kept the "monthly"
  // default on a non-monthly client. February's recorded month sits inside the
  // client's quarter, so the quarter cannot be opened over it.
  it.each([
    { frequency: 'monthly', materialized: false },
    { frequency: 'quarterly', materialized: false },
    { frequency: 'quarterly', materialized: true },
  ])("keeps established monthly usage while the client quarter overlaps history ($frequency stored, materialized: $materialized)", async ({ frequency, materialized }) => {
    const recordedJanuary = {
      usage_id: "usage-recorded-january",
      tenant: "test-tenant",
      client_id: "client-1",
      contract_line_id: "plan-1",
      service_catalog_id: "service-1",
      bucket_id: "bucket-1",
      period_start: "2025-01-01",
      period_end: "2025-01-31",
      minutes_used: 1800,
      overage_minutes: 0,
      rolled_over_minutes: 0,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      billingFrequency: frequency,
      clientBillingCycle: "quarterly",
      planStartDate: "2025-01-01",
      currentRecurringPeriod: materialized ? {
        schedule_key: 'schedule-client', service_period_start: '2025-01-01', service_period_end: '2025-04-01',
      } : null,
      previousRecurringPeriod: null,
      previousBucketUsage: recordedJanuary,
      recordedBucketUsage: [recordedJanuary],
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-02-10T00:00:00Z",
    );

    // February, not the client's 2025-01-01 — 2025-03-31 quarter, whose
    // period_start January already owns.
    expect(state.insertedRecord).toMatchObject({ period_start: "2025-02-01", period_end: "2025-02-28" });
    expect(record).toMatchObject({ period_start: "2025-02-01", period_end: "2025-02-28" });
    // Rollover steps back one established month, so January's unused minutes
    // carry over rather than being counted twice.
    expect(state.insertedRecord).toMatchObject({ rolled_over_minutes: 600 });
  });

  it.each([
    { anchor: '2025-02-01', end: '2025-02-28', target: '2025-01-15', start: '2025-01-01', expectedEnd: '2025-01-31' },
    { anchor: '2025-02-01', end: '2025-02-28', target: '2025-03-15', start: '2025-03-01', expectedEnd: '2025-03-31' },
    { anchor: '2025-02-01', end: '2025-02-28', target: '2025-01-31', start: '2025-01-01', expectedEnd: '2025-01-31' },
    { anchor: '2025-03-31', end: '2025-04-29', target: '2025-03-30', start: '2025-02-28', expectedEnd: '2025-03-30' },
    { anchor: '2025-04-01', end: '2025-06-30', target: '2025-03-15', start: '2025-01-01', expectedEnd: '2025-03-31' },
    { anchor: '2025-07-01', end: '2025-12-31', target: '2025-06-15', start: '2025-01-01', expectedEnd: '2025-06-30' },
    { anchor: '2024-02-29', end: '2025-02-27', target: '2024-01-15', start: '2023-02-28', expectedEnd: '2024-02-28' },
  ])('recovers a history window containing $target from anchor $anchor', async ({ anchor, end, target, start, expectedEnd }) => {
    const clientCycle = anchor === '2025-02-01' ? 'quarterly' : 'annually';
    const recorded = {
      usage_id: 'usage-recorded', tenant: 'test-tenant', client_id: 'client-1',
      contract_line_id: 'plan-1', service_catalog_id: 'service-1', bucket_id: 'bucket-1',
      period_start: anchor, period_end: end,
      minutes_used: 900, overage_minutes: 0, rolled_over_minutes: 0,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: 'client', clientContractLineId: 'plan-1', contractLineId: 'plan-1',
      // Stored frequency already confirmed: recover the old cadence from history.
      billingFrequency: clientCycle, clientBillingCycle: clientCycle, planStartDate: '2023-01-01',
      currentRecurringPeriod: {
        schedule_key: 'schedule-client', service_period_start: target.slice(0, 4) + '-01-01',
        service_period_end: clientCycle === 'quarterly' ? '2025-04-01' : (Number(target.slice(0, 4)) + 1) + '-01-01',
      },
      previousRecurringPeriod: null,
      previousBucketUsage: recorded, recordedBucketUsage: [recorded],
    });

    const result = await findOrCreateCurrentBucketUsageRecord(trx, 'client-1', 'service-1', target);
    expect(result).toMatchObject({ period_start: start, period_end: expectedEnd });
    expect(state.insertedRecord).toMatchObject({ period_start: start, period_end: expectedEnd });
    expect(result.period_start <= target && target <= result.period_end).toBe(true);
    expect(recorded).toMatchObject({ period_start: anchor, period_end: end, minutes_used: 900 });
  });

  it.each(['monthly', 'quarterly'])('refuses to open a period over irregular recorded history (%s stored)', async (frequency) => {
    const recorded = {
      usage_id: 'usage-recorded', tenant: 'test-tenant', client_id: 'client-1',
      contract_line_id: 'plan-1', service_catalog_id: 'service-1', bucket_id: 'bucket-1',
      period_start: '2025-02-20', period_end: '2025-02-28',
      minutes_used: 900, overage_minutes: 0, rolled_over_minutes: 0,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: 'client', clientContractLineId: 'plan-1', contractLineId: 'plan-1',
      billingFrequency: frequency, clientBillingCycle: 'quarterly', planStartDate: '2025-01-01',
      currentRecurringPeriod: null, previousRecurringPeriod: null,
      previousBucketUsage: recorded, recordedBucketUsage: [recorded],
    });
    await expect(findOrCreateCurrentBucketUsageRecord(trx, 'client-1', 'service-1', '2025-02-10'))
      .rejects.toMatchObject({ code: 'BUCKET_USAGE_PERIOD_CONFLICT' });
    expect(state.insertedRecord).toBeNull();
    expect(recorded.minutes_used).toBe(900);
  });

  // Nothing recorded across the client's window: the mismatch has nothing to
  // preserve, so the cadence the line is billed on applies from here.
  it.each(['quarterly', 'monthly'])("uses the client cycle once no recorded usage overlaps (%s stored)", async (frequency) => {
    const recordedQuarter = {
      usage_id: "usage-recorded-quarter",
      tenant: "test-tenant",
      client_id: "client-1",
      contract_line_id: "plan-1",
      service_catalog_id: "service-1",
      bucket_id: "bucket-1",
      period_start: "2025-01-01",
      period_end: "2025-03-31",
      minutes_used: 900,
      overage_minutes: 0,
      rolled_over_minutes: 0,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      billingFrequency: frequency,
      clientBillingCycle: "monthly",
      planStartDate: "2025-01-01",
      currentRecurringPeriod: null,
      previousRecurringPeriod: null,
      previousBucketUsage: recordedQuarter,
      recordedBucketUsage: [recordedQuarter],
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-05-10T00:00:00Z",
    );

    expect(state.insertedRecord).toMatchObject({ period_start: "2025-05-01", period_end: "2025-05-31" });
    expect(record).toMatchObject({ period_start: "2025-05-01", period_end: "2025-05-31", rolled_over_minutes: 0 });
  });

  it.each([false, true])("carries the preserved quarter's unused 1500 minutes into April (materialized: %s)", async (materialized) => {
    const recordedQuarter = {
      usage_id: "usage-quarter", tenant: "test-tenant", client_id: "client-1",
      contract_line_id: "plan-1", service_catalog_id: "service-1", bucket_id: "bucket-1",
      period_start: "2025-01-01", period_end: "2025-03-31",
      minutes_used: 900, overage_minutes: 0, rolled_over_minutes: 600,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "quarterly", clientBillingCycle: "monthly", planStartDate: "2025-01-01",
      currentRecurringPeriod: materialized ? {
        schedule_key: "schedule-client", service_period_start: "2025-04-01", service_period_end: "2025-05-01",
      } : null,
      previousRecurringPeriod: materialized ? {
        schedule_key: "schedule-client", service_period_start: "2025-03-01", service_period_end: "2025-04-01",
      } : null,
      previousBucketUsage: recordedQuarter,
      recordedBucketUsage: [recordedQuarter,
        { ...recordedQuarter, bucket_id: "other-pool", minutes_used: 0 },
        { ...recordedQuarter, tenant: "other-tenant", minutes_used: 0 },
      ],
    });
    const april = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2025-04-01");
    expect(april).toMatchObject({ period_start: "2025-04-01", period_end: "2025-04-30", rolled_over_minutes: 1500 });
    expect(state.insertedRecord).toMatchObject({ rolled_over_minutes: 1500 });
    // Only unused base allowance rolls; the prior 600 rollover never compounds.
    const update = buildBucketUsageUpdateTransaction({ currentUsage: { ...april, total_minutes: 2400 } });
    await updateBucketUsageMinutes(update.trx, april.usage_id, 4000);
    expect(update.state.updates).toEqual([
      { tableName: "bucket_usage", payload: { minutes_used: 4000, overage_minutes: 100 } },
    ]);
  });

  it("steps a preserved quarterly client-cadence line back one client month for rollover", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      billingFrequency: "quarterly",
      clientBillingCycle: "monthly",
      currentRecurringPeriod: {
        schedule_key: "schedule-client",
        service_period_start: "2025-02-01",
        service_period_end: "2025-03-01",
      },
      // The materialized row for the previous period is missing, so the cadence
      // decides where to look — the case that read "quarterly" before.
      previousRecurringPeriod: null,
      previousBucketUsage: {
        usage_id: "usage-prev",
        tenant: "test-tenant",
        client_id: "client-1",
        contract_line_id: "plan-1",
        service_catalog_id: "service-1",
        bucket_id: "bucket-1",
        period_start: "2025-01-01",
        period_end: "2025-01-31",
        minutes_used: 1800,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      },
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-02-10T00:00:00Z",
    );

    expect(record).toMatchObject({ period_start: "2025-02-01", period_end: "2025-02-28" });
    expect(state.bucketUsageWhereCalls.flat()).toEqual(
      expect.arrayContaining([
        // Quarterly would have asked for 2024-11-01.
        [expect.objectContaining({ period_start: "2025-01-01", period_end: "2025-01-31" })],
      ]),
    );
    expect(state.insertedRecord).toMatchObject({ rolled_over_minutes: 600 });
  });

  it("keeps a contract-cadence quarterly line on its own quarterly bucket period", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "contract",
      clientContractLineId: "assignment-1",
      contractLineId: "plan-1",
      billingFrequency: "quarterly",
      clientBillingCycle: "monthly",
      currentRecurringPeriod: null,
      previousRecurringPeriod: null,
      previousBucketUsage: {
        usage_id: "usage-prev",
        tenant: "test-tenant",
        client_id: "client-1",
        contract_line_id: "plan-1",
        service_catalog_id: "service-1",
        bucket_id: "bucket-1",
        period_start: "2024-09-15",
        period_end: "2024-12-14",
        minutes_used: 2400,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      },
    });

    const record = await findOrCreateCurrentBucketUsageRecord(
      trx,
      "client-1",
      "service-1",
      "2025-02-10T00:00:00Z",
    );

    expect(record).toMatchObject({ period_start: "2024-12-15", period_end: "2025-03-14" });
    expect(state.bucketUsageWhereCalls.flat()).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ period_start: "2024-09-15", period_end: "2024-12-14" })],
      ]),
    );
  });

  it("T046: overlapping bucket-bearing assignments fail explicitly instead of selecting the latest assignment silently", async () => {
    const { trx } = buildBucketUsageTransaction({
      cadenceOwner: "client",
      clientContractId: "assignment-1",
      conflictingClientContractId: "assignment-2",
      clientContractLineId: "plan-1",
      contractLineId: "plan-1",
      currentRecurringPeriod: {
        schedule_key: "schedule-client",
        service_period_start: "2025-02-01",
        service_period_end: "2025-03-01",
      },
      previousRecurringPeriod: {
        schedule_key: "schedule-client",
        service_period_start: "2025-01-01",
        service_period_end: "2025-02-01",
      },
      previousBucketUsage: {
        usage_id: "usage-prev",
        tenant: "test-tenant",
        client_id: "client-1",
        contract_line_id: "plan-1",
        service_catalog_id: "service-1",
        bucket_id: "bucket-1",
        period_start: "2025-01-01",
        period_end: "2025-01-31",
        minutes_used: 1800,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      },
    });

    await expect(
      findOrCreateCurrentBucketUsageRecord(
        trx,
        "client-1",
        "service-1",
        "2025-02-10T00:00:00Z",
      ),
    ).rejects.toThrow(
      "Ambiguous bucket usage assignment resolution for client client-1, service service-1, date 2025-02-10. Matched assignments: assignment-1, assignment-2. Provide explicit assignment identity before bucket billing.",
    );
  });

  it("T056: bucket usage delta updates coerce numeric strings and never write audit timestamps", async () => {
    const { trx, state } = buildBucketUsageUpdateTransaction({
      currentUsage: {
        minutes_used: "30",
        rolled_over_minutes: "0",
        total_minutes: "120",
      },
    });

    await updateBucketUsageMinutes(trx, "usage-1", 15);

    expect(state.updates).toEqual([
      {
        tableName: "bucket_usage",
        payload: {
          minutes_used: 45,
          overage_minutes: 0,
        },
      },
    ]);
  });

  it("T057: bucket usage reconciliation coerces aggregate strings and never writes audit timestamps", async () => {
    const { trx, state } = buildBucketUsageUpdateTransaction({
      currentUsage: {
        client_id: "client-1",
        service_catalog_id: "service-1",
        contract_line_id: "plan-1",
        bucket_id: "bucket-1",
        period_start: "2025-02-01",
        period_end: "2025-02-28",
        rolled_over_minutes: "5",
        total_minutes: "40",
        allow_rollover: false,
        covers_all_services: false,
        after_hours_multiplier: null,
        business_hours_schedule_id: null,
      },
      members: [
        { bucket_id: "bucket-1", contract_line_id: "plan-1", service_id: "service-1", burn_multiplier: 1 },
      ],
      timeEntries: [
        {
          entry_id: "entry-1",
          service_id: "service-1",
          start_time: "2025-02-10T10:00:00Z",
          end_time: "2025-02-10T11:00:00Z",
          billable_duration: "45",
        },
      ],
      usageRows: [
        { service_id: "service-1", quantity: "5" },
      ],
    });

    await reconcileBucketUsageRecord(trx, "usage-1");

    expect(state.updates).toEqual([
      {
        tableName: "bucket_usage",
        payload: {
          minutes_used: 50,
          overage_minutes: 5,
        },
      },
    ]);
  });

  it("S28/F068: an operational (seat technician) time entry never draws down a bucket", async () => {
    const { trx, state } = buildBucketUsageUpdateTransaction({
      currentUsage: {
        client_id: "client-1",
        service_catalog_id: "service-1",
        contract_line_id: "plan-1",
        bucket_id: "bucket-1",
        period_start: "2025-02-01",
        period_end: "2025-02-28",
        rolled_over_minutes: "5",
        total_minutes: "40",
        allow_rollover: false,
        covers_all_services: false,
        after_hours_multiplier: null,
        business_hours_schedule_id: null,
      },
      members: [
        { bucket_id: "bucket-1", contract_line_id: "plan-1", service_id: "service-1", burn_multiplier: 1 },
      ],
      timeEntries: [
        { entry_id: "commercial", service_id: "service-1", billing_mode: "commercial",
          start_time: "2025-02-10T10:00:00Z", end_time: "2025-02-10T11:00:00Z", billable_duration: "45" },
        // Adversarial: a service and billable minutes on the same line, which only billing_mode keeps out.
        { entry_id: "operational", service_id: "service-1", billing_mode: "operational",
          start_time: "2025-02-11T10:00:00Z", end_time: "2025-02-11T20:00:00Z", billable_duration: "600" },
      ],
      usageRows: [],
    });

    await reconcileBucketUsageRecord(trx, "usage-1");

    expect(state.updates).toEqual([
      { tableName: "bucket_usage", payload: { minutes_used: 45, overage_minutes: 0 } },
    ]);
  });
});
