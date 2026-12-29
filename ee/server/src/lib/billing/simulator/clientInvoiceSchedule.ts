import type { Knex } from "knex";
import type { BillingCycleType, ScenarioBillingSchedule } from "@alga-psa/types";
import { tenantDb } from "@alga-psa/db";
import { toISODate, toPlainDate } from "@alga-psa/core";
import {
  getClientBillingCycleAnchor,
  loadClientBillingCycleHistory,
} from "@alga-psa/shared/billingClients/billingSchedule";
import { withBillingCycle } from "@alga-psa/shared/billingClients/billingCycleAnchors";
import {
  getClientLineBillingCycle,
  type LineBillingProfileRefs,
} from "@alga-psa/shared/billingClients/clientCadenceLineFrequency";

/**
 * The invoice schedule a scenario simulates a client on: the client's current
 * cycle and anchor, plus the billed cycle windows (billed recurring service periods, merged with client_billing_cycles)
 * that were billed before any cycle change. Both scenario builders (saved
 * contract snapshot and unsaved draft) resolve cadence here, so a window the
 * client was billed under an older cycle keeps that cycle's boundaries and
 * prepaid-block windows line up with what the engine issued.
 *
 * `profiles` names the billing profiles of the contract (and line) simulated:
 * the profile whose invoice carries it may bill on its own cycle.
 */
export async function loadClientInvoiceSchedule(
  knex: Knex,
  tenant: string,
  clientId: string,
  profiles: LineBillingProfileRefs = {},
): Promise<ScenarioBillingSchedule> {
  const [clientSchedule, billingCycle] = await Promise.all([
    getClientBillingCycleAnchor(knex, tenant, clientId),
    getClientLineBillingCycle(knex, tenant, clientId, profiles),
  ]);
  const schedule = withBillingCycle(clientSchedule, billingCycle as BillingCycleType | null);
  const history = await loadClientBillingCycleHistory(knex, tenant, clientId, schedule.billingCycle);
  return {
    billing_cycle: schedule.billingCycle,
    anchor: {
      day_of_month: schedule.anchor.dayOfMonth,
      month_of_year: schedule.anchor.monthOfYear,
      day_of_week: schedule.anchor.dayOfWeek,
      reference_date: schedule.anchor.referenceDate,
    },
    history: history.map((cycle) => ({
      start_date: toISODate(toPlainDate(cycle.start)),
      end_date: toISODate(toPlainDate(cycle.end)),
    })),
  };
}

/**
 * The schedules of the contract's lines that do not follow `contractSchedule`,
 * by line id: a line can sit on another billing profile than its contract.
 */
export async function loadLineInvoiceSchedules(
  knex: Knex,
  tenant: string,
  clientId: string,
  contractId: string,
  contractProfileId: string | null,
  contractSchedule: ScenarioBillingSchedule,
): Promise<Map<string, ScenarioBillingSchedule>> {
  const lines = (await tenantDb(knex, tenant)
    .table("contract_lines")
    .where({ contract_id: contractId })
    .whereNotNull("billing_profile_id")
    .select("contract_line_id", "billing_profile_id")) as Array<{
    contract_line_id: string;
    billing_profile_id: string;
  }>;
  const byProfile = new Map<string, ScenarioBillingSchedule>();
  for (const lineProfileId of new Set(lines.map((line) => line.billing_profile_id))) {
    byProfile.set(
      lineProfileId,
      await loadClientInvoiceSchedule(knex, tenant, clientId, { lineProfileId, contractProfileId }),
    );
  }
  return new Map(
    lines
      .map((line) => [line.contract_line_id, byProfile.get(line.billing_profile_id)!] as const)
      .filter(([, schedule]) => schedule.billing_cycle !== contractSchedule.billing_cycle),
  );
}
