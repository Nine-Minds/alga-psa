/**
 * "The schedule is in force here and changed nothing" — said out loud.
 *
 * A pricing schedule REPLACES a fixed line's fee; it cannot create one. A line
 * that holds only products, a line priced per unit (seats) and a line with no
 * service at all therefore bill exactly the same with or without a schedule:
 * `computeFixedCharges` resolves no plan-level base rate for the schedule to
 * override, so no charge carries the scheduled rate. On screen that is
 * indistinguishable from the simulator ignoring the schedule, which is how it
 * was read — twice — on a contract whose only fixed line held one product.
 *
 * So for every simulated period in which a schedule is selected (by the shared
 * `selectActivePricingSchedule` rule, scope and all) and no charge used it,
 * one note names the rate and why nothing moved.
 */
import type {
  ContractScenario,
  SimulationDiagnostic,
} from "@alga-psa/types";
import type { ContractBillingCalculationResult } from "@alga-psa/billing/lib/billing/domain";
import type { SimulationCalculationPeriodInput } from "./loadSimulationCalculationInput";

/** The marker `computeFixedCharges` puts on a charge priced off a schedule. */
const SCHEDULE_USED_MARKER = "pricing_schedule_override";

type InertReason = "noFixedFee" | "noService";

const MESSAGE_KEY: Record<InertReason, string> = {
  noFixedFee: "contractSimulator.diagnostics.scheduleWithoutFixedFee",
  noService: "contractSimulator.diagnostics.scheduleWithoutService",
};

const MESSAGE_TEMPLATE: Record<InertReason, (rate: string, period: string, line: string) => string> = {
  noFixedFee: (rate, period, line) =>
    `${period}: the scheduled ${rate} rate changed nothing on ${line}. A pricing schedule replaces a fixed fee, and this line has none to replace — its services bill per unit or are products priced individually.`,
  noService: (rate, period, line) =>
    `${period}: the scheduled ${rate} rate changed nothing on ${line}. The line has no service to bill the fee on, so nothing is invoiced at that rate.`,
};

/**
 * Notes for the schedules that were in force for `period` and priced no charge.
 * One per line and reason; a schedule that did price a charge says nothing.
 */
export function inertPricingScheduleNotes(params: {
  scenario: ContractScenario;
  period: SimulationCalculationPeriodInput;
  calculation: ContractBillingCalculationResult;
  currencyCode: string;
}): SimulationDiagnostic[] {
  const { scenario, period, calculation, currencyCode } = params;
  const periodLabel = `${period.window.startDate} – ${period.window.endDateExclusive}`;
  const notes: SimulationDiagnostic[] = [];
  const seen = new Set<string>();

  for (const obligation of period.obligations) {
    const facts = obligation.facts;
    if (facts.kind !== "fixed") continue;
    // `customRateSource` is the shared resolver's answer for THIS line and
    // THIS service period: a schedule was selected, with its scope honored.
    if (facts.customRateSource !== "pricing_schedule") continue;
    const rateCents = Number(facts.effectiveCustomRate);
    if (!Number.isFinite(rateCents)) continue;

    const lineKey = obligation.contractLineId ?? facts.line.contractLineId ?? null;
    const usedTheSchedule = calculation.lines.some(
      (line) =>
        line.contractLineId === lineKey &&
        (line.markers ?? []).includes(SCHEDULE_USED_MARKER),
    );
    if (usedTheSchedule) continue;

    const scenarioLine = scenario.lines.find((line) => line.key === lineKey);
    const reason = inertReason(facts, scenarioLine);
    if (!reason) continue;

    const dedupeKey = `${lineKey}:${reason}:${rateCents}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const lineName =
      scenarioLine?.contract_line_name ??
      facts.line.contractLineName ??
      "this line";
    const rate = `${rateCents / 100} ${currencyCode}`;
    notes.push({
      severity: "info",
      message: MESSAGE_TEMPLATE[reason](rate, periodLabel, lineName),
      message_key: MESSAGE_KEY[reason],
      message_params: { rateCents, currencyCode, periodStart: period.window.startDate, periodEnd: period.window.endDateExclusive, line: lineName },
      ...(lineKey ? { line_key: lineKey } : {}),
      ...(scenarioLine ? { line_name: scenarioLine.contract_line_name } : {}),
    });
  }

  return notes;
}

/**
 * Why the scheduled rate could not reach a charge, or null when the line had a
 * billable fixed fee (then the rate is in the charge, or it equals the rate
 * already billed, and there is nothing to explain).
 */
function inertReason(
  facts: Extract<
    SimulationCalculationPeriodInput["obligations"][number]["facts"],
    { kind: "fixed" }
  >,
  scenarioLine: ContractScenario["lines"][number] | undefined,
): InertReason | null {
  // `facts.services` are the line's non-product fixed members (what the engine
  // allocates a fixed fee across). A bundle member among them means a fee was
  // billable and the schedule was simply not the winning rate.
  const hasBundleMember = facts.services.some(
    (service) => service.pricingBasis !== "unit",
  );
  if (hasBundleMember) return null;
  // No service at all on the line: the engine has nothing to attach the fee to
  // (`noServicesBlocker`). Otherwise the services exist but are products or
  // per-unit seats, which bill outside the fixed fee.
  const lineServiceCount = scenarioLine?.services.length ?? facts.services.length;
  return lineServiceCount === 0 ? "noService" : "noFixedFee";
}
