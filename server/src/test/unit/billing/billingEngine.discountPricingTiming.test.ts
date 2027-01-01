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


const withRawKnex = (impl: (tableName: string) => any) =>
  Object.assign(vi.fn().mockImplementation(impl), {
    raw: vi.fn((sql: string) => sql),
  });

const buildStaticQuery = (firstResult: any, selectResult: any = []) => {
  const builder: any = {};
  builder.distinctOn = vi.fn().mockImplementation(() => builder);
  builder.orderByRaw = vi.fn().mockImplementation(() => builder);
  builder.as = vi.fn().mockImplementation(() => builder);
  builder.where = vi.fn().mockImplementation(() => builder);
  builder.andWhere = vi.fn().mockImplementation(() => builder);
  builder.whereNull = vi.fn().mockImplementation(() => builder);
  builder.whereRaw = vi.fn().mockImplementation(() => builder);
  builder.whereIn = vi.fn().mockImplementation(() => builder);
  builder.orderBy = vi.fn().mockImplementation(() => builder);
  builder.join = vi.fn().mockImplementation(() => builder);
  builder.leftJoin = vi.fn().mockImplementation(() => builder);
  builder.whereNot = vi.fn().mockImplementation(() => builder);
  builder.distinct = vi.fn().mockImplementation(() => builder);
  builder.select = vi.fn().mockImplementation(() => builder);
  builder.first = vi.fn().mockResolvedValue(firstResult);
  builder.then = vi.fn((onFulfilled?: any, onRejected?: any) =>
    Promise.resolve(selectResult).then(onFulfilled, onRejected),
  );
  return builder;
};

const buildPricingScheduleQuery = (rows: Array<Record<string, any>>) => {
  const state: {
    endExclusive?: string;
    startExclusive?: string;
  } = {};

  const builder: any = {};
  builder.distinctOn = vi.fn().mockImplementation(() => builder);
  builder.orderByRaw = vi.fn().mockImplementation(() => builder);
  builder.as = vi.fn().mockImplementation(() => builder);
  builder.where = vi.fn().mockImplementation((arg1: any, arg2?: any, arg3?: any) => {
    if (typeof arg1 === "function") {
      const nestedBuilder = {
        whereNull: vi.fn().mockReturnThis(),
        orWhere: vi.fn().mockImplementation((column: string, operator: string, value: string) => {
          if (column === "end_date" && operator === ">") {
            state.startExclusive = value;
          }
          return nestedBuilder;
        }),
      };
      arg1(nestedBuilder);
      return builder;
    }

    if (arg1 === "effective_date" && arg2 === "<") {
      state.endExclusive = arg3;
    }

    return builder;
  });
  builder.andWhere = vi.fn().mockImplementation(() => builder);
  builder.orderBy = vi.fn().mockImplementation(() => builder);
  builder.first = vi.fn().mockImplementation(async () => {
    const matches = rows
      .filter((row) => {
        const effectiveOk = state.endExclusive
          ? row.effective_date < state.endExclusive
          : true;
        const endOk = state.startExclusive
          ? row.end_date == null || row.end_date > state.startExclusive
          : true;
        return effectiveOk && endOk;
      })
      .sort((a, b) => b.effective_date.localeCompare(a.effective_date));

    return matches[0] ?? null;
  });

  return builder;
};

const buildDiscountQuery = (rows: Array<Record<string, any>>) => {
  const state: {
    endInclusive?: string;
    startExclusive?: string;
  } = {};

  const builder: any = {};
  builder.distinctOn = vi.fn().mockImplementation(() => builder);
  builder.orderByRaw = vi.fn().mockImplementation(() => builder);
  builder.as = vi.fn().mockImplementation(() => builder);
  builder.join = vi.fn().mockImplementation(() => builder);
  builder.where = vi.fn().mockImplementation(() => builder);
  builder.andWhere = vi.fn().mockImplementation((arg1: any, arg2?: any, arg3?: any) => {
    if (typeof arg1 === "function") {
      const nestedBuilder = {
        whereNull: vi.fn().mockReturnThis(),
        orWhere: vi.fn().mockImplementation((column: string, operator: string, value: string) => {
          if (column === "discounts.end_date" && operator === ">") {
            state.startExclusive = value;
          }
          return nestedBuilder;
        }),
      };
      arg1.call(nestedBuilder);
      return builder;
    }

    if (arg1 === "discounts.start_date" && arg2 === "<=") {
      state.endInclusive = arg3;
    }

    return builder;
  });
  builder.select = vi.fn().mockImplementation(() => builder);
  builder.distinct = vi.fn().mockImplementation(() => builder);
  builder.then = vi.fn((onFulfilled?: any, onRejected?: any) => {
    const matches = rows.filter((row) => {
      const startOk = state.endInclusive ? row.start_date <= state.endInclusive : true;
      const endOk = state.startExclusive
        ? row.end_date == null || row.end_date > state.startExclusive
        : true;
      return startOk && endOk;
    });

    return Promise.resolve(matches).then(onFulfilled, onRejected);
  });

  return builder;
};

describe("BillingEngine discount and pricing timing parity", () => {
  it("T054: pricing schedule effective-date boundaries follow the canonical due service period for fixed recurring charges", async () => {
    const engine = new BillingEngine();
    const pricingScheduleBuilder = buildPricingScheduleQuery([
      {
        schedule_id: "schedule-jan",
        contract_id: "contract-1",
        effective_date: "2025-01-01",
        end_date: "2025-02-01",
        custom_rate: 3100,
      },
      {
        schedule_id: "schedule-feb",
        contract_id: "contract-1",
        effective_date: "2025-02-01",
        end_date: "2025-03-01",
        custom_rate: 6200,
      },
      {
        schedule_id: "schedule-mar",
        contract_id: "contract-1",
        effective_date: "2025-03-01",
        end_date: null,
        custom_rate: 9100,
      },
    ]);

    (engine as any).tenant = "test_tenant";
    vi.spyOn(engine as any, "getBillingCycle").mockResolvedValue("monthly");
    vi.spyOn(engine as any, "hasExistingServicePeriodCharge").mockResolvedValue(false);
    vi.spyOn(engine as any, "getClientDefaultTaxRegionCode").mockResolvedValue("US-NY");
    vi.spyOn(engine as any, "getTaxInfoFromService").mockResolvedValue({
      taxRegion: undefined,
      isTaxable: false,
    });

    (engine as any).knex = withRawKnex((tableName: string) => {
      if (tableName === "contract_pricing_schedules") {
        return pricingScheduleBuilder;
      }

      if (tableName === "clients") {
        return buildStaticQuery({
          client_id: "client-1",
          tenant: "test_tenant",
          client_name: "Mock Client",
          is_tax_exempt: false,
        });
      }

      if (tableName === "contract_lines") {
        return buildStaticQuery({
          contract_line_id: "contract-line-1",
          tenant: "test_tenant",
          contract_line_type: "Fixed",
          custom_rate: null,
          enable_proration: false,
          billing_cycle_alignment: "start",
        });
      }

      if (tableName === "contract_line_services as cls") {
        return buildStaticQuery(null, [
          {
            service_id: "service-1",
            service_name: "Managed Support",
            default_rate: 1000,
            tax_rate_id: null,
            service_quantity: 1,
            configuration_quantity: 1,
            config_id: "config-1",
            service_base_rate: 1000,
          },
        ]);
      }

      return buildStaticQuery(null);
    });

    const charges = await (engine as any).calculateFixedPriceCharges(
      "client-1",
      {
        startDate: "2025-02-01",
        endDate: "2025-03-01",
      },
      {
        client_contract_line_id: "ccd-1",
        client_id: "client-1",
        contract_line_id: "contract-line-1",
        client_contract_id: "assignment-1",
        contract_id: "contract-1",
        contract_line_name: "Managed Support",
        contract_name: "Acme Corp",
        billing_timing: "arrears",
        start_date: "2025-01-01",
        end_date: null,
        custom_rate: null,
      },
    );

    expect(pricingScheduleBuilder.where).toHaveBeenNthCalledWith(
      1,
      "contract_pricing_schedules.tenant",
      "test_tenant",
    );
    expect(pricingScheduleBuilder.where).toHaveBeenCalledWith(
      "effective_date",
      "<",
      "2025-02-01",
    );
    expect(charges).toEqual([
      expect.objectContaining({
        total: 3100,
        rate: 3100,
        servicePeriodStart: "2025-01-01",
        servicePeriodEnd: "2025-01-31",
        billingTiming: "arrears",
      }),
    ]);
  });

  it("T055: discount applicability follows canonical recurring service periods for fixed arrears charges", async () => {
    const engine = new BillingEngine();
    const discountsBuilder = buildDiscountQuery([
      {
        discount_id: "discount-jan",
        contract_line_id: "contract-line-1",
        start_date: "2025-01-01",
        end_date: "2025-02-01",
        discount_type: "fixed",
        value: 500,
        is_active: true,
      },
      {
        discount_id: "discount-feb",
        contract_line_id: "contract-line-1",
        start_date: "2025-02-01",
        end_date: "2025-03-01",
        discount_type: "fixed",
        value: 700,
        is_active: true,
      },
      {
        discount_id: "discount-mar",
        contract_line_id: "contract-line-1",
        start_date: "2025-03-01",
        end_date: null,
        discount_type: "fixed",
        value: 900,
        is_active: true,
      },
    ]);

    (engine as any).tenant = "test_tenant";
    (engine as any).knex = vi.fn().mockImplementation((tableName: string) => {
      if (tableName === "clients") {
        return buildStaticQuery({
          client_id: "client-1",
          tenant: "test_tenant",
        });
      }

      if (tableName === "discounts") {
        return discountsBuilder;
      }

      return buildStaticQuery(null);
    });

    const discounts = await (engine as any).fetchDiscounts("client-1", {
      startDate: "2025-02-01",
      endDate: "2025-03-01",
    }, [
      {
        type: "fixed",
        client_contract_line_id: "contract-line-1",
        serviceName: "Managed Support",
        rate: 3100,
        total: 3100,
        quantity: 1,
        tax_amount: 0,
        tax_rate: 0,
        servicePeriodStart: "2025-01-01",
        servicePeriodEnd: "2025-01-31",
      },
    ]);

    expect(discountsBuilder.andWhere).toHaveBeenNthCalledWith(
      1,
      "discounts.start_date",
      "<=",
      "2025-03-01",
    );
    expect(discounts.map((discount: any) => discount.discount_id)).toEqual([
      "discount-jan",
    ]);
  });

  it("falls back to invoice-window overlap when no canonical charge service periods are available", async () => {
    const engine = new BillingEngine();
    const discountsBuilder = buildDiscountQuery([
      {
        discount_id: "discount-feb",
        contract_line_id: "contract-line-1",
        start_date: "2025-02-01",
        end_date: "2025-03-01",
        discount_type: "fixed",
        value: 700,
        is_active: true,
      },
      {
        discount_id: "discount-mar",
        contract_line_id: "contract-line-1",
        start_date: "2025-03-01",
        end_date: null,
        discount_type: "fixed",
        value: 900,
        is_active: true,
      },
    ]);

    (engine as any).tenant = "test_tenant";
    (engine as any).knex = vi.fn().mockImplementation((tableName: string) => {
      if (tableName === "clients") {
        return buildStaticQuery({
          client_id: "client-1",
          tenant: "test_tenant",
        });
      }

      if (tableName === "discounts") {
        return discountsBuilder;
      }

      return buildStaticQuery(null);
    });

    const discounts = await (engine as any).fetchDiscounts("client-1", {
      startDate: "2025-02-01",
      endDate: "2025-03-01",
    });

    expect(discounts.map((discount: any) => discount.discount_id)).toEqual([
      "discount-feb",
      "discount-mar",
    ]);
  });

  it("T159: pricing-schedule overlap stays end-exclusive when schedules only touch the canonical service-period boundary", async () => {
    const engine = new BillingEngine();
    const pricingScheduleBuilder = buildPricingScheduleQuery([
      {
        schedule_id: "schedule-boundary-start",
        contract_id: "contract-1",
        effective_date: "2025-02-01",
        end_date: null,
        custom_rate: 9900,
      },
      {
        schedule_id: "schedule-boundary-end",
        contract_id: "contract-1",
        effective_date: "2024-12-01",
        end_date: "2025-01-01",
        custom_rate: 8800,
      },
      {
        schedule_id: "schedule-active",
        contract_id: "contract-1",
        effective_date: "2025-01-01",
        end_date: "2025-02-01",
        custom_rate: 6200,
      },
    ]);

    (engine as any).tenant = "test_tenant";
    vi.spyOn(engine as any, "getBillingCycle").mockResolvedValue("monthly");
    vi.spyOn(engine as any, "hasExistingServicePeriodCharge").mockResolvedValue(false);
    vi.spyOn(engine as any, "getClientDefaultTaxRegionCode").mockResolvedValue("US-NY");
    vi.spyOn(engine as any, "getTaxInfoFromService").mockResolvedValue({
      taxRegion: undefined,
      isTaxable: false,
    });

    (engine as any).knex = withRawKnex((tableName: string) => {
      if (tableName === "contract_pricing_schedules") {
        return pricingScheduleBuilder;
      }

      if (tableName === "clients") {
        return buildStaticQuery({
          client_id: "client-1",
          tenant: "test_tenant",
          client_name: "Boundary Client",
          is_tax_exempt: false,
        });
      }

      if (tableName === "contract_lines") {
        return buildStaticQuery({
          contract_line_id: "contract-line-1",
          tenant: "test_tenant",
          contract_line_type: "Fixed",
          custom_rate: null,
          enable_proration: false,
          billing_cycle_alignment: "start",
        });
      }

      if (tableName === "contract_line_services as cls") {
        return buildStaticQuery(null, [
          {
            service_id: "service-1",
            service_name: "Managed Support",
            default_rate: 5000,
            tax_rate_id: null,
            service_quantity: 1,
            configuration_quantity: 1,
            config_id: "config-1",
            service_base_rate: 5000,
          },
        ]);
      }

      return buildStaticQuery(null);
    });

    const charges = await (engine as any).calculateFixedPriceCharges(
      "client-1",
      {
        startDate: "2025-02-01",
        endDate: "2025-03-01",
      },
      {
        client_contract_line_id: "ccd-1",
        client_id: "client-1",
        contract_line_id: "contract-line-1",
        client_contract_id: "assignment-1",
        contract_id: "contract-1",
        contract_line_name: "Managed Support",
        contract_name: "Acme Corp",
        billing_timing: "arrears",
        start_date: "2025-01-01",
        end_date: null,
        custom_rate: null,
      },
    );

    expect(charges).toEqual([
      expect.objectContaining({
        total: 6200,
        rate: 6200,
        servicePeriodStart: "2025-01-01",
        servicePeriodEnd: "2025-01-31",
        billingTiming: "arrears",
      }),
    ]);
  });
});
