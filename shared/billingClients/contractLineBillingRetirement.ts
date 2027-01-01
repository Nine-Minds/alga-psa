/**
 * What must stop when a contract line is deactivated: its unbilled service
 * periods and its next scheduled prepaid block. Left in place, the periods stay
 * listed as work ready to invoice and the block is still charged.
 *
 * And what comes back when it is activated again: every period the line was on
 * for at least a part of. The fee of a period that began and ended while the line was
 * off is not owed: the period is marked `skipped`, which every later schedule rebuild
 * respects. Hourly and usage periods have no fee and all come back.
 */
import type { Knex } from 'knex';
import { holdPastEndedContractPeriods } from './endedContractHold';
import { tenantDb } from '@alga-psa/db';
import type { RepairRecurringServicePeriodReasonCode } from '@alga-psa/types';
import { lockTenantBilling } from './billingMutationLock';
import { FEELESS_CHARGE_FAMILIES, finishedUnbilledPeriods, toDateOnly } from './contractLineDeactivationGuard';
import { whereLiveRecurringContractLine } from './liveClientCadenceRecurringLine';

/** `cancel_reason` that lets a reactivated line take its scheduled block back. */
export const CONTRACT_LINE_DEACTIVATED_REASON = 'Contract line deactivated';

export async function cancelScheduledIssuances(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  reason: string,
  options: { onlyDueAfter?: string } = {},
): Promise<number> {
  const now = new Date().toISOString();
  const apply = (kinds: 'expiry' | 'other') => {
    const q = tenantDb(trx, tenant).table('contract_line_block_issuances')
      .where({ contract_line_id: contractLineId, status: 'scheduled' });
    if (kinds === 'expiry') q.where({ trigger_kind: 'expiry' });
    else q.whereNot({ trigger_kind: 'expiry' });
    if (options.onlyDueAfter) q.where('due_date', '>', options.onlyDueAfter);
    return q.update({
      status: kinds === 'expiry' ? 'superseded' : 'cancelled',
      cancel_reason: reason,
      updated_at: now,
    });
  };
  return (await apply('expiry')) + (await apply('other'));
}

/**
 * Appended to `source_run_key` of a cancelled period as `<mark><date>:<state>`: the day
 * the line went off and what the period was, so that activation can put it back.
 */
const LINE_OFF_MARK = '|line-off:';

/** Marks periods nobody will invoice, for a reason the schedule screen shows. */
const skipped = (reason: RepairRecurringServicePeriodReasonCode) => ({
  lifecycle_state: 'skipped', provenance_kind: 'repair', reason_code: reason, updated_at: new Date().toISOString(),
});

const today = (): string => new Date().toISOString().slice(0, 10);

/** Cancels every unbilled service period of a line that is off since `offSince`. */
export async function retireContractLineServicePeriods(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  offSince: string = today(),
): Promise<void> {
  const unbilled = tenantDb(trx, tenant).table('recurring_service_periods')
    .where({ obligation_id: contractLineId })
    .whereNotIn('lifecycle_state', ['archived', 'superseded', 'billed']);
  // Only a real retirement is a billing mutation.
  if (!(await unbilled.clone().first('record_id'))) return;
  await lockTenantBilling(trx, tenant);
  await unbilled.update({
    lifecycle_state: 'superseded',
    source_run_key: trx.raw("coalesce(source_run_key, '') || ?::text || lifecycle_state", [`${LINE_OFF_MARK}${offSince}:`]),
    updated_at: new Date().toISOString(),
  });
}

/**
 * Lines switched off before their periods were cancelled with them still have those
 * periods, and nothing says since when they are off. The last change of the line is the
 * latest day that can be, so call this before writing to a line: a period that began on
 * or after that day is not owed. No effect on an active line.
 */
export async function retirePeriodsOfInactiveLine(
  trx: Knex.Transaction,
  tenant: string,
  line: { contract_line_id?: string; is_active?: boolean | null; updated_at?: Date | string | null },
): Promise<void> {
  if (line.is_active !== false) return;
  const lastChange = line.updated_at ? new Date(line.updated_at).toISOString().slice(0, 10) : today();
  await retireContractLineServicePeriods(trx, tenant, line.contract_line_id!, lastChange < today() ? lastChange : today());
}

/**
 * Puts back the cancelled periods an active line owes, whatever its contract was
 * invoiced through meanwhile. Returns the day the line went off, for
 * `skipPeriodsWhileLineWasOff`, or null when no deactivation is left to undo.
 */
export async function restoreContractLineServicePeriods(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<string | null> {
  const db = tenantDb(trx, tenant);
  const periods = () => db.table('recurring_service_periods').where({ obligation_id: contractLineId });
  const cancelled: Array<{
    record_id: string; schedule_key: string; source_run_key: string; charge_family: string;
    service_period_start: Date | string; service_period_end: Date | string;
  }> = await periods()
    .where({ lifecycle_state: 'superseded' })
    .where('source_run_key', 'like', `%${LINE_OFF_MARK}%`)
    .select('record_id', 'schedule_key', 'source_run_key', 'charge_family', 'service_period_start', 'service_period_end');
  if (cancelled.length === 0) return null;

  // On an inactive contract the line is still off; activating the contract gets here again.
  const live = db.table('contract_lines as cl');
  db.tenantJoin(live, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(live, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id');
  whereLiveRecurringContractLine(live, { excludeSystemManagedDefault: true });
  if (!(await live.where('cl.contract_line_id', contractLineId).first('cl.contract_line_id'))) return null;

  await lockTenantBilling(trx, tenant);
  const current = await periods()
    .whereNotIn('lifecycle_state', ['superseded', 'archived'])
    .select('schedule_key', 'service_period_start', 'service_period_end');
  const rows = cancelled.map((row) => {
    const at = row.source_run_key.lastIndexOf(LINE_OFF_MARK);
    const [offSince, state] = row.source_run_key.slice(at + LINE_OFF_MARK.length).split(':');
    return {
      ...row, offSince, state, runKey: row.source_run_key.slice(0, at) || null,
      start: toDateOnly(row.service_period_start), end: toDateOnly(row.service_period_end),
    };
  });
  const offSince = rows.map((row) => row.offSince).sort()[0];

  const revived: string[] = [];
  for (const row of rows) {
    const owed = row.start < offSince || row.end > today() || FEELESS_CHARGE_FAMILIES.includes(row.charge_family);
    const replaced = current.some((period: any) => period.schedule_key === row.schedule_key
      && toDateOnly(period.service_period_start) < row.end && toDateOnly(period.service_period_end) > row.start);
    if (owed && !replaced) revived.push(row.record_id);
    await periods().where({ record_id: row.record_id }).update({
      source_run_key: row.runKey,
      ...(owed && !replaced ? { lifecycle_state: row.state, updated_at: new Date().toISOString() } : {}),
    });
  }
  await holdPastEndedContractPeriods(trx, tenant, revived);
  return offSince;
}

/** Call once the schedule of a restored line is rebuilt: the rebuild knows nothing of the time it was off. */
export async function skipPeriodsWhileLineWasOff(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  offSince: string,
): Promise<void> {
  await tenantDb(trx, tenant).table('recurring_service_periods')
    .where({ obligation_id: contractLineId, lifecycle_state: 'generated' })
    .whereNotIn('charge_family', FEELESS_CHARGE_FAMILIES)
    .where('service_period_start', '>=', offSince)
    .where('service_period_end', '<=', today())
    .update(skipped('contract_line_inactive'));
}

/** Gives up the fees of finished, uninvoiced periods for good: activating the line does not bring them back. */
export async function discardFinishedUnbilledPeriods(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<void> {
  await finishedUnbilledPeriods(trx, tenant, contractLineId, today())
    .update(skipped('contract_line_fee_discarded'));
}

/**
 * Call after writing `is_active = false`, in the same transaction. Billed
 * periods and issued blocks are history and stay.
 */
export async function retireContractLineBilling(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<void> {
  await lockTenantBilling(trx, tenant);
  const db = tenantDb(trx, tenant);
  await retireContractLineServicePeriods(trx, tenant, contractLineId);

  // Config row before issuance rows: the lock order of every block writer, so a
  // concurrent replenishment either finishes first or sees the inactive line.
  await db.table('contract_line_prepaid_blocks')
    .where({ contract_line_id: contractLineId })
    .forUpdate()
    .first('contract_line_id');
  await cancelScheduledIssuances(trx, tenant, contractLineId, CONTRACT_LINE_DEACTIVATED_REASON);
}
