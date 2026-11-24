/**
 * Simulation orchestration is deliberately narrow: resolve facts, invoke the
 * shared domain once per document, and map its canonical result for display.
 * It contains no charge-family dispatch, pricing, or production-record shape.
 */
import type { Knex } from "knex";
import {
  blockedSimulationResult,
  simulationRefusalToDiagnostic,
  type ContractSimulationResult,
  type SimulationDiagnostic,
} from "@alga-psa/types";
import { calculateContractBilling } from "@alga-psa/billing/lib/billing/domain";
import {
  buildSimulatedPeriod,
  loadSimulationCalculationInput,
} from "./loadSimulationCalculationInput";
import { inertPricingScheduleNotes } from "./inertPricingScheduleNotes";
import { asSimulationRefusal } from "./simulationRefusal";

/**
 * Prices a scenario. When the simulator refuses (a coded refusal raised while
 * loading or resolving charges), the result carries a blocking diagnostic and
 * no periods instead of throwing: a throw out of a server action reaches the
 * user as an unreadable minified error in production.
 */
export async function simulateContractScenario(
  knex: Knex,
  tenant: string,
  scenario: Parameters<typeof loadSimulationCalculationInput>[2],
): Promise<ContractSimulationResult> {
  try {
    return await priceContractScenario(knex, tenant, scenario);
  } catch (error) {
    const refusal = asSimulationRefusal(error);
    if (!refusal) throw error;
    return blockedSimulationResult(scenario, [
      simulationRefusalToDiagnostic(refusal),
    ]);
  }
}

async function priceContractScenario(
  knex: Knex,
  tenant: string,
  scenario: Parameters<typeof loadSimulationCalculationInput>[2],
): Promise<ContractSimulationResult> {
  const input = await loadSimulationCalculationInput(knex, tenant, scenario);
  const scheduleNotes: SimulationDiagnostic[] = [];
  const periods = input.periods.map((period) => {
    const calculation = calculateContractBilling({
      schemaVersion: 1,
      execution: {
        mode: "simulate",
        tenantId: input.tenant,
        calculationId: `${input.scenario.scenario_id}:${period.window.index}`,
        asOf: `${period.window.startDate}T00:00:00Z`,
      },
      document: {
        clientId:
          input.scenario.client_binding.kind === "client"
            ? input.scenario.client_binding.client_id
            : "simulated-client",
        currencyCode: input.currencyCode,
        invoiceWindow: {
          start: period.window.startDate,
          endExclusive: period.window.endDateExclusive,
        },
      },
      obligations: period.obligations,
      taxContexts: period.taxContexts,
      discountsAndAdjustments: {
        billingPeriod: {
          tenant: input.tenant,
          startDate: period.window.startDate,
          endDate: period.window.endDateExclusive,
        },
        discountCandidates: (input.scenario.discounts ?? []).flatMap(
          (discount) =>
            (discount.contract_line_keys.length
              ? discount.contract_line_keys
              : [null]
            ).map((contractLineId) => ({
              discount_id: discount.discount_id,
              discount_name: discount.discount_name,
              discount_type: discount.discount_type,
              value: discount.value,
              start_date: discount.start_date,
              end_date: discount.end_date,
              contract_line_id: contractLineId,
              tenant: input.tenant,
            })),
        ),
        adjustments: (input.scenario.adjustments ?? []).filter(
          (adjustment) =>
            adjustment.period_index == null ||
            adjustment.period_index === period.window.index,
        ),
      },
    });
    const simulated = buildSimulatedPeriod(
      period,
      input.scenario,
      input.contractEndDate,
      input.invoiceParties,
      calculation,
    );
    // A schedule in force that priced nothing is reported, not left silent.
    scheduleNotes.push(
      ...inertPricingScheduleNotes({
        scenario: input.scenario,
        period,
        calculation,
        currencyCode: input.currencyCode,
        periodLabel: simulated.label,
      }),
    );
    return simulated;
  });
  return {
    scenario_id: input.scenario.scenario_id,
    currency_code: input.currencyCode,
    horizon: input.scenario.horizon,
    periods,
    diagnostics: [...input.diagnostics, ...scheduleNotes],
  };
}
