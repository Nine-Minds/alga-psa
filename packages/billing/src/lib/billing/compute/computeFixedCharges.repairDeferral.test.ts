import { describe, expect, it } from "vitest";
import type { IClientContractLine } from "@alga-psa/types";
import {
  FIXED_LINE_NO_SERVICES,
  FIXED_LINE_RATE_UNRESOLVED,
  FIXED_LINE_REPAIR_NOT_IN_EFFECT,
  computeFixedCharges,
  type FixedChargeComputeInputs,
} from "./computeFixedCharges";
import type { ChargeComputeTaxPorts } from "./types";

/**
 * A Fixed line whose only service settings were created by the contract line
 * service repair is skipped, not refused, for a period before the repair
 * starts. The loader decides (`fixedLineRepairDeferral`) and hands the day in.
 * Genuine missing settings still refuse.
 */
const NO_TAX: ChargeComputeTaxPorts = {
  getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => null,
  isTaxExemptForProfile: () => false,
  calculateTax: () => ({ taxRate: 0, taxAmount: 0 }),
};

const line = (): IClientContractLine => ({
  client_contract_line_id: "ccl-1",
  client_id: "client-1",
  contract_line_id: "cl-1",
  start_date: "2026-01-01",
  end_date: null,
  is_active: true,
  currency_code: "USD",
  contract_line_name: "Essentials",
  contract_line_type: "Fixed",
  billing_timing: "arrears",
});

const inputs = (overrides: Partial<FixedChargeComputeInputs> = {}): FixedChargeComputeInputs => ({
  clientId: "client-1",
  billingPeriod: { startDate: "2026-08-01", endDate: "2026-09-01" },
  clientContractLine: line(),
  timing: {
    duePosition: "arrears",
    servicePeriodStart: "2026-08-01",
    servicePeriodEnd: "2026-08-31",
    servicePeriodStartExclusive: "2026-08-01",
    servicePeriodEndExclusive: "2026-09-01",
    coverageRatio: 1,
  },
  client: { client_id: "client-1", is_tax_exempt: false },
  contractLineDetails: { contract_line_type: "Fixed", custom_rate: 10000 },
  effectiveCustomRate: null,
  customRateSource: null,
  planServices: [],
  fallbackService: null,
  ...overrides,
});

describe("computeFixedCharges — repaired settings that start later", () => {
  it("skips the fee with a visible reason instead of refusing", () => {
    const result = computeFixedCharges(inputs({ repairDeferredFrom: "2026-09-01" }), NO_TAX);
    expect(result.charges).toEqual([]);
    expect(result.blockers).toBeUndefined();
    expect(result.skips).toEqual([
      expect.objectContaining({
        code: FIXED_LINE_REPAIR_NOT_IN_EFFECT,
        contractLineId: "cl-1",
        contractLineName: "Essentials",
        effectiveFrom: "2026-09-01",
      }),
    ]);
  });

  it("skips even when the line has no rate at all, because the settings are why it is not billable", () => {
    const result = computeFixedCharges(
      inputs({ repairDeferredFrom: "2026-09-01", contractLineDetails: { contract_line_type: "Fixed", custom_rate: null } }),
      NO_TAX,
    );
    expect(result.blockers).toBeUndefined();
    expect(result.skips).toHaveLength(1);
  });

  it("still refuses genuine missing settings (no deferral)", () => {
    const missingService = computeFixedCharges(inputs(), NO_TAX);
    expect(missingService.skips).toBeUndefined();
    expect(missingService.blockers?.map((blocker) => blocker.code)).toEqual([FIXED_LINE_NO_SERVICES]);
    const missingRate = computeFixedCharges(
      inputs({ contractLineDetails: { contract_line_type: "Fixed", custom_rate: null } }),
      NO_TAX,
    );
    expect(missingRate.skips).toBeUndefined();
    expect(missingRate.blockers?.map((blocker) => blocker.code)).toEqual([FIXED_LINE_RATE_UNRESOLVED]);
  });

  it("bills normally when the line has a service, whatever the deferral says", () => {
    const result = computeFixedCharges(
      inputs({
        repairDeferredFrom: "2026-09-01",
        planServices: [
          { service_id: "a", service_name: "A", default_rate: 0, tax_rate_id: null, config_id: "cfg-a", configuration_quantity: 1, service_base_rate: null },
        ],
      }),
      NO_TAX,
    );
    expect(result.skips).toBeUndefined();
    expect(result.charges.map((charge) => charge.total)).toEqual([10000]);
  });
});
