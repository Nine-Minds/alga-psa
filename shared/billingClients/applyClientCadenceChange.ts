import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType, ISO8601String } from '@alga-psa/types';
import {
  normalizeAnchorSettingsForCycle,
  validateAnchorSettingsForCycle,
  type BillingCycleAnchorSettingsInput,
} from './billingCycleAnchors';
import { refreshClientCadenceLineFrequencies } from './clientCadenceLineFrequency';
import { regenerateClientCadenceServicePeriodsForScheduleChange } from './clientCadenceScheduleRegeneration';
import { updateClientBillingSchedule as updateClientBillingScheduleShared } from './billingSchedule';

export type ApplyClientCadenceChangeInput = {
  clientId: string;
  billingCycle: BillingCycleType;
  anchor: BillingCycleAnchorSettingsInput;
  billingHistoryStartDate?: ISO8601String | null;
};

/**
 * The single entry point for any change to a client's billing cadence.
 *
 * A client's cadence lives in three places that must stay consistent, plus the
 * ledger that drives invoicing:
 *   1. clients.billing_cycle           — the scalar materialization/repair reads
 *   2. client_billing_settings anchor  — day-of-week / day-of-month / reference
 *   3. client_billing_cycles windows   — what the due-work gap detector reads
 *   4. recurring_service_periods       — regenerated to match the new cadence
 *   5. contract_lines.billing_frequency — re-labelled on the lines that agreed
 *      with the OLD cycle (see `refreshClientCadenceLineFrequencies`)
 *
 * The shared `updateClientBillingSchedule` owns 1-3 (including history bootstrap
 * and retiring superseded windows); this wrapper adds 4 and 5. Every cadence
 * mutation must go through here. When a write path updated the scalar/windows
 * without re-materializing, the ledger drifted and the invoicing screen stranded
 * the client in an unexplained "repair required" state.
 *
 * A client-cadence line's rate is per CLIENT billing period and does not scale,
 * so a cycle change changes what every such line bills per month. Lines whose
 * stored frequency already disagreed with the client's cycle are left untouched
 * on purpose: see `refreshClientCadenceLineFrequencies`.
 *
 * Billed and invoice-linked periods are preserved: the regeneration only
 * supersedes unbilled rows (see `legacyBilledThroughEnd` in
 * `regenerateClientCadenceServicePeriodsForScheduleChange`).
 *
 * The caller owns the transaction; wrap this in `withTransaction` so the
 * scalar, anchor, windows, and ledger changes commit or roll back together.
 */
export async function applyClientCadenceChange(
  trx: Knex.Transaction,
  tenant: string,
  input: ApplyClientCadenceChangeInput,
): Promise<void> {
  validateAnchorSettingsForCycle(input.billingCycle, input.anchor);
  const normalized = normalizeAnchorSettingsForCycle(input.billingCycle, input.anchor);

  // Read BEFORE the schedule write: the frequency refresh below needs to know
  // which lines agreed with the cycle the client is leaving.
  const previousCycleRow = await tenantDb(trx, tenant).table('clients')
    .where({ client_id: input.clientId })
    .first('billing_cycle') as { billing_cycle?: string | null } | undefined;

  // Scalar + anchor + client_billing_cycles windows (and history bootstrap when
  // a start date is supplied).
  await updateClientBillingScheduleShared(trx, tenant, input);

  // Re-materialize the recurring service period ledger to the new cadence.
  await regenerateClientCadenceServicePeriodsForScheduleChange(trx, {
    tenant,
    clientId: input.clientId,
    billingCycle: input.billingCycle,
    anchor: normalized,
  });

  // Same transaction as the regeneration: a client-cadence line that stated the
  // old cycle now states the new one. Legacy mismatches keep their frequency.
  await refreshClientCadenceLineFrequencies(trx, {
    tenant,
    clientId: input.clientId,
    previousBillingCycle: previousCycleRow?.billing_cycle ?? null,
    nextBillingCycle: input.billingCycle,
  });
}

/**
 * A cycle change from a path that does not author anchor settings (the REST
 * client update, the service-request account mapping): the client's stored
 * anchor is preserved and `applyClientCadenceChange` adapts it to the new
 * cycle. Without this, those paths wrote `clients.billing_cycle` alone and left
 * the cycle windows, the recurring-period ledger and the line frequencies
 * behind.
 */
export async function applyClientBillingCycleChangeWithStoredAnchor(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  billingCycle: BillingCycleType,
): Promise<void> {
  const settings = (await tenantDb(trx, tenant).table('client_billing_settings')
    .where({ client_id: clientId })
    .first(
      'billing_cycle_anchor_day_of_month',
      'billing_cycle_anchor_month_of_year',
      'billing_cycle_anchor_day_of_week',
      'billing_cycle_anchor_reference_date',
    )) as
      | {
          billing_cycle_anchor_day_of_month?: number | null;
          billing_cycle_anchor_month_of_year?: number | null;
          billing_cycle_anchor_day_of_week?: number | null;
          billing_cycle_anchor_reference_date?: string | Date | null;
        }
      | undefined;

  await applyClientCadenceChange(trx, tenant, {
    clientId,
    billingCycle,
    anchor: {
      dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? null,
      monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? null,
      dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? null,
      referenceDate: settings?.billing_cycle_anchor_reference_date
        ? new Date(settings.billing_cycle_anchor_reference_date).toISOString()
        : null,
    },
  });
}
