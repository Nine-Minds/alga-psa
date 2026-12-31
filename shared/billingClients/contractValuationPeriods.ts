import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';
import { dbDateObjectToDateOnly } from './dbDateOnly';
import { getBillingPeriodForDate, normalizeAnchorSettingsForCycle } from './billingCycleAnchors';
import { loadLineCycleOverridesByClient } from './billingProfileCadence';
import {
  generateMonthlyContractCadenceServicePeriods,
  generateQuarterlyContractCadenceServicePeriods,
  generateSemiAnnualContractCadenceServicePeriods,
  generateAnnualContractCadenceServicePeriods,
} from './contractCadenceServicePeriods';

export interface ValuationAssignment {
  clientContractId: string;
  contractId: string;
  clientId?: string;
  startDate?: string;
  endDate?: string | null;
  isActive?: boolean;
}

export const valuationDateOnly = (value: string | Date): string =>
  value instanceof Date ? dbDateObjectToDateOnly(value) : value.slice(0, 10);

// The cadence helpers accept UTC-midnight instants, not local date-only input.
const valuationUtcMidnight = (date: string | Date): string => `${valuationDateOnly(date)}T00:00:00Z`;

export const valuationDay = (asOf: string) => ({
  start: asOf,
  end: Temporal.PlainDate.from(asOf).add({ days: 1 }).toString(),
});

/** Read the service period, independently of the monthly normalization. */
export async function loadContractValuationPeriods(
  conn: Knex | Knex.Transaction,
  tenant: string,
  lines: Array<{ contract_line_id: string; contract_id: string; cadence_owner?: string | null; billing_frequency: string | null; start_date?: string | Date | null; end_date?: string | Date | null }>,
  assignments: ValuationAssignment[],
  asOf: string,
): Promise<{
  servicePeriods: Map<string, { start: string; end: string }>;
  invoicePeriods: Map<string, { start: string; end: string }>;
}> {
  const result = {
    servicePeriods: new Map<string, { start: string; end: string }>(),
    invoicePeriods: new Map<string, { start: string; end: string }>(),
  };
  if (!lines.length) return result;
  const db = tenantDb(conn, tenant);
  // Materialized service coverage is authoritative, including edited and
  // historical periods. These boundaries are already half-open.
  const persisted = await db.table('recurring_service_periods')
    .whereIn('obligation_id', lines.map((line) => line.contract_line_id))
    .where('service_period_start', '<=', asOf)
    .where('service_period_end', '>', asOf)
    .whereNotIn('lifecycle_state', ['superseded', 'archived'])
    .select('obligation_id', 'service_period_start', 'service_period_end');
  const clientIds = [...new Set(assignments.map((row) => row.clientId).filter(Boolean))] as string[];
  const clients = clientIds.length ? await db.table('clients').whereIn('client_id', clientIds)
    .select('client_id', 'billing_cycle') : [];
  const settings = clientIds.length ? await db.table('client_billing_settings').whereIn('client_id', clientIds)
    .select('client_id', 'billing_cycle_anchor_day_of_month', 'billing_cycle_anchor_month_of_year',
      'billing_cycle_anchor_day_of_week', 'billing_cycle_anchor_reference_date') : [];
  const cycles = clientIds.length ? await db.table('client_billing_cycles').whereIn('client_id', clientIds)
    .where('is_active', true).where('period_start_date', '<=', asOf).where('period_end_date', '>', asOf)
    .select('client_id', 'period_start_date', 'period_end_date') : [];
  const cycleOverrides = clientIds.length
    ? await loadLineCycleOverridesByClient(conn, tenant, { clientIds })
    : new Map<string, Map<string, BillingCycleType>>();
  const scheduledPeriod = (clientId: string, cycleOverride?: BillingCycleType) => {
    const setting = settings.find((row) => row.client_id === clientId);
    const frequency = cycleOverride
      ?? (clients.find((row) => row.client_id === clientId)?.billing_cycle ?? 'monthly') as BillingCycleType;
    const anchor = normalizeAnchorSettingsForCycle(frequency, {
      dayOfMonth: setting?.billing_cycle_anchor_day_of_month,
      monthOfYear: setting?.billing_cycle_anchor_month_of_year,
      dayOfWeek: setting?.billing_cycle_anchor_day_of_week,
      referenceDate: setting?.billing_cycle_anchor_reference_date
        ? valuationUtcMidnight(setting.billing_cycle_anchor_reference_date) : null,
    });
    const generated = getBillingPeriodForDate(valuationUtcMidnight(asOf), frequency, anchor);
    return { start: generated.periodStartDate.slice(0, 10), end: generated.periodEndDate.slice(0, 10) };
  };
  for (const clientId of clientIds) {
    // With several cycles a stored window does not say whose it is.
    const cycle = cycleOverrides.has(clientId) ? undefined : cycles.find((row) => row.client_id === clientId);
    if (cycle) {
      result.invoicePeriods.set(clientId, {
        start: valuationDateOnly(cycle.period_start_date), end: valuationDateOnly(cycle.period_end_date),
      });
    } else {
      result.invoicePeriods.set(clientId, scheduledPeriod(clientId));
    }
  }
  const generators = {
    monthly: generateMonthlyContractCadenceServicePeriods,
    quarterly: generateQuarterlyContractCadenceServicePeriods,
    'semi-annually': generateSemiAnnualContractCadenceServicePeriods,
    annually: generateAnnualContractCadenceServicePeriods,
  };
  for (const assignment of assignments) {
    for (const line of lines.filter((row) => row.contract_id === assignment.contractId)) {
      const stored = persisted.find((row) => row.obligation_id === line.contract_line_id);
      let period = stored ? {
        start: valuationDateOnly(stored.service_period_start),
        end: valuationDateOnly(stored.service_period_end),
      } : undefined;
      if (!period && line.cadence_owner === 'contract' && assignment.startDate) {
        const generator = generators[line.billing_frequency as keyof typeof generators];
        const generated = generator?.({
          rangeStart: valuationUtcMidnight(asOf), rangeEnd: valuationUtcMidnight(valuationDay(asOf).end),
          anchorDate: valuationUtcMidnight(assignment.startDate), duePosition: 'advance',
          sourceObligation: { obligationId: line.contract_line_id, chargeFamily: 'fixed' },
        })[0];
        if (generated) period = { start: generated.start.slice(0, 10), end: generated.end.slice(0, 10) };
      }
      if (!period && line.cadence_owner !== 'contract' && assignment.clientId) {
        const cycleOverride = cycleOverrides.get(assignment.clientId)?.get(line.contract_line_id);
        period = cycleOverride
          ? scheduledPeriod(assignment.clientId, cycleOverride)
          : result.invoicePeriods.get(assignment.clientId);
      }
      // Unassigned drafts have no invoice period: use the approved as-of day.
      period ??= valuationDay(asOf);
      // Engine schedule selection sees coverage clipped to assignment/line dates.
      const starts = [period.start, assignment.startDate, line.start_date && valuationDateOnly(line.start_date)].filter(Boolean) as string[];
      const ends = [period.end, assignment.endDate && valuationDay(assignment.endDate).end,
        line.end_date && valuationDateOnly(line.end_date)].filter(Boolean) as string[];
      result.servicePeriods.set(`${assignment.clientContractId}:${line.contract_line_id}`, {
        start: starts.sort().at(-1) ?? period.start, end: ends.sort()[0],
      });
    }
  }
  return result;
}
