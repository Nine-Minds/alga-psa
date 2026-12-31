import { describe, expect, it } from "vitest";
import type { IClientContractLine } from "@alga-psa/types";
import {
  calculateContractCharge,
  type ResolvedContractChargeObligation,
} from "../src/lib/billing/domain/calculateContractCharge";
import type {
  ChargeComputeTaxContext,
  FixedChargeComputeInputs,
  FixedPlanServiceRow,
} from "../src/lib/billing/compute";

/**
 * A mixed fixed line has bundled members (sharing the line fee) and per-unit
 * members (quantity × unit rate). Every charge must be explained by its own
 * service's math, whatever path produced it.
 */

const TAX_CONTEXT: ChargeComputeTaxContext = {
  getTaxInfoFromService: (service) => ({
    taxRegion: service.tax_rate_id ? "US-TEST" : null,
    isTaxable: Boolean(service.tax_rate_id),
  }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => "US-TEST",
  isTaxExemptForProfile: () => false,
  calculateTax: (_clientId, amount) => ({
    taxRate: 10,
    taxAmount: Math.round(amount * 0.1),
  }),
};

const LINE: IClientContractLine = {
  client_contract_line_id: "ccl-1",
  client_id: "client-a",
  contract_line_id: "cl-1",
  start_date: "2026-01-01",
  end_date: null,
  is_active: true,
  currency_code: "USD",
  contract_line_name: "Managed workplace",
  contract_line_type: "Fixed",
  billing_timing: "arrears",
};

const member = (
  id: string,
  name: string,
  overrides: Partial<FixedPlanServiceRow>,
): FixedPlanServiceRow => ({
  service_id: id,
  service_name: name,
  default_rate: 0,
  tax_rate_id: null,
  config_id: `cfg-${id}`,
  configuration_quantity: 1,
  service_base_rate: null,
  ...overrides,
});

const unit = (id: string, name: string, quantity: number, rate: number) =>
  member(id, name, {
    pricing_basis: "unit",
    configuration_quantity: quantity,
    service_base_rate: rate,
    tax_rate_id: "tax-1",
  });

const DEVICE = member("device", "Device protection", { default_rate: 36_000 });
const BACKUP = member("backup", "Backup", { default_rate: 12_000 });
const SUPPORT = unit("support", "User support", 10, 18_000);
const MAILBOX = unit("mailbox", "Mailbox", 3, 2_500);

interface Scenario {
  services?: FixedPlanServiceRow[];
  customRate?: number | null;
  proration?: boolean;
  coverageRatio?: number;
  duePosition?: "arrears" | "advance";
  endDate?: string | null;
  effectiveCustomRate?: FixedChargeComputeInputs["effectiveCustomRate"];
}

function calculate({
  services = [DEVICE, SUPPORT, BACKUP, MAILBOX],
  customRate = 36_000,
  proration = false,
  coverageRatio = 1,
  duePosition = "arrears",
  endDate = null,
  effectiveCustomRate = null,
}: Scenario = {}) {
  const obligation: Extract<ResolvedContractChargeObligation, { kind: "fixed" }> = {
    executionMode: "simulate",
    kind: "fixed",
    taxContext: TAX_CONTEXT,
    inputs: {
      clientId: "client-a",
      billingPeriod: { startDate: "2026-08-01", endDate: "2026-09-01" },
      clientContractLine: { ...LINE, end_date: endDate },
      timing: {
        duePosition,
        servicePeriodStart: "2026-08-01",
        servicePeriodEnd: "2026-08-31",
        servicePeriodStartExclusive: "2026-08-01",
        servicePeriodEndExclusive: "2026-09-01",
        coverageRatio,
      },
      client: { client_id: "client-a", is_tax_exempt: false },
      contractLineDetails: {
        contract_line_type: "Fixed",
        custom_rate: customRate,
        enable_proration: proration,
      },
      effectiveCustomRate,
      customRateSource: effectiveCustomRate === null ? null : "assignment",
      planServices: services,
      fallbackService: null,
    },
  };
  return calculateContractCharge(obligation);
}

type Result = ReturnType<typeof calculate>;

const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const settlementSteps = (steps: string[]) =>
  steps.filter((step) => step.startsWith("Coverage settlement applied"));

/** What each pairing says about its charge, checked against the charge itself. */
function expectOwnExplanations(result: Result) {
  expect(result.explanations).toHaveLength(result.charges.length);
  result.chargeExplanations.forEach(({ charge, explanation }, index) => {
    expect(explanation).toBe(result.explanations[index]);
    expect(explanation.serviceName).toBe(charge.serviceName);
    expect(explanation.chargeKey).toBe(
      `${"config_id" in charge ? charge.config_id : ""}:${charge.serviceId}`,
    );
  });
}

/** Per-unit math: unit rate, quantity, and the (possibly settled) amount. */
function expectUnitMath(
  result: Result,
  service: FixedPlanServiceRow,
  { settledAt }: { settledAt?: number } = {},
) {
  const pair = result.chargeExplanations.find(
    ({ charge }) => charge.serviceId === service.service_id,
  )!;
  const quantity = Number(service.configuration_quantity);
  const rate = Number(service.service_base_rate);
  const amount = Math.round(quantity * rate * (settledAt ?? 1));
  expect(pair.charge).toMatchObject({
    quantity,
    rate: Math.round(rate * (settledAt ?? 1)),
    total: amount,
  });
  expect(pair.explanation.inputs).toEqual([
    { label: "Unit rate", value: usd(rate) },
    { label: "Quantity", value: String(quantity) },
  ]);
  expect(pair.explanation.steps[0]).toBe(
    `${quantity} × ${usd(rate)} = ${usd(quantity * rate)}`,
  );
  expect(settlementSteps(pair.explanation.steps)).toEqual(
    settledAt === undefined
      ? []
      : [`Coverage settlement applied at ×${settledAt.toFixed(4)} of the period.`],
  );
  expect(pair.explanation.markers).toEqual(
    settledAt === undefined ? [] : ["cadence_settlement"],
  );
}

/** Bundle math: the last allocation step ends on the charge's own amount. */
function expectBundleMath(result: Result, service: FixedPlanServiceRow) {
  const pair = result.chargeExplanations.find(
    ({ charge }) => charge.serviceId === service.service_id,
  )!;
  expect(pair.charge.rate).toBe(pair.charge.total);
  expect(pair.explanation.inputs).toContainEqual({
    label: "Service FMV",
    value: usd(Number(service.default_rate)),
  });
  expect(
    pair.explanation.steps.at(-1)!.endsWith(`= ${usd(pair.charge.total)}`),
  ).toBe(true);
}

const ids = (result: Result) => result.charges.map((charge) => charge.serviceId);

describe("mixed fixed line charge explanations", () => {
  it("explains every charge with its own service, quantity, rate and amount", () => {
    const result = calculate();

    expect(ids(result)).toEqual(["device", "backup", "support", "mailbox"]);
    expect(result.charges.map((charge) => charge.total)).toEqual([
      27_000, 9_000, 180_000, 7_500,
    ]);
    expectOwnExplanations(result);
    expectBundleMath(result, DEVICE);
    expectBundleMath(result, BACKUP);
    expectUnitMath(result, SUPPORT);
    expectUnitMath(result, MAILBOX);
  });

  it("settles per-unit breakdowns once on a prorated line and leaves bundle breakdowns alone", () => {
    const result = calculate({ proration: true, coverageRatio: 0.5 });

    expect(result.charges.map((charge) => charge.total)).toEqual([
      13_500, 4_500, 90_000, 3_750,
    ]);
    expectOwnExplanations(result);
    expectUnitMath(result, SUPPORT, { settledAt: 0.5 });
    expectUnitMath(result, MAILBOX, { settledAt: 0.5 });
    for (const service of [DEVICE, BACKUP]) {
      expectBundleMath(result, service);
    }
    for (const { explanation } of result.chargeExplanations.slice(0, 2)) {
      expect(settlementSteps(explanation.steps)).toEqual([]);
      expect(explanation.markers).toEqual(["proration", "fmv_allocation"]);
    }
  });

  it.each([false, true])(
    "settles an advance line terminating mid-period (proration %s)",
    (proration) => {
      const result = calculate({
        proration,
        coverageRatio: 0.5,
        duePosition: "advance",
        endDate: "2026-08-15",
      });

      expectOwnExplanations(result);
      expectUnitMath(result, SUPPORT, { settledAt: 0.5 });
      expectUnitMath(result, MAILBOX, { settledAt: 0.5 });
      for (const { explanation } of result.chargeExplanations.slice(0, 2)) {
        // Prorated bundle amounts already include coverage; unprorated ones are settled here.
        expect(settlementSteps(explanation.steps)).toHaveLength(proration ? 0 : 1);
        expect(
          explanation.markers.filter((marker) => marker === "cadence_settlement"),
        ).toHaveLength(proration ? 0 : 1);
      }
    },
  );

  it.each([
    [
      "the bundle has no rate",
      { customRate: null, services: [SUPPORT, member("free", "Unpriced", {}), MAILBOX] },
      true,
    ],
    ["the custom rate is not a number", { effectiveCustomRate: "not-a-number" }, true],
    [
      "the bundle has nothing to allocate",
      { customRate: 0, services: [SUPPORT, member("free", "Unpriced", {}), MAILBOX] },
      false,
    ],
  ] satisfies Array<[string, Scenario, boolean]>)(
    "keeps per-unit explanations when %s",
    (_case, scenario, blocked) => {
      for (const coverageRatio of [1, 0.5]) {
        const settledAt = coverageRatio < 1 ? coverageRatio : undefined;
        const result = calculate({ ...scenario, coverageRatio, proration: coverageRatio < 1 });

        expect(ids(result)).toEqual(["support", "mailbox"]);
        expect(Boolean(result.blockers)).toBe(blocked);
        expectOwnExplanations(result);
        expectUnitMath(result, SUPPORT, { settledAt });
        expectUnitMath(result, MAILBOX, { settledAt });
      }
    },
  );

  it("drops the explanation of a charge that settles to zero along with the charge", () => {
    const penny = unit("penny", "Penny service", 1, 1);
    const result = calculate({
      services: [penny, DEVICE, SUPPORT],
      proration: true,
      coverageRatio: 0.25,
    });

    expect(ids(result)).toEqual(["device", "support"]);
    expectOwnExplanations(result);
    expectUnitMath(result, SUPPORT, { settledAt: 0.25 });
  });

  it("pairs members sharing a configuration and service when one settles to zero", () => {
    const small = unit("twin", "Twin", 1, 1);
    const large = unit("twin", "Twin", 4, 1_000);
    const result = calculate({
      services: [small, DEVICE, large],
      proration: true,
      coverageRatio: 0.25,
    });

    expect(ids(result)).toEqual(["device", "twin"]);
    expectOwnExplanations(result);
    expectUnitMath(result, large, { settledAt: 0.25 });
  });
});
