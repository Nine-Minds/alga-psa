import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { assignmentEndExclusive } from '@alga-psa/shared/billingClients/assignmentEndBoundary';
import { toDateOnly } from '../lib/prepaidBlockDates';

/**
 * An advance invoice may already own a whole cycle but charge only its clipped activity.
 * Preserve that invoice. Give the newly authorized, uncharged tail its own due window,
 * retaining the original cycle as the proration denominator. This applies only to the
 * newly extended term, never to an old billing gap. Both cadence owners use this ledger.
 */
export async function materializeRenewalServicePeriodRemainders(
  trx: Knex.Transaction,
  params: { tenant: string; contractId: string; termStart: string; newEnd: string },
): Promise<void> {
  await lockTenantBilling(trx, params.tenant);
  const db = tenantDb(trx, params.tenant);
  const lines = await db.table('contract_lines').where({ contract_id: params.contractId })
    .select('contract_line_id', 'end_date', 'enable_proration');
  for (const line of lines) {
    // Without proration, the original invoice charged the entire cycle already.
    if (!line.enable_proration) continue;
    const lineEnd = toDateOnly(line.end_date);
    const termEnd = assignmentEndExclusive(params.newEnd)!;
    const coverageEnd = lineEnd && lineEnd < termEnd ? lineEnd : termEnd;
    const billed = await db.table('recurring_service_periods')
      .where({ obligation_id: line.contract_line_id, due_position: 'advance' })
      .whereNotIn('lifecycle_state', ['archived', 'superseded'])
      .andWhere((q) => q.where('lifecycle_state', 'billed').orWhereNotNull('invoice_id'))
      .andWhere('service_period_start', '<', params.termStart)
      .andWhere('service_period_end', '>', params.termStart);
    for (const period of billed) {
      const billedEnd = toDateOnly(period.activity_window_end ?? period.service_period_end)!;
      // User-edited periods and already fully charged cycles are not renewal remainders.
      if (billedEnd > params.termStart || period.provenance_kind === 'user_edited') continue;
      const cycleEnd = toDateOnly(period.service_period_end)!;
      const tailEnd = coverageEnd < cycleEnd ? coverageEnd : cycleEnd;
      if (tailEnd <= params.termStart) continue;
      const periodKey = `renewal-tail:${period.record_id}:${params.termStart}`;
      const exists = await db.table('recurring_service_periods')
        .where({ schedule_key: period.schedule_key, period_key: periodKey }).first('record_id');
      if (exists) continue;
      const now = new Date().toISOString();
      await db.table('recurring_service_periods').insert({
        tenant: params.tenant, record_id: randomUUID(), schedule_key: period.schedule_key,
        period_key: periodKey, revision: 1, obligation_id: line.contract_line_id,
        charge_family: period.charge_family, cadence_owner: period.cadence_owner,
        due_position: 'advance', lifecycle_state: 'generated',
        service_period_start: params.termStart, service_period_end: tailEnd,
        activity_window_start: params.termStart, activity_window_end: tailEnd,
        invoice_window_start: params.termStart, invoice_window_end: tailEnd,
        // A corrective record survives ordinary regeneration of the enclosing billed cycle.
        provenance_kind: 'repair', source_rule_version: 'renewal_unbilled_remainder_v1',
        source_run_key: periodKey,
        timing_metadata: {
          ...period.timing_metadata,
          renewal_proration_start: toDateOnly(period.service_period_start),
          renewal_proration_end: cycleEnd,
        },
        created_at: now, updated_at: now,
      });
    }
  }
}

/** Retire/clip an unbilled tail if a negotiated successor takes over its coverage. */
export async function truncateRenewalServicePeriodRemainders(
  trx: Knex.Transaction, tenant: string, contractId: string, boundary: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const lineIds = await db.table('contract_lines').where({ contract_id: contractId }).pluck('contract_line_id');
  const rows = await db.table('recurring_service_periods')
    .whereIn('obligation_id', lineIds)
    .where({ source_rule_version: 'renewal_unbilled_remainder_v1', lifecycle_state: 'generated' })
    .whereNull('invoice_id').andWhere('service_period_end', '>', boundary);
  for (const row of rows) {
    await db.table('recurring_service_periods').where({ record_id: row.record_id }).update(
      toDateOnly(row.service_period_start)! >= boundary
        ? { lifecycle_state: 'superseded', updated_at: new Date().toISOString() }
        : { service_period_end: boundary, activity_window_end: boundary,
          invoice_window_end: boundary, updated_at: new Date().toISOString() },
    );
  }
}
