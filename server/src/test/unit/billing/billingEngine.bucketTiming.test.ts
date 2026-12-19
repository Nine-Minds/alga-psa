import { describe, expect, it, vi } from "vitest";

import { BillingEngine } from "@alga-psa/billing/services";

// Step 5 of the charge-attribution chain reads the client's default billing
// profile from the database. These suites mock knex, so the read is stubbed —
// attribution is covered by the resolver unit tests and the profile integration
// suites, which run against a real schema.
vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(importOriginal as any));
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(importOriginal as any));


const buildQuery = (firstResult: any, selectResult: any = []) => {
  const builder: any = {};
  builder.where = vi.fn().mockImplementation(() => builder);
  builder.andWhere = vi.fn().mockImplementation(() => builder);
  builder.orWhere = vi.fn().mockImplementation(() => builder);
  builder.whereIn = vi.fn().mockImplementation(() => builder);
  builder.whereNot = vi.fn().mockImplementation(() => builder);
  builder.whereNull = vi.fn().mockImplementation(() => builder);
  builder.whereRaw = vi.fn().mockImplementation(() => builder);
  builder.whereNotIn = vi.fn().mockImplementation(() => builder);
  builder.whereNotNull = vi.fn().mockImplementation(() => builder);
  builder.leftJoin = vi.fn().mockImplementation(() => builder);
  builder.join = vi.fn().mockImplementation(() => builder);
  builder.andOn = vi.fn().mockImplementation(() => builder);
  builder.andOnVal = vi.fn().mockImplementation(() => builder);
  builder.select = vi.fn().mockImplementation(() => builder);
  builder.orderBy = vi.fn().mockImplementation(() => builder);
  builder.first = vi.fn().mockResolvedValue(firstResult);
  builder.then = vi.fn((onFulfilled?: any, onRejected?: any) =>
    Promise.resolve(selectResult).then(onFulfilled, onRejected),
  );
  return builder;
};

/**
 * Builds the knex fake for the pool-keyed calculateBucketPlanCharges:
 * `contract_line_buckets as clb` → pools, `contract_line_bucket_services as
 * clbs` → members, `contract_line_bucket_services` → multiplier rows. A
 * `time_entries` row gives the pool's single member a real weighted
 * contribution so the overage charge is attributed to it.
 */
const buildPoolKnex = (
  base: any,
  options: {
    client: any;
    pool: Record<string, unknown>;
    members?: Array<Record<string, unknown>>;
    usageRows?: Array<Record<string, unknown>>;
  },
) => {
  const clientsBuilder = buildQuery(options.client);
  const poolBuilder = buildQuery(null, [options.pool]);
  const membersBuilder = buildQuery(null, options.members ?? []);
  const multipliersBuilder = buildQuery(
    null,
    (options.members ?? []).map((member) => ({ service_id: member.service_id, burn_multiplier: member.burn_multiplier ?? 1 })),
  );
  const bucketUsageBuilder = buildQuery(null, options.usageRows ?? []);
  // Evaluate the reader's real predicates, so a preserved window can neither
  // disappear nor be selected in more than one invoice window.
  bucketUsageBuilder.then = (resolve: any, reject: any) => Promise.resolve(
    (options.usageRows ?? []).filter((row) => bucketUsageBuilder.where.mock.calls.every((args: any[]) => {
      const [column, operator, value] = args;
      if (typeof column === "object") {
        return Object.entries(column).every(([key, expected]) => row[key] === expected);
      }
      const field = column.split(".").at(-1);
      if (args.length === 2) return row[field] === operator;
      const left = String(row[field]).slice(0, 10);
      const right = String(value).slice(0, 10);
      if (operator === ">=") return left >= right;
      if (operator === "<=") return left <= right;
      if (operator === "<") return left < right;
      return false;
    })),
  ).then(resolve, reject);
  const timeEntriesBuilder = buildQuery(null, [
    {
      service_id: options.members?.[0]?.service_id ?? "service-bucket",
      start_time: new Date("2025-01-05T10:00:00Z"),
      end_time: new Date("2025-01-05T11:00:00Z"),
      billable_duration: 60,
    },
  ]);
  const fallbackBuilder = buildQuery(null);

  const mockKnex = vi.fn().mockImplementation((tableName: string) => {
    if (tableName === "clients") return clientsBuilder;
    if (tableName.startsWith("contract_line_buckets as clb")) return poolBuilder;
    if (tableName.startsWith("contract_line_bucket_services as clbs")) return membersBuilder;
    if (tableName === "contract_line_bucket_services") return multipliersBuilder;
    if (tableName === "bucket_usage") return bucketUsageBuilder;
    if (tableName === "time_entries") return timeEntriesBuilder;
    return fallbackBuilder;
  });
  return { mockKnex, bucketUsageBuilder };
};

describe("BillingEngine bucket timing", () => {
  it.each([false, true])("settles a preserved quarter once across six monthly windows (persisted timing: %s)", async (persisted) => {
    const engine = new BillingEngine();
    (engine as any).tenant = "test_tenant";
    vi.spyOn(engine as any, "getTaxInfoFromService").mockResolvedValue({ taxRegion: null, isTaxable: false });
    vi.spyOn(engine as any, "getClientDefaultTaxRegionCode").mockResolvedValue(null);
    const line = {
      contract_line_id: "contract-line-1", client_contract_line_id: "contract-line-1",
      client_contract_id: "assignment-1", contract_line_type: "Hourly", currency_code: "USD",
      cadence_owner: "client", billing_frequency: "quarterly",
    };
    const recordedQuarter = {
      tenant: "test_tenant", client_id: "client-1", bucket_id: "pool-1",
      period_start: "2025-01-01", period_end: "2025-03-31",
      minutes_used: 2700, overage_minutes: 300, rolled_over_minutes: 0,
    };
    const totals = [];
    for (let month = 1; month <= 6; month++) {
      const start = `2025-${String(month).padStart(2, "0")}-01`;
      const end = `2025-${String(month + 1).padStart(2, "0")}-01`;
      const periodEnd = new Date(new Date(end).getTime() - 86400000).toISOString().slice(0, 10);
      const { mockKnex } = buildPoolKnex(null, {
        client: { client_id: "client-1", tenant: "test_tenant", is_tax_exempt: false },
        pool: { bucket_id: "pool-1", contract_line_id: "contract-line-1", total_minutes: 2400,
          overage_rate: 6000, allow_rollover: true, covers_all_services: false },
        members: [{ service_id: "service-bucket", service_name: "Hours", billing_method: "hourly" }],
        usageRows: [recordedQuarter,
          // These rows must never leak through client, tenant or pool scope.
          { ...recordedQuarter, tenant: "other-tenant" },
          { ...recordedQuarter, client_id: "other-client" },
          { ...recordedQuarter, bucket_id: "other-pool" },
        ],
      });
      (engine as any).knex = mockKnex;
      const billingPeriod = { startDate: start, endDate: end };
      const sink = { obligations: [], taxContexts: {} };
      await (engine as any).loadBucketObligation("client-1", billingPeriod, line, sink, undefined,
        persisted ? {
          servicePeriodRecordId: `period-${month}`, duePosition: "arrears", coverageRatio: 1,
          servicePeriodStart: start, servicePeriodEnd: periodEnd,
          servicePeriodStartExclusive: start, servicePeriodEndExclusive: end,
        } : undefined, persisted ? "persisted" : undefined);
      const charges = (engine as any).calculateLoadedContractObligations(sink, "client-1", billingPeriod, "USD");
      totals.push(charges.reduce((sum: number, charge: any) => sum + charge.total, 0));
      if (month === 3) {
        expect(charges).toEqual([expect.objectContaining({
          total: 30000, overageHours: 5,
          servicePeriodStart: "2025-01-01", servicePeriodEnd: "2025-03-31",
          servicePeriodRecordId: persisted ? "period-3" : null,
        })]);
      }
    }
    expect(totals).toEqual([0, 0, 30000, 0, 0, 0]);
  });

  it("T056: bucket overage charges map included units to the bucket usage service period instead of the raw invoice window", async () => {
    const engine = new BillingEngine();

    (engine as any).tenant = "test_tenant";
    vi.spyOn(engine as any, "getTaxInfoFromService").mockResolvedValue({
      taxRegion: "US-NY",
      isTaxable: false,
    });
    vi.spyOn(engine as any, "getClientDefaultTaxRegionCode").mockResolvedValue(
      "US-NY",
    );

    const { mockKnex } = buildPoolKnex((engine as any).knex, {
      client: {
        client_id: "client-1",
        tenant: "test_tenant",
        is_tax_exempt: false,
      },
      pool: {
        bucket_id: "bucket-config-1",
        tenant: "test_tenant",
        contract_line_id: "contract-line-1",
        total_minutes: 2400,
        overage_rate: 5000,
        allow_rollover: false,
        bucket_name: null,
        after_hours_multiplier: null,
        covers_all_services: false,
      },
      members: [{
        service_id: "service-bucket",
        service_name: "Consulting Hours",
        tax_rate_id: "tax-rate-1",
        unit_of_measure: "hour",
        billing_method: "hourly",
        burn_multiplier: 1,
      }],
      usageRows: [
        {
          tenant: "test_tenant",
          client_id: "client-1",
          contract_line_id: "contract-line-1",
          service_catalog_id: "service-bucket",
          bucket_id: "bucket-config-1",
          period_start: "2025-01-01",
          period_end: "2025-01-31",
          minutes_used: 45 * 60,
          overage_minutes: 5 * 60,
        },
      ],
    });

    (engine as any).knex = mockKnex;

    const charges = await (engine as any).calculateBucketPlanCharges(
      "client-1",
      {
        startDate: "2025-01-01T00:00:00Z",
        endDate: "2025-02-01T00:00:00Z",
      },
      {
        contract_line_id: "contract-line-1",
        client_contract_line_id: "contract-line-1",
        client_contract_id: "assignment-1",
        contract_name: "Bucket Contract",
        currency_code: "USD",
      },
    );

    expect(charges).toEqual([
      expect.objectContaining({
        type: "bucket",
        serviceId: "service-bucket",
        config_id: "bucket-config-1",
        servicePeriodStart: "2025-01-01",
        servicePeriodEnd: "2025-01-31",
        billingTiming: "arrears",
        client_contract_id: "assignment-1",
      }),
    ]);
  });

  it("T058: bucket overage charges stay attached to the invoice window that contains their persisted allowance period", async () => {
    const engine = new BillingEngine();

    (engine as any).tenant = "test_tenant";
    vi.spyOn(engine as any, "getTaxInfoFromService").mockResolvedValue({
      taxRegion: "US-NY",
      isTaxable: false,
    });
    vi.spyOn(engine as any, "getClientDefaultTaxRegionCode").mockResolvedValue(
      "US-NY",
    );

    const { mockKnex, bucketUsageBuilder } = buildPoolKnex((engine as any).knex, {
      client: {
        client_id: "client-1",
        tenant: "test_tenant",
        is_tax_exempt: false,
      },
      pool: {
        bucket_id: "bucket-config-1",
        tenant: "test_tenant",
        contract_line_id: "contract-line-1",
        total_minutes: 2400,
        overage_rate: 5000,
        allow_rollover: false,
        bucket_name: null,
        after_hours_multiplier: null,
        covers_all_services: false,
      },
      members: [{
        service_id: "service-bucket",
        service_name: "Consulting Hours",
        tax_rate_id: "tax-rate-1",
        unit_of_measure: "hour",
        billing_method: "hourly",
        burn_multiplier: 1,
      }],
      usageRows: [
        {
          tenant: "test_tenant",
          client_id: "client-1",
          contract_line_id: "contract-line-1",
          service_catalog_id: "service-bucket",
          bucket_id: "bucket-config-1",
          period_start: "2025-02-01",
          period_end: "2025-02-28",
          minutes_used: 46 * 60,
          overage_minutes: 6 * 60,
        },
      ],
    });

    (engine as any).knex = mockKnex;

    const charges = await (engine as any).calculateBucketPlanCharges(
      "client-1",
      {
        startDate: "2025-02-01T00:00:00Z",
        endDate: "2025-03-01T00:00:00Z",
      },
      {
        contract_line_id: "contract-line-1",
        client_contract_line_id: "contract-line-1",
        client_contract_id: "assignment-1",
        contract_name: "Bucket Contract",
        currency_code: "USD",
      },
    );

    expect(bucketUsageBuilder.where).toHaveBeenNthCalledWith(
      1,
      "bucket_usage.tenant",
      "test_tenant",
    );
    expect(bucketUsageBuilder.where).toHaveBeenNthCalledWith(
      3,
      "period_end",
      ">=",
      "2025-02-01T00:00:00Z",
    );
    expect(bucketUsageBuilder.where).toHaveBeenNthCalledWith(
      4,
      "period_end",
      "<",
      "2025-03-01T00:00:00Z",
    );
    expect(charges).toEqual([
      expect.objectContaining({
        type: "bucket",
        serviceId: "service-bucket",
        config_id: "bucket-config-1",
        servicePeriodStart: "2025-02-01",
        servicePeriodEnd: "2025-02-28",
        billingTiming: "arrears",
        client_contract_id: "assignment-1",
      }),
    ]);
  });

  it("T059: usage bucket overages are billed as units rather than divided into hours", async () => {
    const engine = new BillingEngine();

    (engine as any).tenant = "test_tenant";
    vi.spyOn(engine as any, "getTaxInfoFromService").mockResolvedValue({
      taxRegion: "US-NY",
      isTaxable: false,
    });
    vi.spyOn(engine as any, "getClientDefaultTaxRegionCode").mockResolvedValue(
      "US-NY",
    );

    const { mockKnex } = buildPoolKnex((engine as any).knex, {
      client: {
        client_id: "client-1",
        tenant: "test_tenant",
        is_tax_exempt: false,
      },
      pool: {
        bucket_id: "usage-bucket-config-1",
        tenant: "test_tenant",
        contract_line_id: "contract-line-1",
        total_minutes: 1000,
        overage_rate: 20,
        allow_rollover: false,
        bucket_name: null,
        after_hours_multiplier: null,
        covers_all_services: false,
      },
      members: [{
        service_id: "service-usage-bucket",
        service_name: "Data Transfer",
        tax_rate_id: "tax-rate-1",
        unit_of_measure: "GB",
        billing_method: "usage",
        burn_multiplier: 1,
      }],
      usageRows: [
        {
          tenant: "test_tenant",
          client_id: "client-1",
          contract_line_id: "contract-line-1",
          service_catalog_id: "service-usage-bucket",
          bucket_id: "usage-bucket-config-1",
          period_start: "2025-02-01",
          period_end: "2025-02-28",
          minutes_used: 1250,
          overage_minutes: 250,
        },
      ],
    });

    (engine as any).knex = mockKnex;

    const charges = await (engine as any).calculateBucketPlanCharges(
      "client-1",
      {
        startDate: "2025-02-01T00:00:00Z",
        endDate: "2025-03-01T00:00:00Z",
      },
      {
        contract_line_id: "contract-line-1",
        client_contract_line_id: "contract-line-1",
        client_contract_id: "assignment-1",
        contract_name: "Usage Bucket Contract",
        contract_line_type: "Usage",
        currency_code: "USD",
      },
    );

    expect(charges).toEqual([
      expect.objectContaining({
        type: "bucket",
        serviceId: "service-usage-bucket",
        config_id: "usage-bucket-config-1",
        isUsageBucket: true,
        unitOfMeasure: "GB",
        unitsUsed: 1250,
        includedUnits: 1000,
        overageUnits: 250,
        quantity: 250,
        rate: 20,
        total: 5000,
      }),
    ]);
  });
});
