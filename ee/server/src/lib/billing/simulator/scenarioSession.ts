import type { ContractScenario } from "@alga-psa/types";
import { hasValidActivityShape } from "./activityShape";

/** One explicitly saved scenario per contract and client context in this tab. */
export function scenarioSessionKey(scenario: ContractScenario, clientContractId: string | null): string {
  const binding = scenario.client_binding;
  return `contract-simulator:${JSON.stringify([
    scenario.contract_id ?? scenario.name,
    clientContractId,
    binding.kind === "client" ? binding.client_id : binding,
    scenario.currency_code,
  ])}`;
}

export function readScenarioSession(json: string, current: ContractScenario): ContractScenario {
  const saved = JSON.parse(json) as ContractScenario;
  if (!saved || saved.contract_id !== current.contract_id ||
    !Array.isArray(saved.lines) || !saved.horizon || !saved.assumptions ||
    !Object.values(saved.assumptions).every(hasValidActivityShape)) {
    throw new Error("Invalid saved contract scenario");
  }
  return saved;
}
