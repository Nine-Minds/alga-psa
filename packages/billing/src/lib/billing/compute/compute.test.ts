import { describe, expect, it } from "vitest";
import type { IBillingResult, IClientContractLine } from "@alga-psa/types";
import { computeFixedCharges } from "./computeFixedCharges";
import { computeTimeBasedCharges, type HourlyServiceConfigEntry } from "./computeTimeBasedCharges";
import {
  computeUsageBasedCharges,
  type UsageServiceConfigEntry,
} from "./computeUsageBasedCharges";
import {
  computeBucketCharges,
  computeBucketPeriodState,
} from "./computeBucketCharges";
import { computeRecurringQuantityCharges } from "./computeRecurringQuantityCharges";
import { computeDiscountsAndAdjustments } from "./computeDiscountsAndAdjustments";
import type { DiscountComputeCandidate } from "./computeDiscountsAndAdjustments";
import type { ChargeComputeTaxPorts, ChargeComputeTiming } from "./types";

const TEN_PERCENT_PORTS: ChargeComputeTaxPorts = {
  getTaxInfoFromService: (service) => ({
    taxRegion: service.tax_rate_id ? "US-TEST" : null,
    isTaxable: Boolean(service.tax_rate_id),
  }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => "US-TEST",
  // No profile dimension in these fixtures: the client-level answer applies,
  // which is exactly what a single-profile client gets in production.
  isTaxExemptForProfile: () => false,
  calculateTax: (_clientId, netAmountInCents) => ({
    taxRate: 10,
    taxAmount: Math.round(netAmountInCents * 0.1),
  }),
};

const NO_TAX_PORTS: ChargeComputeTaxPorts = { ...TEN_PERCENT_PORTS, getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }), getClientDefaultTaxRegionCode: () => null };

const PERIOD = { startDate: "2026-08-01", endDate: "2026-09-01" };

function timing(
  overrides: Partial<ChargeComputeTiming> = {},
): ChargeComputeTiming {
  return {
    duePosition: "arrears",
    servicePeriodStart: "2026-08-01",
    servicePeriodEnd: "2026-08-31",
    servicePeriodStartExclusive: "2026-08-01",
    servicePeriodEndExclusive: "2026-09-01",
    coverageRatio: 1,
    ...overrides,
  };
}

function line(
  overrides: Partial<IClientContractLine> = {},
): IClientContractLine {
  return {
    client_contract_line_id: "ccl-1",
    client_id: "client-1",
    contract_line_id: "cl-1",
    start_date: "2026-01-01",
    end_date: null,
    is_active: true,
    currency_code: "USD",
    contract_line_name: "Managed services",
    contract_line_type: "Fixed",
    billing_timing: "arrears",
    ...overrides,
  };
}

const CLIENT = { client_id: "client-1", is_tax_exempt: false };

describe("computeFixedCharges", () => {
  it("bills the full plan rate for a single-service fixed plan", async () => {
    const result = await computeFixedCharges(
      {
        clientId: "client-1",
        billingPeriod: PERIOD,
        clientContractLine: line(),
        timing: timing(),
        client: CLIENT,
        contractLineDetails: {
          contract_line_type: "Fixed",
          custom_rate: 240000,
        },
        effectiveCustomRate: null,
        customRateSource: null,
        planServices: [
          {
            service_id: "svc-1",
            service_name: "Managed workstations",
            default_rate: 240000,
            tax_rate_id: "tax-1",
            config_id: "cfg-1",
            configuration_quantity: 1,
            service_base_rate: null,
          },
        ],
        fallbackService: null,
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(1);
    expect(result.charges[0].total).toBe(240000);
    expect(result.charges[0].tax_amount).toBe(24000);
    expect(result.charges[0].proportion).toBe(1);
    expect(result.advanceGuard).toBeNull();
    expect(result.explanations).toHaveLength(1);
    expect(result.explanations[0].steps.at(-1)).toContain("$2,400.00");
  });

  it("allocates the plan fee across services by FMV proportion", async () => {
    const result = await computeFixedCharges(
      {
        clientId: "client-1",
        billingPeriod: PERIOD,
        clientContractLine: line(),
        timing: timing(),
        client: CLIENT,
        contractLineDetails: {
          contract_line_type: "Fixed",
          custom_rate: 50000,
        },
        effectiveCustomRate: null,
        customRateSource: null,
        planServices: [
          {
            service_id: "svc-a",
            service_name: "Service A",
            default_rate: 10000,
            tax_rate_id: "tax-1",
            config_id: "cfg-a",
            configuration_quantity: 1,
            service_base_rate: null,
          },
          {
            service_id: "svc-b",
            service_name: "Service B",
            default_rate: 30000,
            tax_rate_id: "tax-1",
            config_id: "cfg-b",
            configuration_quantity: 1,
            service_base_rate: null,
          },
        ],
        fallbackService: null,
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges.map((c) => c.total)).toEqual([12500, 37500]);
    expect(result.charges.map((c) => c.proportion)).toEqual([0.25, 0.75]);
    expect(
      result.explanations.every((e) => e.markers.includes("fmv_allocation")),
    ).toBe(true);
  });

  it("prorates by coverage ratio when proration is enabled", async () => {
    const coverageRatio = 22 / 31;
    const result = await computeFixedCharges(
      {
        clientId: "client-1",
        billingPeriod: PERIOD,
        clientContractLine: line(),
        timing: timing({ coverageRatio }),
        client: CLIENT,
        contractLineDetails: {
          contract_line_type: "Fixed",
          custom_rate: 240000,
          enable_proration: true,
        },
        effectiveCustomRate: null,
        customRateSource: null,
        planServices: [
          {
            service_id: "svc-1",
            service_name: "Managed workstations",
            default_rate: 240000,
            tax_rate_id: "tax-1",
            config_id: "cfg-1",
            configuration_quantity: 1,
            service_base_rate: null,
          },
        ],
        fallbackService: null,
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].total).toBe(Math.round(240000 * coverageRatio));
    expect(result.explanations[0].markers).toContain("proration");
  });

  it("suppresses advance billing for a line that ended before the service period", async () => {
    const result = await computeFixedCharges(
      {
        clientId: "client-1",
        billingPeriod: PERIOD,
        clientContractLine: line({
          billing_timing: "advance",
          end_date: "2026-07-15",
        }),
        timing: timing({ duePosition: "advance" }),
        client: CLIENT,
        contractLineDetails: {
          contract_line_type: "Fixed",
          custom_rate: 240000,
        },
        effectiveCustomRate: null,
        customRateSource: null,
        planServices: [
          {
            service_id: "svc-1",
            service_name: "Managed workstations",
            default_rate: 240000,
            tax_rate_id: "tax-1",
            config_id: "cfg-1",
            configuration_quantity: 1,
            service_base_rate: null,
          },
        ],
        fallbackService: null,
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(0);
    expect(result.advanceGuard).toBeNull();
  });

  it("flags a persisted-charge guard for live advance periods", async () => {
    const result = await computeFixedCharges(
      {
        clientId: "client-1",
        billingPeriod: PERIOD,
        clientContractLine: line({ billing_timing: "advance" }),
        timing: timing({ duePosition: "advance" }),
        client: CLIENT,
        contractLineDetails: {
          contract_line_type: "Fixed",
          custom_rate: 240000,
        },
        effectiveCustomRate: null,
        customRateSource: null,
        planServices: [
          {
            service_id: "svc-1",
            service_name: "Managed workstations",
            default_rate: 240000,
            tax_rate_id: "tax-1",
            config_id: "cfg-1",
            configuration_quantity: 1,
            service_base_rate: null,
          },
        ],
        fallbackService: null,
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(1);
    expect(result.advanceGuard).toEqual({
      servicePeriodStart: "2026-08-01",
      servicePeriodEnd: "2026-08-31",
    });
  });
});

describe("computeTimeBasedCharges", () => {
  const HOURLY_CONFIG: HourlyServiceConfigEntry = {
    config: {
      config_id: "cfg-h",
      hourly_rate: 15000,
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
    },
    userTypeRates: new Map<string, number>(),
  };

  function timeInputs(overrides: {
    serviceConfigMap?: Map<string, typeof HOURLY_CONFIG>;
    timeEntries?: any[];
    plan?: {
      enable_overtime?: boolean;
      overtime_threshold?: number;
      overtime_rate?: number;
    };
  }) {
    return {
      billingPeriod: PERIOD,
      clientContractLine: line({ contract_line_type: "Hourly" }),
      timing: timing(),
      client: CLIENT,
      plan: overrides.plan ?? {},
      serviceConfigMap:
        overrides.serviceConfigMap ?? new Map([["svc-h", HOURLY_CONFIG]]),
      timeEntries: overrides.timeEntries ?? [],
      contractCurrency: "USD",
    };
  }

  function entry(overrides: Record<string, unknown> = {}) {
    return {
      entry_id: "entry-1",
      user_id: "user-1",
      user_type: "technician",
      start_time: new Date("2026-08-05T10:00:00Z"),
      end_time: new Date("2026-08-05T12:00:00Z"),
      service_id: "svc-h",
      service_name: "Remote support",
      tax_rate_id: "tax-1",
      custom_rate: null,
      currency_rate: 15000,
      billable_duration: 120,
      ...overrides,
    };
  }

  it("bills duration times the currency rate", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({ timeEntries: [entry()] }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(1);
    expect(result.charges[0].duration).toBe(2);
    expect(result.charges[0].rate).toBe(15000);
    expect(result.charges[0].total).toBe(30000);
    expect(result.charges[0].tax_amount).toBe(3000);
  });

  it("applies minimum billable time and round-up increments", async () => {
    const config = {
      config: {
        ...HOURLY_CONFIG.config,
        minimum_billable_time: 30,
        round_up_to_nearest: 15,
      },
      userTypeRates: new Map<string, number>(),
    };
    const result = await computeTimeBasedCharges(
      timeInputs({
        serviceConfigMap: new Map([["svc-h", config]]),
        timeEntries: [
          entry({
            // 70 billable minutes -> round up to 75 -> 1.25 hrs
            end_time: new Date("2026-08-05T11:10:00Z"),
            billable_duration: 70,
          }),
        ],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].duration).toBe(1.25);
    expect(result.charges[0].total).toBe(Math.round(1.25 * 15000));
    expect(result.charges[0].workItemSnapshot).toMatchObject({ rateKind: 'uniform', uniformRate: 15000, billedMinutes: 75 });
    expect(result.explanations[0].markers).toContain("rounding_applied");
  });

  it("uses billable minutes, not elapsed start/end time, as the charge quantity", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({
        timeEntries: [
          entry({
            // Elapsed span is 2 hours but only 45 minutes are billable.
            billable_duration: 45,
          }),
        ],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].duration).toBe(0.75);
    expect(result.charges[0].total).toBe(Math.round(0.75 * 15000));
  });

  it("prefers user-type rates over the currency price and entry custom rates over both", async () => {
    const config = {
      config: { ...HOURLY_CONFIG.config },
      userTypeRates: new Map([["technician", 18000]]),
    };
    const byUserType = await computeTimeBasedCharges(
      timeInputs({
        serviceConfigMap: new Map([["svc-h", config]]),
        timeEntries: [entry()],
      }),
      TEN_PERCENT_PORTS,
    );
    expect(byUserType.charges[0].rate).toBe(18000);
    expect(byUserType.charges[0].workItemSnapshot).toMatchObject({ rateKind: 'uniform', uniformRate: 18000 });

    const byCustomRate = await computeTimeBasedCharges(
      timeInputs({
        serviceConfigMap: new Map([["svc-h", config]]),
        timeEntries: [entry({ custom_rate: 20000 })],
      }),
      TEN_PERCENT_PORTS,
    );
    expect(byCustomRate.charges[0].rate).toBe(20000);
    expect(byCustomRate.charges[0].workItemSnapshot).toMatchObject({ rateKind: 'uniform', uniformRate: 20000 });
  });

  it("splits hours over the overtime threshold at the overtime rate", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({
        plan: {
          enable_overtime: true,
          overtime_threshold: 1,
          overtime_rate: 22500,
        },
        timeEntries: [entry()],
      }),
      TEN_PERCENT_PORTS,
    );

    // One entry, two lines: regular hours at the base rate, overtime hours at
    // the overtime rate, so each stored line keeps quantity × rate = amount.
    expect(result.charges).toHaveLength(2);
    expect(result.explanations).toHaveLength(2);
    const [regular, overtime] = result.charges;
    expect(regular).toMatchObject({ timeSegment: 'regular', quantity: 1, rate: 15000, total: 15000 });
    expect(overtime).toMatchObject({ timeSegment: 'overtime', quantity: 1, rate: 22500, total: 22500 });
    expect(regular.entryId).toBe(overtime.entryId);
    expect(regular.total + overtime.total).toBe(Math.round(1 * 15000 + 1 * 22500));
    expect(regular.workItemSnapshot).toMatchObject({ rateKind: 'uniform', uniformRate: 15000, billedMinutes: 60, netAmount: 15000 });
    expect(overtime.workItemSnapshot).toMatchObject({ rateKind: 'uniform', uniformRate: 22500, billedMinutes: 60, netAmount: 22500 });
    expect(result.explanations[0].markers).toContain("overtime");
    expect(result.explanations.map((e) => e.chargeKey)).toEqual([
      expect.stringMatching(/:regular$/),
      expect.stringMatching(/:overtime$/),
    ]);
  });

  it("gives odd overtime minutes their own exact line and keeps the entry total", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({
        plan: {
          enable_overtime: true,
          overtime_threshold: 1,
          overtime_rate: 22500,
        },
        timeEntries: [entry({ billable_duration: 65 })],
      }),
      TEN_PERCENT_PORTS,
    );

    const [regular, overtime] = result.charges;
    expect(regular).toMatchObject({ quantity: 1, rate: 15000, total: 15000 });
    expect(overtime.quantity).toBeCloseTo(5 / 60, 10);
    expect(overtime.rate).toBe(22500);
    expect(overtime.total).toBe(1875);
    expect(regular.total + overtime.total).toBe(Math.round(1 * 15000 + (5 / 60) * 22500));
  });

  it("keeps one line when the overtime rate equals the base rate", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({
        plan: {
          enable_overtime: true,
          overtime_threshold: 1,
          overtime_rate: 15000,
        },
        timeEntries: [entry()],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(1);
    expect(result.charges[0]).toMatchObject({ quantity: 2, rate: 15000, total: 30000 });
    expect(result.charges[0].timeSegment).toBeUndefined();
    expect(result.charges[0].workItemSnapshot).toMatchObject({ rateKind: 'uniform', uniformRate: 15000, netAmount: 30000 });
  });

  it("throws when no rate can be resolved", async () => {
    const noContractRate = { config: { ...HOURLY_CONFIG.config, hourly_rate: null }, userTypeRates: new Map<string, number>() };
    expect(() =>
      computeTimeBasedCharges(
        timeInputs({ serviceConfigMap: new Map([["svc-h", noContractRate]]), timeEntries: [entry({ currency_rate: null })] }),
        TEN_PERCENT_PORTS,
      ),
    ).toThrow(/Missing pricing for time entry/);
  });

  // Guide 09 / T13: billing must use the persisted contract terms — the line's
  // minimum and rounding (what the contract screen shows and edits) and the
  // contract's own hourly rate — not a catalog price added as a workaround.
  describe("persisted contract line terms", () => {
    // Shape of the White Rabbit review contract: the per-service copy says 0/0,
    // the contract line says a 15-minute minimum rounded to 15 minutes, and the
    // contract rate is $100.00/hr with no catalog price at all.
    const contractConfig = (overrides: Record<string, unknown> = {}) => ({
      config: { config_id: "cfg-h", hourly_rate: 10000, minimum_billable_time: 0, round_up_to_nearest: 0, ...overrides },
      userTypeRates: new Map<string, number>(),
    });
    const LINE_TERMS = { minimum_billable_time: 15, round_up_to_nearest: 15 };
    const run = (minutes: number[], options: { config?: ReturnType<typeof contractConfig>; plan?: Record<string, unknown>; currencyRate?: number | null; line?: Record<string, unknown> } = {}) =>
      computeTimeBasedCharges(
        {
          ...timeInputs({
            serviceConfigMap: new Map([["svc-h", options.config ?? contractConfig()]]),
            timeEntries: minutes.map((billable, index) => entry({ entry_id: `e-${index}`, user_type: null, billable_duration: billable, currency_rate: options.currencyRate ?? null })),
          }),
          plan: options.plan ?? LINE_TERMS,
          ...(options.line ? { clientContractLine: line({ contract_line_type: "Hourly", ...options.line }) } : {}),
        },
        NO_TAX_PORTS,
      );

    it("bills an entry below the line minimum at the minimum, at the contract rate", () => {
      const { charges, explanations } = run([1]);
      expect(charges).toHaveLength(1);
      expect(charges[0]).toMatchObject({ quantity: 0.25, rate: 10000, total: 2500 });
      expect(charges[0].workItemSnapshot).toMatchObject({ billedMinutes: 15, rate: 10000, netAmount: 2500 });
      expect(explanations[0].markers).toContain("minimum_applied");
      expect(explanations[0].inputs[0].value).toContain("(contract rate)");
    });

    it("rounds entries up to the line increment", () => {
      const { charges } = run([16, 30, 31, 6]);
      expect(charges.map((charge) => [charge.quantity, charge.total])).toEqual([[0.5, 5000], [0.5, 5000], [0.75, 7500], [0.25, 2500]]);
    });

    it("bills the guide 09 review entries at exactly $425.00 (17 entries of 1, 6 and 15 minutes)", () => {
      const minutes = [...Array(6).fill(1), ...Array(5).fill(6), ...Array(6).fill(15)];
      const { charges } = run(minutes);
      expect(charges).toHaveLength(17);
      expect(charges.every((charge) => charge.quantity === 0.25 && charge.rate === 10000 && charge.total === 2500)).toBe(true);
      expect(charges.reduce((sum, charge) => sum + charge.total, 0)).toBe(42500);
    });

    it("the contract rate wins over the catalog price", () => {
      const { charges } = run([60], { currencyRate: 15000 });
      expect(charges[0]).toMatchObject({ quantity: 1, rate: 10000, total: 10000 });
    });

    it("uses the configured custom rate when the service has no hourly rate, then the catalog price", () => {
      expect(run([60], { config: contractConfig({ hourly_rate: null, custom_rate: 12000 }), currencyRate: 15000 }).charges[0].total).toBe(12000);
      expect(run([60], { config: contractConfig({ hourly_rate: null }), currencyRate: 15000 }).charges[0].total).toBe(15000);
    });

    it("an entry custom rate and a user-type rate still win over the contract rate", () => {
      const byUserType = contractConfig();
      byUserType.userTypeRates.set("contractor", 9000);
      const typed = computeTimeBasedCharges({ ...timeInputs({ serviceConfigMap: new Map([["svc-h", byUserType]]), timeEntries: [entry({ user_type: "contractor", billable_duration: 60 })] }), plan: LINE_TERMS }, NO_TAX_PORTS);
      expect(typed.charges[0].rate).toBe(9000);
      const custom = computeTimeBasedCharges({ ...timeInputs({ serviceConfigMap: new Map([["svc-h", contractConfig()]]), timeEntries: [entry({ custom_rate: 8000, billable_duration: 60 })] }), plan: LINE_TERMS }, NO_TAX_PORTS);
      expect(custom.charges[0].rate).toBe(8000);
    });

    it("applies the per-service terms only when the line carries none", () => {
      const perService = contractConfig({ minimum_billable_time: 30, round_up_to_nearest: 10 });
      expect(run([1], { config: perService, plan: {} }).charges[0]).toMatchObject({ quantity: 0.5, total: 5000 });
      expect(run([1], { config: perService, plan: { minimum_billable_time: null, round_up_to_nearest: null } }).charges[0].total).toBe(5000);
      expect(run([1], { config: perService }).charges[0].total).toBe(2500);
    });

    it("an explicit line 0 means no minimum and no rounding; it does not fall through to the per-service copy", () => {
      const perService = contractConfig({ minimum_billable_time: 30, round_up_to_nearest: 30 });
      const { charges, explanations } = run([1], {
        config: perService,
        plan: { minimum_billable_time: 0, round_up_to_nearest: 0 },
      });
      expect(charges[0]).toMatchObject({ rate: 10000, total: Math.round((1 / 60) * 10000) });
      expect(charges[0].total).toBe(167);
      expect(charges[0].workItemSnapshot).toMatchObject({ billedMinutes: 1 });
      expect(explanations[0].markers).not.toContain("minimum_applied");
    });

    it("a system-managed default line bills raw minutes at the catalog price", () => {
      const { charges } = run([6], { currencyRate: 15000, line: { is_system_managed_default: true } });
      expect(charges[0]).toMatchObject({ quantity: 0.1, rate: 15000, total: 1500 });
    });
  });

  it("freezes a ticket work-item snapshot with billed (rounded) minutes and integer money", async () => {
    const config = {
      config: {
        ...HOURLY_CONFIG.config,
        minimum_billable_time: 30,
        round_up_to_nearest: 15,
      },
      userTypeRates: new Map<string, number>(),
    };
    const result = await computeTimeBasedCharges(
      timeInputs({
        serviceConfigMap: new Map([["svc-h", config]]),
        timeEntries: [
          entry({
            billable_duration: 70, // rounds up to 75
            work_item_id: "ticket-1",
            work_item_type: "ticket",
            ticket_number: "T-20260818-002",
            ticket_title: "Email outage",
            ticket_description: "Mail flow failed for all users.",
            notes: "internal-only troubleshooting notes",
          }),
        ],
      }),
      TEN_PERCENT_PORTS,
    );

    const snapshot = result.charges[0].workItemSnapshot;
    expect(snapshot).toMatchObject({
      version: 2,
      rateKind: 'uniform',
      uniformRate: 15000,
      workItemType: "ticket",
      workItemId: "ticket-1",
      ticketNumber: "T-20260818-002",
      title: "Email outage",
      description: "Mail flow failed for all users.",
      entryDate: "2026-08-05",
      billedMinutes: 75,
      rate: 15000,
      netAmount: Math.round(1.25 * 15000),
      serviceId: "svc-h",
      serviceName: "Remote support",
    });
    // Customer-visibility rule: internal time-entry notes never enter the snapshot.
    expect(JSON.stringify(snapshot)).not.toContain("internal-only");
    // Snapshot is renderer metadata only — the canonical description input is untouched.
    expect(result.charges[0].serviceName).toBe("Remote support");
  });

  it("snapshots project-task time under the task name with no ticket fields", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({
        timeEntries: [
          entry({
            work_item_id: "task-9",
            work_item_type: "project_task",
            project_task_name: "Data sync validation",
            // Loader joins can leave stale ticket columns null for tasks.
            ticket_number: null,
            ticket_title: null,
            ticket_description: null,
          }),
        ],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].workItemSnapshot).toMatchObject({
      workItemType: "project_task",
      workItemId: "task-9",
      ticketNumber: null,
      title: "Data sync validation",
      description: null,
    });
  });

  it("snapshots entries without a known work item as ad_hoc", async () => {
    const result = await computeTimeBasedCharges(
      timeInputs({ timeEntries: [entry()] }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].workItemSnapshot).toMatchObject({
      workItemType: "ad_hoc",
      workItemId: null,
      ticketNumber: null,
      title: null,
      description: null,
      billedMinutes: 120,
      netAmount: 30000,
    });
  });

  it.each([
    { name: "a 24×7 schedule with only disabled rows", is_24x7: true, end_time: "17:00", is_enabled: false, error: null },
    { name: "a malformed working time", is_24x7: false, end_time: "5pm", is_enabled: true, error: /Correct the client timezone or the business-hours schedule/ },
  ])("applies the after-hours schedule guard to $name", ({ is_24x7, end_time, is_enabled, error }) => {
    const config = { ...HOURLY_CONFIG, config: { ...HOURLY_CONFIG.config, enable_after_hours_rate: true, after_hours_multiplier: 2 } };
    const compute = () => computeTimeBasedCharges(
      {
        ...timeInputs({ serviceConfigMap: new Map([["svc-h", config]]), timeEntries: [entry()] }),
        afterHoursSchedule: { timezone: "UTC", is_24x7, entries: [{ day_of_week: 3, start_time: "09:00", end_time, is_enabled }] },
      },
      NO_TAX_PORTS,
    );

    if (error) expect(compute).toThrow(error);
    else expect(compute().charges[0].total).toBe(30000);
  });
});

describe("computeUsageBasedCharges", () => {
  const USAGE_CONFIG: UsageServiceConfigEntry = {
    config: {
      config_id: "cfg-u",
      custom_rate: 250,
      minimum_usage: 0,
      enable_tiered_pricing: false,
    },
    rateTiers: [] as Array<{
      min_quantity: number;
      max_quantity: number | null;
      rate: number;
    }>,
  };

  function usageInputs(
    overrides: {
      serviceConfigMap?: Map<string, UsageServiceConfigEntry>;
      usageRecords?: any[];
      clientContractLine?: IClientContractLine;
    } = {},
  ) {
    return {
      billingPeriod: PERIOD,
      clientContractLine:
        overrides.clientContractLine ?? line({ contract_line_type: "Usage" }),
      timing: timing(),
      client: CLIENT,
      serviceConfigMap:
        overrides.serviceConfigMap ?? new Map([["svc-u", USAGE_CONFIG]]),
      usageRecords: overrides.usageRecords ?? [usageRecord()],
      contractCurrency: "USD",
    };
  }

  function usageRecord(overrides: Record<string, unknown> = {}) {
    return {
      usage_id: "usage-1",
      service_id: "svc-u",
      service_name: "Managed endpoints",
      quantity: 10,
      tax_rate_id: "tax-1",
      currency_rate: 300,
      ...overrides,
    };
  }

  it("prefers the configured custom rate and emits an arithmetic explanation", async () => {
    const result = await computeUsageBasedCharges(
      usageInputs(),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({
      quantity: 10,
      rate: 250,
      total: 2500,
      tax_amount: 250,
    });
    expect(result.explanations[0].steps.at(-1)).toContain("$25.00");
  });

  it("applies minimum usage before flat-rate pricing", async () => {
    const config = {
      ...USAGE_CONFIG,
      config: { ...USAGE_CONFIG.config, minimum_usage: 25 },
    };
    const result = await computeUsageBasedCharges(
      usageInputs({ serviceConfigMap: new Map([["svc-u", config]]) }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].quantity).toBe(25);
    expect(result.charges[0].total).toBe(6250);
    expect(result.explanations[0].markers).toContain("minimum_applied");
  });

  it("prices progressively across configured tiers", async () => {
    const config = {
      config: {
        ...USAGE_CONFIG.config,
        custom_rate: null,
        enable_tiered_pricing: true,
      },
      rateTiers: [
        { min_quantity: 1, max_quantity: 10, rate: 100 },
        { min_quantity: 11, max_quantity: null, rate: 75 },
      ],
    };
    const result = await computeUsageBasedCharges(
      usageInputs({
        serviceConfigMap: new Map([["svc-u", config]]),
        usageRecords: [usageRecord({ quantity: 15, currency_rate: null })],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].total).toBe(1375);
    expect(result.explanations[0].markers).toContain("rate_tier");
    expect(result.explanations[0].steps).toHaveLength(3);
  });

  it("uses currency pricing and ignores authored overrides for a system-managed default line", async () => {
    const result = await computeUsageBasedCharges(
      usageInputs({
        clientContractLine: line({
          contract_line_type: "Usage",
          is_system_managed_default: true,
        }),
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0].rate).toBe(300);
    expect(result.charges[0].total).toBe(3000);
  });

  it("throws when neither a currency rate nor tier pricing can resolve an amount", async () => {
    const config = {
      ...USAGE_CONFIG,
      config: { ...USAGE_CONFIG.config, custom_rate: null },
    };
    expect(() =>
      computeUsageBasedCharges(
        usageInputs({
          serviceConfigMap: new Map([["svc-u", config]]),
          usageRecords: [usageRecord({ currency_rate: null })],
        }),
        TEN_PERCENT_PORTS,
      ),
    ).toThrow(/Missing pricing for usage/);
  });

  // Usage billing is record-driven: only explicit usage records create
  // charges. A period with no record produces nothing here (the engine
  // reports it as missing usage); an explicit zero record is a valid charge.
  it("produces no charges when the period has no usage records", async () => {
    const result = await computeUsageBasedCharges(
      usageInputs({ usageRecords: [] }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(0);
    expect(result.explanations).toHaveLength(0);
  });

  it("bills an explicit zero-usage record as a valid zero-total charge", async () => {
    const result = await computeUsageBasedCharges(
      usageInputs({ usageRecords: [usageRecord({ quantity: 0 })] }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(1);
    expect(result.charges[0]).toMatchObject({ quantity: 0, total: 0 });
    expect(result.explanations[0].markers).not.toContain("minimum_applied");
  });

  it("floors an explicit zero-usage record to the configured minimum", async () => {
    const config = {
      ...USAGE_CONFIG,
      config: { ...USAGE_CONFIG.config, minimum_usage: 5 },
    };
    const result = await computeUsageBasedCharges(
      usageInputs({
        serviceConfigMap: new Map([["svc-u", config]]),
        usageRecords: [usageRecord({ quantity: 0 })],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({ quantity: 5, total: 1250 });
    expect(result.explanations[0].markers).toContain("minimum_applied");
  });

  it("cannot create a minimum charge without a usage record", async () => {
    const config = {
      ...USAGE_CONFIG,
      config: { ...USAGE_CONFIG.config, minimum_usage: 25 },
    };
    const result = await computeUsageBasedCharges(
      usageInputs({
        serviceConfigMap: new Map([["svc-u", config]]),
        usageRecords: [],
      }),
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(0);
  });
});

describe("computeBucketCharges", () => {
  it("settles preserved monthly allowances independently inside a client quarter", () => {
    const result = computeBucketCharges({
      billingPeriod: { startDate: "2026-07-01", endDate: "2026-10-01" },
      clientContractLine: line({ contract_line_type: "Hourly" }),
      client: CLIENT,
      timing: timing({
        servicePeriodRecordId: "period-quarter",
        servicePeriodStart: "2026-07-01", servicePeriodEnd: "2026-09-30",
        servicePeriodStartExclusive: "2026-07-01", servicePeriodEndExclusive: "2026-10-01",
      }),
      config: { config_id: "pool", service_id: "service", service_name: "Hours", total_minutes: 600, overage_rate: 15000 },
      usageRecords: [
        { period_start: "2026-07-01", period_end: "2026-07-31", minutes_used: 300 },
        { period_start: "2026-08-01", period_end: "2026-08-31", minutes_used: 660 },
      ],
      contractCurrency: "USD",
    }, TEN_PERCENT_PORTS);
    // July's unused allowance must not erase August's overage.
    expect(result.charges).toEqual([expect.objectContaining({
      servicePeriodRecordId: "period-quarter", total: 15000,
      servicePeriodStart: "2026-08-01", servicePeriodEnd: "2026-08-31",
    })]);
  });

  it("carries selected period identity and refuses to claim unrelated bucket usage", () => {
    const input = {
      billingPeriod: PERIOD,
      clientContractLine: line({ contract_line_type: "Hourly" }),
      client: CLIENT,
      timing: timing({ servicePeriodRecordId: "period-august" }),
      config: { config_id: "pool", service_id: "service", service_name: "Hours", total_minutes: 600, overage_rate: 15000 },
      usageRecords: [{ period_start: "2026-08-01", period_end: "2026-08-31", minutes_used: 660 }],
      contractCurrency: "USD",
    };
    expect(computeBucketCharges(input, TEN_PERCENT_PORTS).charges).toEqual([
      expect.objectContaining({ servicePeriodRecordId: "period-august", total: 15000 }),
    ]);
    expect(() => computeBucketCharges({
      ...input,
      usageRecords: [{ period_start: "2026-07-01", period_end: "2026-07-31", minutes_used: 660 }],
    }, TEN_PERCENT_PORTS)).toThrow("does not match the selected recurring service period");
    expect(() => computeBucketCharges({
      ...input,
      usageRecords: [{ period_start: "2026-07-01", period_end: "2026-09-01", minutes_used: 660 }],
    }, TEN_PERCENT_PORTS)).toThrow("does not match the selected recurring service period");
  });

  it("threads one-period rollover through a deterministic state chain", () => {
    const first = computeBucketPeriodState({
      includedQuantity: 600,
      consumedQuantity: 360,
      allowRollover: true,
    });
    const second = computeBucketPeriodState({
      includedQuantity: 600,
      consumedQuantity: 900,
      allowRollover: true,
      previousState: first,
    });
    const third = computeBucketPeriodState({
      includedQuantity: 600,
      consumedQuantity: 660,
      allowRollover: true,
      previousState: second,
    });

    expect(first).toMatchObject({ rolledOverQuantity: 0, overageQuantity: 0 });
    expect(second).toMatchObject({
      rolledOverQuantity: 240,
      availableQuantity: 840,
      overageQuantity: 60,
    });
    // Rollover uses unused base allowance only; period two exhausted its base,
    // so period one's carried allowance does not compound into period three.
    expect(third).toMatchObject({
      rolledOverQuantity: 0,
      availableQuantity: 600,
      overageQuantity: 60,
    });
  });

  it("prices time-bucket overage in hours and explains allowance plus rollover", async () => {
    const result = await computeBucketCharges(
      {
        billingPeriod: PERIOD,
        clientContractLine: line({ contract_line_type: "Hourly" }),
        client: CLIENT,
        config: {
          config_id: "cfg-b",
          service_id: "svc-b",
          service_name: "Support bucket",
          tax_rate_id: "tax-1",
          total_minutes: 600,
          overage_rate: 15000,
          allow_rollover: true,
        },
        usageRecords: [
          {
            period_start: "2026-08-01",
            period_end: "2026-08-31",
            minutes_used: 900,
            rolled_over_minutes: 120,
            // Persisted zero must not trigger the old base-only fallback; the
            // shared state derives overage from base + rollover.
            overage_minutes: 0,
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({
      hoursUsed: 15,
      overageHours: 3,
      rate: 15000,
      total: 45000,
      tax_amount: 4500,
    });
    expect(result.explanations[0].markers).toContain("bucket_overage");
    expect(result.explanations[0].steps[0]).toContain("15 − (10 + 2) = 3 hrs");
  });

  it("prices usage buckets in catalog units rather than converting to hours", async () => {
    const result = await computeBucketCharges(
      {
        billingPeriod: PERIOD,
        clientContractLine: line({ contract_line_type: "Usage" }),
        client: CLIENT,
        config: {
          config_id: "cfg-bu",
          service_id: "svc-bu",
          service_name: "Transfer bucket",
          unit_of_measure: "GB",
          billing_method: "usage",
          total_minutes: 1000,
          overage_rate: 20,
        },
        usageRecords: [
          {
            period_start: "2026-08-01",
            period_end: "2026-08-31",
            minutes_used: 1250,
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({
      isUsageBucket: true,
      unitOfMeasure: "GB",
      unitsUsed: 1250,
      includedUnits: 1000,
      overageUnits: 250,
      quantity: 250,
      total: 5000,
    });
  });

  it("emits no charge when allowance and rollover cover consumption", async () => {
    const result = await computeBucketCharges(
      {
        billingPeriod: PERIOD,
        clientContractLine: line({ contract_line_type: "Hourly" }),
        client: CLIENT,
        config: {
          config_id: "cfg-b",
          service_id: "svc-b",
          service_name: "Support bucket",
          total_minutes: 600,
          overage_rate: 15000,
          allow_rollover: true,
        },
        usageRecords: [
          {
            period_start: "2026-08-01",
            period_end: "2026-08-31",
            minutes_used: 700,
            rolled_over_minutes: 120,
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toEqual([]);
    expect(result.states[0]).toMatchObject({
      availableQuantity: 720,
      consumedQuantity: 700,
      overageQuantity: 0,
    });
  });

  it("apportions pool overage per contributing service with largest-remainder rounding and per-service tax metadata", async () => {
    const PER_SERVICE_TAX_PORTS: ChargeComputeTaxPorts = {
      getTaxInfoFromService: (service) =>
        service.service_id === "svc-a"
          ? { taxRegion: "US-TESTA", isTaxable: true }
          : service.service_id === "svc-b"
            ? { taxRegion: "US-TESTB", isTaxable: true }
            : { taxRegion: null, isTaxable: false },
      getLocationTaxRegionCode: () => null,
      getClientDefaultTaxRegionCode: () => null,
      isTaxExemptForProfile: () => false,
      calculateTax: (_clientId, netAmountInCents, _date, regionCode) => ({
        taxRate: regionCode === "US-TESTA" ? 8.25 : 5,
        taxAmount:
          regionCode === "US-TESTA"
            ? Math.round(netAmountInCents * 0.0825)
            : Math.round(netAmountInCents * 0.05),
      }),
    };

    const result = await computeBucketCharges(
      {
        billingPeriod: PERIOD,
        clientContractLine: line({ contract_line_type: "Hourly" }),
        client: CLIENT,
        config: {
          config_id: "cfg-pool",
          service_id: null,
          service_name: "Shared pool",
          total_minutes: 600,
          overage_rate: 15000,
          allow_rollover: false,
        },
        usageRecords: [
          {
            period_start: "2026-08-01",
            period_end: "2026-08-31",
            minutes_used: 721,
          },
        ],
        contractCurrency: "USD",
        serviceContributions: [
          {
            periodStart: "2026-08-01",
            periodEnd: "2026-08-31",
            services: [
              { service_id: "svc-a", service_name: "Service A", tax_rate_id: "tax-a", unit_of_measure: "hour", billing_method: "hourly", weightedMinutes: 480 },
              { service_id: "svc-b", service_name: "Service B", tax_rate_id: "tax-b", unit_of_measure: "hour", billing_method: "hourly", weightedMinutes: 240 },
            ],
          },
        ],
      },
      PER_SERVICE_TAX_PORTS,
    );

    // 721 consumed − 600 included = 121 overage minutes = 121/60 hrs × $150 =
    // $302.50 → the two portions carry the largest-remainder split (201.67 →
    // 201, 100.83 → 100, remainder 1 cent to the largest fraction) and sum
    // exactly to the pool charge.
    expect(result.charges).toHaveLength(2);
    const chargeA = result.charges.find((charge) => charge.serviceId === "svc-a")!;
    const chargeB = result.charges.find((charge) => charge.serviceId === "svc-b")!;
    expect(chargeA.total).toBe(20167);
    expect(chargeB.total).toBe(10083);
    expect(chargeA.total + chargeB.total).toBe(30250);
    expect(chargeA.overageHours + chargeB.overageHours).toBeCloseTo(121 / 60, 10);

    // Per-portion quantities are share-scaled and consistent: hoursUsed sums to
    // the pool's consumed hours, and the invoice-style derivation
    // `hoursUsed − overageHours` is non-negative and sums to the pool's
    // included+rollover hours (so no invoice line claims the full pool).
    expect(chargeA.hoursUsed).toBeCloseTo((721 / 60) * (2 / 3), 10);
    expect(chargeB.hoursUsed).toBeCloseTo((721 / 60) * (1 / 3), 10);
    expect(chargeA.hoursUsed + chargeB.hoursUsed).toBeCloseTo(721 / 60, 10);
    const includedA = chargeA.hoursUsed - chargeA.overageHours;
    const includedB = chargeB.hoursUsed - chargeB.overageHours;
    expect(includedA).toBeGreaterThanOrEqual(0);
    expect(includedB).toBeGreaterThanOrEqual(0);
    expect(includedA).toBeCloseTo((600 / 60) * (2 / 3), 10);
    expect(includedB).toBeCloseTo((600 / 60) * (1 / 3), 10);
    expect(includedA + includedB).toBeCloseTo(600 / 60, 10);

    // The explanation step equation holds for each portion: used − (included +
    // rollover) = overage, all share-scaled.
    for (const explanation of result.explanations) {
      expect(explanation.steps[0]).toMatch(/^[0-9.]+ − \([0-9.]+ \+ [0-9.]+\) = [0-9.]+ (weighted )?hrs overage$/);
    }

    // Pool identity travels on every portion; bucket id never leaks into a
    // service FK.
    for (const charge of result.charges) {
      expect(charge.config_id).toBe("cfg-pool");
      expect(charge.service_catalog_id).not.toBe("cfg-pool");
    }

    // Each portion carries its own service's tax metadata.
    expect(chargeA.tax_region).toBe("US-TESTA");
    expect(chargeA.tax_amount).toBe(Math.round(20167 * 0.0825));
    expect(chargeB.tax_region).toBe("US-TESTB");
    expect(chargeB.tax_amount).toBe(Math.round(10083 * 0.05));
  });

  it("emits a null-service-FK single charge when contribution data is supplied but nothing contributed", async () => {
    const result = await computeBucketCharges(
      {
        billingPeriod: PERIOD,
        clientContractLine: line({ contract_line_type: "Hourly" }),
        client: CLIENT,
        config: {
          config_id: "cfg-pool",
          service_id: null,
          service_name: "Shared pool",
          total_minutes: 600,
          overage_rate: 15000,
          allow_rollover: false,
        },
        usageRecords: [
          {
            period_start: "2026-08-01",
            period_end: "2026-08-31",
            minutes_used: 720,
          },
        ],
        contractCurrency: "USD",
        serviceContributions: [
          {
            periodStart: "2026-08-01",
            periodEnd: "2026-08-31",
            services: [],
          },
        ],
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(1);
    expect(result.charges[0].serviceId).toBeUndefined();
    expect(result.charges[0].service_catalog_id).toBeNull();
    expect(result.charges[0].config_id).toBe("cfg-pool");
    expect(result.charges[0].total).toBe(30000);
  });

  it("apportions usage-bucket units so per-portion unitsUsed/includedUnits/overageUnits are share-scaled and sum to the pool truth", async () => {
    const result = await computeBucketCharges(
      {
        billingPeriod: PERIOD,
        clientContractLine: line({ contract_line_type: "Usage" }),
        client: CLIENT,
        config: {
          config_id: "cfg-pool-u",
          service_id: null,
          service_name: "Shared transfer pool",
          unit_of_measure: "GB",
          billing_method: "usage",
          total_minutes: 1000,
          overage_rate: 20,
          allow_rollover: false,
        },
        usageRecords: [
          {
            period_start: "2026-08-01",
            period_end: "2026-08-31",
            minutes_used: 1250,
          },
        ],
        contractCurrency: "USD",
        serviceContributions: [
          {
            periodStart: "2026-08-01",
            periodEnd: "2026-08-31",
            services: [
              { service_id: "svc-a", service_name: "Service A", unit_of_measure: "GB", billing_method: "usage", weightedMinutes: 750 },
              { service_id: "svc-b", service_name: "Service B", unit_of_measure: "GB", billing_method: "usage", weightedMinutes: 500 },
            ],
          },
        ],
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges).toHaveLength(2);
    const chargeA = result.charges.find((charge) => charge.serviceId === "svc-a")!;
    const chargeB = result.charges.find((charge) => charge.serviceId === "svc-b")!;

    // Share-scaled units: each portion reads as its own slice of the pool.
    expect(chargeA.unitsUsed).toBeCloseTo(1250 * (3 / 5), 10);
    expect(chargeB.unitsUsed).toBeCloseTo(1250 * (2 / 5), 10);
    expect((chargeA.unitsUsed ?? 0) + (chargeB.unitsUsed ?? 0)).toBeCloseTo(1250, 10);

    expect(chargeA.includedUnits).toBeCloseTo(1000 * (3 / 5), 10);
    expect(chargeB.includedUnits).toBeCloseTo(1000 * (2 / 5), 10);
    expect((chargeA.includedUnits ?? 0) + (chargeB.includedUnits ?? 0)).toBeCloseTo(1000, 10);

    expect(chargeA.overageUnits).toBeCloseTo(250 * (3 / 5), 10);
    expect(chargeB.overageUnits).toBeCloseTo(250 * (2 / 5), 10);
    expect((chargeA.overageUnits ?? 0) + (chargeB.overageUnits ?? 0)).toBeCloseTo(250, 10);

    // Invoice-style derivation unitsUsed − overageUnits = includedUnits (no
    // rollover in this pool), non-negative, and sums to the pool's included.
    expect((chargeA.unitsUsed ?? 0) - (chargeA.overageUnits ?? 0)).toBeCloseTo(chargeA.includedUnits ?? 0, 10);
    expect((chargeB.unitsUsed ?? 0) - (chargeB.overageUnits ?? 0)).toBeCloseTo(chargeB.includedUnits ?? 0, 10);

    // Amounts still sum exactly to the pool charge (250 units × $0.20).
    expect(chargeA.total + chargeB.total).toBe(5000);
  });
});

describe("computeRecurringQuantityCharges", () => {
  const service = {
    service_id: "product-1",
    service_name: "Managed Endpoint",
    default_rate: 2900,
    tax_rate_id: "tax-1",
    config_id: "cfg-product-1",
    service_quantity: 7,
    service_line_custom_rate: null,
    configuration_quantity: 2,
    configuration_custom_rate: null,
    price_rate: 3100,
  };

  it("prices recurring products from configuration quantity and currency catalog rate", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line({ contract_line_type: "Fixed" }),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [service],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({
      type: "product",
      quantity: 2,
      rate: 3100,
      total: 6200,
      tax_amount: 620,
    });
    expect(result.explanations[0].inputs).toContainEqual({
      label: "Rate source",
      value: "currency catalog price",
    });
  });

  it("preserves configuration then service override precedence", async () => {
    const configurationOverride = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            configuration_custom_rate: 4500,
            service_line_custom_rate: 4200,
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(configurationOverride.charges[0]).toMatchObject({
      rate: 4500,
      total: 9000,
    });

    const serviceOverride = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            configuration_custom_rate: null,
            service_line_custom_rate: 4200,
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(serviceOverride.charges[0].rate).toBe(4200);
  });

  it("prorates product rate, total, and tax with production rounding", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line({ enable_proration: true }),
        client: CLIENT,
        timing: timing({ coverageRatio: 22 / 31 }),
        chargeType: "product",
        services: [service],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({
      rate: 2200,
      total: 4400,
      tax_amount: 440,
    });
    expect(result.explanations[0].markers).toContain("proration");
  });

  it("emits license period metadata and classification", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "license",
        services: [{ ...service, tax_rate_id: null }],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );

    expect(result.charges[0]).toMatchObject({
      type: "license",
      period_start: "2026-08-01",
      period_end: "2026-08-31",
    });
  });

  it("rejects a legacy default rate without a currency price or override", async () => {
    expect(() =>
      computeRecurringQuantityCharges(
        {
          clientContractLine: line(),
          client: CLIENT,
          timing: timing(),
          chargeType: "product",
          services: [
            {
              ...service,
              price_rate: null,
              configuration_custom_rate: null,
              service_line_custom_rate: null,
            },
          ],
          contractCurrency: "USD",
        },
        TEN_PERCENT_PORTS,
      ),
    ).toThrow(/Missing pricing for product/);
  });

  it("keeps the legacy zero-to-one coercion until a revision is scheduled", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            configuration_quantity: 0,
            configuration_custom_rate: null,
            service_line_custom_rate: null,
            price_rate: 3100,
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(result.charges[0]).toMatchObject({ quantity: 1, total: 3100 });
  });

  it("bills a scheduled revision quantity at an explicit override rate", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            effective_pricing: {
              quantity: 23,
              pricePolicy: "override",
              unitRateCents: 10000,
              revisionId: "rev-1",
              version: 1,
              effectivePeriodStart: "2026-08-01",
            },
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(result.charges[0]).toMatchObject({
      quantity: 23,
      rate: 10000,
      total: 230000,
      tax_amount: 23000,
    });
    expect(result.explanations[0].inputs).toContainEqual({
      label: "Rate source",
      value: "scheduled override",
    });
    expect(result.explanations[0].markers).toContain("scheduled_revision");
  });

  it("honors an explicit zero override as a real free unit price", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            effective_pricing: {
              quantity: 5,
              pricePolicy: "override",
              unitRateCents: 0,
              revisionId: "rev-free",
              version: 1,
              effectivePeriodStart: "2026-08-01",
            },
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(result.charges[0]).toMatchObject({ quantity: 5, rate: 0, total: 0, tax_amount: 0 });
  });

  it("inherits the currency catalog price for a catalog-policy revision", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            effective_pricing: {
              quantity: 4,
              pricePolicy: "catalog",
              unitRateCents: null,
              revisionId: "rev-cat",
              version: 2,
              effectivePeriodStart: "2026-08-01",
            },
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(result.charges[0]).toMatchObject({ quantity: 4, rate: 3100, total: 12400 });
    expect(result.explanations[0].inputs).toContainEqual({
      label: "Rate source",
      value: "scheduled catalog price",
    });
  });

  it("turns a revision quantity zero into a deliberate zero charge with no NaN", async () => {
    const result = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            effective_pricing: {
              quantity: 0,
              pricePolicy: "override",
              unitRateCents: 10000,
              revisionId: "rev-stop",
              version: 1,
              effectivePeriodStart: "2026-08-01",
            },
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(result.charges[0]).toMatchObject({ quantity: 0, total: 0, tax_amount: 0 });
    expect(Number.isNaN(result.charges[0].rate)).toBe(false);
    expect(result.explanations[0].markers).toContain("zero_quantity");
  });

  it("lets a stopped catalog item reach zero without a currency price, but blocks a billable one", async () => {
    const stopped = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: [
          {
            ...service,
            price_rate: null,
            configuration_custom_rate: null,
            service_line_custom_rate: null,
            effective_pricing: {
              quantity: 0,
              pricePolicy: "catalog",
              unitRateCents: null,
              revisionId: "rev-stop-catalog",
              version: 1,
              effectivePeriodStart: "2026-08-01",
            },
          },
        ],
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(stopped.charges[0]).toMatchObject({ quantity: 0, total: 0 });

    expect(() =>
      computeRecurringQuantityCharges(
        {
          clientContractLine: line(),
          client: CLIENT,
          timing: timing(),
          chargeType: "product",
          services: [
            {
              ...service,
              price_rate: null,
              configuration_custom_rate: null,
              service_line_custom_rate: null,
              effective_pricing: {
                quantity: 3,
                pricePolicy: "catalog",
                unitRateCents: null,
                revisionId: "rev-resume-catalog",
                version: 1,
                effectivePeriodStart: "2026-08-01",
              },
            },
          ],
          contractCurrency: "USD",
        },
        TEN_PERCENT_PORTS,
      ),
    ).toThrow(/Missing pricing for product/);
  });

  it("prices the 20/30/2 baseline and the 23-user revision to the plan amounts", async () => {
    const bundle = [
      { service_id: "users", service_name: "Users", config_id: "cfg-users", configuration_quantity: 20, configuration_custom_rate: null, service_line_custom_rate: null, price_rate: 10000, tax_rate_id: null },
      { service_id: "endpoints", service_name: "Endpoints", config_id: "cfg-endpoints", configuration_quantity: 30, configuration_custom_rate: null, service_line_custom_rate: null, price_rate: 5000, tax_rate_id: null },
      { service_id: "locations", service_name: "Locations", config_id: "cfg-locations", configuration_quantity: 2, configuration_custom_rate: null, service_line_custom_rate: null, price_rate: 20000, tax_rate_id: null },
    ];

    const baseline = await computeRecurringQuantityCharges(
      { clientContractLine: line(), client: CLIENT, timing: timing(), chargeType: "product", services: bundle, contractCurrency: "USD" },
      TEN_PERCENT_PORTS,
    );
    expect(baseline.charges.reduce((sum, charge) => sum + charge.total, 0)).toBe(390000);

    const revised = await computeRecurringQuantityCharges(
      {
        clientContractLine: line(),
        client: CLIENT,
        timing: timing(),
        chargeType: "product",
        services: bundle.map((row) =>
          row.service_id === "users"
            ? {
                ...row,
                effective_pricing: {
                  quantity: 23,
                  pricePolicy: "override" as const,
                  unitRateCents: 10000,
                  revisionId: "rev-users",
                  version: 1,
                  effectivePeriodStart: "2026-09-01",
                },
              }
            : row,
        ),
        contractCurrency: "USD",
      },
      TEN_PERCENT_PORTS,
    );
    expect(revised.charges.reduce((sum, charge) => sum + charge.total, 0)).toBe(420000);
  });

  it("feeds effective recurring subtotals through automatic percentage and fixed discounts", async () => {
    const bundle = [
      { service_id: "users", service_name: "Users", config_id: "cfg-users", configuration_quantity: 20, configuration_custom_rate: null, service_line_custom_rate: null, price_rate: 10000, tax_rate_id: null },
      { service_id: "endpoints", service_name: "Endpoints", config_id: "cfg-endpoints", configuration_quantity: 30, configuration_custom_rate: null, service_line_custom_rate: null, price_rate: 5000, tax_rate_id: null },
      { service_id: "locations", service_name: "Locations", config_id: "cfg-locations", configuration_quantity: 2, configuration_custom_rate: null, service_line_custom_rate: null, price_rate: 20000, tax_rate_id: null },
    ];
    const buildBillingResult = async (revised: boolean): Promise<IBillingResult> => {
      const result = await computeRecurringQuantityCharges(
        {
          clientContractLine: line(),
          client: CLIENT,
          timing: timing(),
          chargeType: "product",
          services: revised
            ? bundle.map((row) =>
                row.service_id === "users"
                  ? {
                      ...row,
                      effective_pricing: {
                        quantity: 23,
                        pricePolicy: "override" as const,
                        unitRateCents: 10000,
                        revisionId: "rev-users",
                        version: 1,
                        effectivePeriodStart: "2026-09-01",
                      },
                    }
                  : row,
              )
            : bundle,
          contractCurrency: "USD",
        },
        TEN_PERCENT_PORTS,
      );
      const subtotal = result.charges.reduce((sum, charge) => sum + charge.total, 0);
      return {
        charges: result.charges,
        totalAmount: subtotal,
        discounts: [],
        adjustments: [],
        finalAmount: subtotal,
        currency_code: "USD",
      };
    };

    const finalAfter = (billingResult: IBillingResult, candidate: DiscountComputeCandidate) =>
      computeDiscountsAndAdjustments({
        billingResult,
        billingPeriod: PERIOD,
        discountCandidates: [candidate],
        adjustments: [],
      }).billingResult.finalAmount;

    const baseline = await buildBillingResult(false);
    const revised = await buildBillingResult(true);
    expect(baseline.totalAmount).toBe(390000);
    expect(revised.totalAmount).toBe(420000);

    const tenPercent: DiscountComputeCandidate = {
      discount_id: "pct",
      discount_name: "Ten percent",
      discount_type: "percentage",
      value: 0.1,
      start_date: "2026-01-01",
    };
    const hundredOff: DiscountComputeCandidate = {
      discount_id: "fixed",
      discount_name: "Hundred off",
      discount_type: "fixed",
      value: 10000,
      start_date: "2026-01-01",
    };

    expect(finalAfter(await buildBillingResult(false), tenPercent)).toBe(351000);
    expect(finalAfter(await buildBillingResult(true), tenPercent)).toBe(378000);
    expect(finalAfter(await buildBillingResult(false), hundredOff)).toBe(380000);
    expect(finalAfter(await buildBillingResult(true), hundredOff)).toBe(410000);
  });
});

describe("computeDiscountsAndAdjustments", () => {
  function billingResult(): IBillingResult {
    return {
      charges: [
        {
          type: "fixed",
          client_contract_line_id: "line-a",
          serviceId: "svc-a",
          serviceName: "Managed service",
          quantity: 1,
          rate: 10000,
          total: 10000,
          tax_amount: 0,
          tax_rate: 0,
          servicePeriodStart: "2026-07-01",
          servicePeriodEnd: "2026-07-31",
        },
      ],
      totalAmount: 10000,
      discounts: [],
      adjustments: [],
      finalAmount: 10000,
      currency_code: "USD",
    };
  }

  it("applies percentage then fixed discounts and explicit adjustments in order", () => {
    const result = computeDiscountsAndAdjustments({
      billingResult: billingResult(),
      billingPeriod: PERIOD,
      discountCandidates: [
        {
          discount_id: "pct",
          discount_name: "Ten percent",
          discount_type: "percentage",
          value: 0.1,
          start_date: "2026-01-01",
        },
        {
          discount_id: "fixed",
          discount_name: "Loyalty credit",
          discount_type: "fixed",
          value: 500,
          start_date: "2026-01-01",
        },
      ],
      adjustments: [{ description: "Manual credit", amount: -250 }],
    });

    expect(
      result.billingResult.discounts.map((discount) => discount.amount),
    ).toEqual([1000, 500]);
    expect(result.billingResult.finalAmount).toBe(8250);
    expect(
      result.explanations.map((explanation) => explanation.chargeType),
    ).toEqual(["discount", "discount", "adjustment"]);
  });

  it("evaluates line discounts against canonical service periods and deduplicates links", () => {
    const result = computeDiscountsAndAdjustments({
      billingResult: billingResult(),
      billingPeriod: PERIOD,
      discountCandidates: [
        {
          discount_id: "july",
          discount_name: "July service discount",
          discount_type: "fixed",
          value: 700,
          contract_line_id: "line-a",
          start_date: "2026-07-01",
          end_date: "2026-08-01",
        },
        {
          discount_id: "july",
          discount_name: "July service discount",
          discount_type: "fixed",
          value: 700,
          contract_line_id: "line-a",
          start_date: "2026-07-01",
          end_date: "2026-08-01",
        },
        {
          discount_id: "september",
          discount_name: "Future discount",
          discount_type: "fixed",
          value: 900,
          contract_line_id: "line-a",
          start_date: "2026-09-01",
        },
      ],
      adjustments: [],
    });

    expect(result.billingResult.discounts).toHaveLength(1);
    expect(result.billingResult.discounts[0]).toMatchObject({
      discount_id: "july",
      amount: 700,
    });
    expect(result.billingResult.finalAmount).toBe(9300);
  });
});
