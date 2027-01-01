import type { ContractScenario } from "@alga-psa/types";
import { assumptionKey } from "./syntheticActivity";

/**
 * The current contract under the scenario's assumed activity: contract terms
 * from `pristine`, horizon and activity from `scenario`, so a comparison shows
 * what the changed terms do to the same work. Only services the current
 * contract has take the scenario's activity. Neither input is modified.
 */
export function buildBaselineScenario(
  pristine: ContractScenario,
  scenario: ContractScenario,
): ContractScenario {
  const baseline = structuredClone(pristine);
  baseline.horizon = { ...scenario.horizon };
  for (const line of baseline.lines) {
    for (const service of line.services) {
      const key = assumptionKey(line.key, service.service_id);
      const assumed = scenario.assumptions[key];
      if (assumed) baseline.assumptions[key] = structuredClone(assumed);
    }
  }
  return baseline;
}
