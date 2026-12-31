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
function matchRecordedBucketUsage<T extends Record<string, unknown>>(
  rows: T[],
  whereCalls: unknown[][],
): T[] {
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
  /** Persisted client schedule, independent of the assignment start. */
  clientAnchor?: Record<string, unknown>;
  clientMissing?: boolean;
  clientCycleWindow?: { period_start_date: string; period_end_date: string };
  clientCycleWindows?: Array<Record<string, unknown>>;
  profiles?: Array<Record<string, unknown>>;
  lineProfileId?: string | null;
  contractProfileId?: string | null;
  /** `client_contracts.start_date`, used only for contract-cadence windows. */
  planStartDate?: string;
  previousBucketUsage?: BucketUsageRow;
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
    if (tableName === "client_billing_profiles") {
      return (config.profiles ?? [{ billing_profile_id: "default-profile", is_default: true, is_active: true }])
        .map((profile) => ({ client_id: "client-1", ...profile }));
    }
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
        client_id: "client-1",
        line_profile_id: config.lineProfileId,
        contract_profile_id: config.contractProfileId,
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
    const whereCalls: unknown[][] = [];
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
      whereCalls.push(args);
      if (recurringCallIndex >= 0) {
        state.recurringWhereCalls[recurringCallIndex].push(args);
      }
      if (bucketUsageCallIndex >= 0) {
        state.bucketUsageWhereCalls[bucketUsageCallIndex].push(args);
      }
      return builder;
    });
    builder.andWhere = vi.fn().mockImplementation((...args: unknown[]) => {
      whereCalls.push(args);
      if (recurringCallIndex >= 0) {
        state.recurringWhereCalls[recurringCallIndex].push(args);
      }
      if (bucketUsageCallIndex >= 0) {
        state.bucketUsageWhereCalls[bucketUsageCallIndex].push(args);
      }
      return builder;
    });
    builder.whereNotNull = vi.fn().mockImplementation(() => builder);
    builder.whereIn = vi.fn().mockImplementation(() => builder);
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
          owning_client_id: config.clientMissing ? null : "client-1",
          line_billing_profile_id: config.lineProfileId,
          contract_billing_profile_id: config.contractProfileId,
        };
      }

      if (tableName === "contract_lines as cl") {
        return { line_profile_id: config.lineProfileId, contract_profile_id: config.contractProfileId };
      }

      if (tableName === "client_billing_settings") {
        return config.clientAnchor;
      }

      if (tableName === "client_billing_cycles") {
        const windows = config.clientCycleWindows ?? (config.clientCycleWindow ? [{
          ...config.clientCycleWindow, billing_profile_id: "default-profile",
          client_id: "client-1", tenant: "test-tenant", is_active: true,
        }] : []);
        return matchRecordedBucketUsage(windows, whereCalls)
          .sort((a, b) => String(b.period_start_date).localeCompare(String(a.period_start_date)))[0];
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
    const rowFilters: Array<(row: Record<string, any>) => boolean> = [];
    builder.where = vi.fn().mockImplementation((column, operator, value) => {
      if (tableName === "time_entries" && column === "start_time") {
        rowFilters.push((row) => operator === ">="
          ? new Date(row.start_time).getTime() >= value.getTime()
          : new Date(row.start_time).getTime() < value.getTime());
      }
      return builder;
    });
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
    { frequency: "weekly", periodStart: "2025-02-10", periodEnd: "2025-02-16" },
    { frequency: "bi-weekly", periodStart: "2025-02-03", periodEnd: "2025-02-16" },
    { frequency: "semi-annually", periodStart: "2025-01-01", periodEnd: "2025-06-30" },
  ])(
    "derives the bucket period from a $frequency client cycle when no service period matches",
    async ({ frequency, periodStart, periodEnd }) => {
      const { trx, state } = buildBucketUsageTransaction({
        cadenceOwner: "client",
        clientContractLineId: "plan-1",
        contractLineId: "plan-1",
        billingFrequency: frequency,
        clientAnchor: {
          billing_cycle_anchor_day_of_week: 1,
          billing_cycle_anchor_reference_date: "2025-02-03T00:00:00Z",
        },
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

  it.each([
    { frequency: "weekly", firstStart: "2026-11-30", secondEnd: "2026-12-13", next: "2026-12-14" },
    { frequency: "bi-weekly", firstStart: "2026-11-23", secondEnd: "2026-12-20", next: "2026-12-21" },
  ])("reconciles off-anchor $frequency usage into separate allowances before and after materialization", async ({ frequency, firstStart, secondEnd, next }) => {
    const recorded: BucketUsageRow[] = [];
    const bucket = {
      bucket_id: "bucket-1", contract_line_id: "plan-1", total_minutes: 60,
      allow_rollover: false, covers_all_services: false,
    };
    const base = {
      cadenceOwner: "client" as const, clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: frequency, clientBillingCycle: frequency, planStartDate: "2026-12-02",
      clientAnchor: {
        billing_cycle_anchor_day_of_week: 1,
        // December 7 is a Monday boundary on both schedules.
        billing_cycle_anchor_reference_date: "2026-11-23T00:00:00Z",
      },
      currentRecurringPeriod: null, previousRecurringPeriod: null,
      recordedBucketUsage: recorded, bucket,
    };
    const entries = ["2026-12-06", "2026-12-07"].map((date) => ({
      entry_id: date, service_id: "service-1", billing_mode: "commercial",
      start_time: `${date}T10:00:00Z`, end_time: `${date}T11:00:00Z`, billable_duration: 60,
    }));
    const windows = [
      { date: "2026-12-06", start: firstStart, end: "2026-12-06", exclusiveEnd: "2026-12-07" },
      { date: "2026-12-07", start: "2026-12-07", end: secondEnd, exclusiveEnd: next },
    ];
    const reconcile = async (record: BucketUsageRow) => {
      const update = buildBucketUsageUpdateTransaction({
        currentUsage: { ...record, ...bucket }, timeEntries: entries,
        members: [{ bucket_id: "bucket-1", service_id: "service-1", burn_multiplier: 1 }],
      });
      await reconcileBucketUsageRecord(update.trx, record.usage_id);
      expect(update.state.updates).toEqual([
        { tableName: "bucket_usage", payload: { minutes_used: 60, overage_minutes: 0 } },
      ]);
      return update.state.updates[0].payload;
    };

    for (const window of windows) {
      const { trx, state } = buildBucketUsageTransaction(base);
      const created = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", window.date);
      expect(state.insertedRecord).toMatchObject({
        period_start: window.start, period_end: window.end, rolled_over_minutes: 0,
      });
      const record = { ...created, usage_id: `usage-${window.date}` };
      recorded.push(record);
      Object.assign(record, await reconcile(record));
    }
    expect(recorded).toHaveLength(2);
    expect(recorded.reduce((sum, row) => sum + row.overage_minutes, 0)).toBe(0);
    const beforeMaterialization = structuredClone(recorded);
    for (const window of windows) {
      const { trx, state } = buildBucketUsageTransaction({
        ...base,
        currentRecurringPeriod: {
          schedule_key: "schedule-client",
          // Materialization clips the first service period to the assignment.
          service_period_start: window.date === "2026-12-06" ? "2026-12-02" : window.start,
          service_period_end: window.exclusiveEnd,
        },
      });
      const existing = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", window.date);
      expect(existing).toEqual(recorded.find((row) => row.usage_id === `usage-${window.date}`));
      expect(state.insertedRecord).toBeNull();
      await reconcile(existing);
    }
    expect(recorded).toEqual(beforeMaterialization);
  });

  it.each([
    { frequency: "weekly", previousStart: "2026-12-01", nextStart: "2026-12-15", nextEnd: "2026-12-22" },
    { frequency: "weekly", previousStart: "2026-12-03", nextStart: "2026-12-15", nextEnd: "2026-12-22" },
    { frequency: "bi-weekly", previousStart: "2026-11-24", nextStart: "2026-12-22", nextEnd: "2027-01-05" },
  ])("continues the established rolling $frequency calendar across missing windows", async ({ frequency, previousStart, nextStart, nextEnd }) => {
    const bucket = {
      bucket_id: "bucket-1", contract_line_id: "plan-1", total_minutes: 60,
      allow_rollover: false, covers_all_services: false,
    };
    const windows = [
      { date: "2026-12-10", start: "2026-12-08", end: nextStart },
      { date: nextStart, start: nextStart, end: nextEnd },
    ];
    const entries = windows.map(({ date }) => ({
      entry_id: date, service_id: "service-1", billing_mode: "commercial",
      start_time: `${date}T10:00:00Z`, end_time: `${date}T11:00:00Z`, billable_duration: 60,
    }));
    for (const materialized of [false, true]) {
      for (const profileId of ["default-profile", null]) {
        const recorded: BucketUsageRow[] = [];
        for (const window of windows) {
          const { trx } = buildBucketUsageTransaction({
            cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
            billingFrequency: frequency, planStartDate: "2026-12-02", bucket,
            recordedBucketUsage: recorded, previousRecurringPeriod: null,
            clientCycleWindows: [
              { billing_profile_id: profileId, period_start_date: previousStart, period_end_date: "2026-12-08" },
              // Another invoice calendar must not reset this allowance's anchor.
              { billing_profile_id: "separate", period_start_date: "2026-12-03", period_end_date: "2026-12-10" },
            ].map((cycle) => ({ ...cycle, tenant: "test-tenant", client_id: "client-1", is_active: true })),
            currentRecurringPeriod: materialized ? {
              schedule_key: "schedule-client", service_period_start: window.start, service_period_end: window.end,
            } : null,
          });
          const created = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", window.date);
          expect(created.period_start).toBe(window.start);
          expect(created.period_end).toBe(new Date(Date.parse(window.end) - 86400000).toISOString().slice(0, 10));
          recorded.push({ ...created, usage_id: `usage-${window.date}` });
          const update = buildBucketUsageUpdateTransaction({
            currentUsage: { ...recorded.at(-1)!, ...bucket }, timeEntries: entries,
            members: [{ bucket_id: "bucket-1", service_id: "service-1", burn_multiplier: 1 }],
          });
          await reconcileBucketUsageRecord(update.trx, recorded.at(-1)!.usage_id);
          expect(update.state.updates).toEqual([
            { tableName: "bucket_usage", payload: { minutes_used: 60, overage_minutes: 0 } },
          ]);
        }
        expect(recorded).toHaveLength(2);
      }
    }
  });

  it.each([
    { lineProfileId: "inheriting-profile", contractProfileId: null },
    { lineProfileId: null, contractProfileId: "inheriting-profile" },
  ])("keeps monthly allowances independent of materialization for line $lineProfileId / assignment $contractProfileId", async (assignment) => {
    for (const materialized of [false, true]) {
      for (const hasClientWindow of [false, true]) {
        const recorded: BucketUsageRow[] = [];
        const bucket = {
          bucket_id: "bucket-1", contract_line_id: "plan-1", total_minutes: 60,
          allow_rollover: false, covers_all_services: false,
        };
        const base = {
          cadenceOwner: "client" as const, clientContractLineId: "plan-1", contractLineId: "plan-1",
          ...assignment, billingFrequency: "monthly", clientBillingCycle: "monthly",
          currentRecurringPeriod: materialized ? {
            schedule_key: "schedule-client", service_period_start: "2026-12-01", service_period_end: "2027-01-01",
          } : null, previousRecurringPeriod: null,
          recordedBucketUsage: recorded, bucket,
          profiles: [
            { billing_profile_id: "default-profile", is_default: true, is_active: true },
            { billing_profile_id: "inheriting-profile", is_active: true, bills_separately: true },
          ],
          clientCycleWindows: [
            ...(hasClientWindow ? [{ billing_profile_id: "default-profile", period_start_date: "2026-12-01", period_end_date: "2027-01-01" }] : []),
            { billing_profile_id: "inheriting-profile", period_start_date: "2026-12-07", period_end_date: "2026-12-14" },
            { billing_profile_id: "inheriting-profile", period_start_date: "2026-12-14", period_end_date: "2026-12-21" },
          ].map((window) => ({ ...window, tenant: "test-tenant", client_id: "client-1", is_active: true })),
        };
        for (const date of ["2026-12-08", "2026-12-15"]) {
          const { trx, state } = buildBucketUsageTransaction(base);
          const usage = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", date);
          expect(usage).toMatchObject({ period_start: "2026-12-01", period_end: "2026-12-31" });
          if (state.insertedRecord) recorded.push(usage);
          else expect(usage.usage_id).toBe(recorded[0].usage_id);
        }
        expect(recorded).toHaveLength(1);
        const update = buildBucketUsageUpdateTransaction({
          currentUsage: { ...recorded[0], ...bucket },
          members: [{ bucket_id: "bucket-1", service_id: "service-1", burn_multiplier: 1 }],
          timeEntries: ["2026-12-08", "2026-12-15"].map((date) => ({
            entry_id: date, service_id: "service-1", billing_mode: "commercial",
            start_time: `${date}T10:00:00Z`, end_time: `${date}T11:00:00Z`, billable_duration: 60,
          })),
        });
        await reconcileBucketUsageRecord(update.trx, recorded[0].usage_id);
        expect(update.state.updates).toEqual([
          { tableName: "bucket_usage", payload: { minutes_used: 120, overage_minutes: 60 } },
        ]);
      }
    }
  });

  it.each([
    { lineProfileId: null, contractProfileId: "separate", expectedStart: "2026-12-07" },
    { lineProfileId: "separate", contractProfileId: null, expectedStart: "2026-12-07" },
    { lineProfileId: "segment", contractProfileId: "separate", expectedStart: "2026-12-01" },
    { lineProfileId: "inactive", contractProfileId: "separate", expectedStart: "2026-12-01" },
  ])("uses the calendar of the profile that invoices line $lineProfileId and assignment $contractProfileId", async (assignment) => {
    const { trx } = buildBucketUsageTransaction({
      ...assignment, cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "monthly", currentRecurringPeriod: null, previousRecurringPeriod: null,
      recordedBucketUsage: [],
      profiles: [
        { billing_profile_id: "default-profile", is_default: true, is_active: true },
        { billing_profile_id: "separate", is_active: true, bills_separately: true, billing_cycle: "weekly" },
        { billing_profile_id: "segment", is_active: true, bills_separately: false, billing_cycle: "weekly" },
        { billing_profile_id: "inactive", is_active: false, bills_separately: true, billing_cycle: "weekly" },
      ],
      clientCycleWindows: [
        { billing_profile_id: "default-profile", period_start_date: "2026-12-01", period_end_date: "2027-01-01" },
        { billing_profile_id: "separate", period_start_date: "2026-12-07", period_end_date: "2026-12-14" },
      ].map((window) => ({ ...window, tenant: "test-tenant", client_id: "client-1", is_active: true })),
    });
    const usage = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-08");
    expect(usage.period_start).toBe(assignment.expectedStart);
    expect(usage.period_end).toBe(assignment.expectedStart === "2026-12-01" ? "2026-12-31" : "2026-12-13");
  });

  it("records usage on the pre-profile calendar without provisioning a profile", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "monthly", currentRecurringPeriod: null, previousRecurringPeriod: null,
      recordedBucketUsage: [], profiles: [],
      clientCycleWindows: [{
        billing_profile_id: null, period_start_date: "2026-12-02", period_end_date: "2027-01-02",
        tenant: "test-tenant", client_id: "client-1", is_active: true,
      }],
    });
    const usage = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-08");
    expect(usage).toMatchObject({ period_start: "2026-12-02", period_end: "2027-01-01" });
    expect(state.insertedRecord).toMatchObject({ period_start: "2026-12-02" });
  });

  it.each([null, "separate"])("uses legacy client windows for an invoice profile without its own cycle (%s)", async (lineProfileId) => {
    const { trx } = buildBucketUsageTransaction({
      lineProfileId, cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "monthly", currentRecurringPeriod: null, previousRecurringPeriod: null,
      recordedBucketUsage: [], clientAnchor: { billing_cycle_anchor_day_of_week: 1 },
      profiles: [
        { billing_profile_id: "default-profile", is_default: true, is_active: true },
        { billing_profile_id: "separate", is_active: true, bills_separately: true },
      ],
      clientCycleWindows: [{
        billing_profile_id: null, period_start_date: "2026-12-02", period_end_date: "2027-01-02",
        tenant: "test-tenant", client_id: "client-1", is_active: true,
      }],
    });
    const usage = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-08");
    expect(usage).toMatchObject({ period_start: "2026-12-02", period_end: "2027-01-01" });
  });

  it.each([
    { frequency: "weekly", start: "2026-11-30" },
    { frequency: "bi-weekly", start: "2026-11-23" },
  ])("uses a persisted $frequency client window when no anchor is configured", async ({ frequency, start }) => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: frequency, planStartDate: "2026-12-02",
      currentRecurringPeriod: null, previousRecurringPeriod: null, recordedBucketUsage: [],
      clientCycleWindow: { period_start_date: start, period_end_date: "2026-12-07" },
    });
    const record = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-06");
    expect(record).toMatchObject({ period_start: start, period_end: "2026-12-06" });
    expect(state.tablesCalled).not.toContain("client_billing_settings");
  });

  it.each([
    { frequency: "weekly", end: "2026-12-12" },
    { frequency: "bi-weekly", end: "2026-12-19" },
    { frequency: "monthly", end: "2026-12-31" },
  ])("uses canonical $frequency defaults without an anchor, never the assignment anchor", async ({ frequency, end }) => {
    const { trx } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: frequency, planStartDate: "2026-12-02",
      currentRecurringPeriod: null, previousRecurringPeriod: null, recordedBucketUsage: [],
    });
    const record = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-06");
    expect(record).toMatchObject({
      period_start: frequency === "monthly" ? "2026-12-01" : "2026-12-06", period_end: end,
    });
  });

  it("does not invent a client schedule when the owning client is missing", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      currentRecurringPeriod: null, previousRecurringPeriod: null, clientMissing: true,
    });
    await expect(findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-06"))
      .rejects.toThrow("Client not found");
    expect(state.insertedRecord).toBeNull();
  });

  it.each([false, true])("leaves previously recorded off-anchor history unchanged (materialized: %s)", async (materialized) => {
    const history: BucketUsageRow = {
      usage_id: "old-usage", tenant: "test-tenant", client_id: "client-1",
      contract_line_id: "plan-1", service_catalog_id: "service-1", bucket_id: "bucket-1",
      period_start: "2026-12-02", period_end: "2026-12-08",
      minutes_used: 120, overage_minutes: 60, rolled_over_minutes: 0,
    };
    const before = { ...history };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "weekly", planStartDate: "2026-12-02",
      clientAnchor: { billing_cycle_anchor_day_of_week: 1 },
      currentRecurringPeriod: materialized ? {
        schedule_key: "schedule-client", service_period_start: "2026-12-07", service_period_end: "2026-12-14",
      } : null,
      previousRecurringPeriod: null, recordedBucketUsage: [history],
    });
    const record = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-07");
    expect(record).toEqual(before);
    expect(history).toEqual(before);
    expect(state.insertedRecord).toBeNull();
  });

  it("retains the assignment anchor for new contract-cadence windows", async () => {
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "contract", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "monthly", clientBillingCycle: "weekly", planStartDate: "2026-12-02",
      clientAnchor: { billing_cycle_anchor_day_of_week: 1 },
      currentRecurringPeriod: null, previousRecurringPeriod: null, recordedBucketUsage: [],
    });
    const record = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", "2026-12-07");
    expect(record).toMatchObject({ period_start: "2026-12-02", period_end: "2027-01-01" });
    expect(state.tablesCalled).not.toContain("client_billing_cycles");
    expect(state.tablesCalled).not.toContain("client_billing_settings");
  });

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
      clientAnchor: { billing_cycle_anchor_day_of_month: 15 },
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

    // Monthly from the client's configured day-15 anchor. The stored quarterly value would have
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

  it.each([
    { date: "2025-02-12", start: "2025-02-11", end: "2025-02-28", inserted: true },
    { date: "2025-02-05", start: "2025-01-20", end: "2025-02-10", inserted: false },
  ])("preserves partial recorded history on $date", async ({ date, start, end, inserted }) => {
    const partial = {
      usage_id: "partial", tenant: "test-tenant", client_id: "client-1",
      contract_line_id: "plan-1", service_catalog_id: "service-1", bucket_id: "bucket-1",
      period_start: "2025-01-20", period_end: "2025-02-10",
      minutes_used: 60, overage_minutes: 0, rolled_over_minutes: 0,
    };
    const { trx, state } = buildBucketUsageTransaction({
      cadenceOwner: "client", clientContractLineId: "plan-1", contractLineId: "plan-1",
      billingFrequency: "monthly", clientBillingCycle: "monthly",
      currentRecurringPeriod: null, previousRecurringPeriod: null,
      recordedBucketUsage: [partial],
    });
    const record = await findOrCreateCurrentBucketUsageRecord(trx, "client-1", "service-1", date);
    expect(record).toMatchObject({ period_start: start, period_end: end });
    expect(state.insertedRecord !== null).toBe(inserted);
    if (!inserted) expect(record.usage_id).toBe("partial");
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
