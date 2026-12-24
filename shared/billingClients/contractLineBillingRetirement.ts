/**
 * What must stop when a contract line is deactivated: its unbilled service
 * periods and its next scheduled prepaid block. Left in place, the periods stay
 * listed as work ready to invoice and the block is still charged.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from './billingMutationLock';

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
  await db.table('recurring_service_periods')
    .where({ obligation_id: contractLineId })
    .whereNotIn('lifecycle_state', ['archived', 'superseded', 'billed'])
    .update({ lifecycle_state: 'superseded', updated_at: new Date().toISOString() });

  // Config row before issuance rows: the lock order of every block writer, so a
  // concurrent replenishment either finishes first or sees the inactive line.
  await db.table('contract_line_prepaid_blocks')
    .where({ contract_line_id: contractLineId })
    .forUpdate()
    .first('contract_line_id');
  await cancelScheduledIssuances(trx, tenant, contractLineId, CONTRACT_LINE_DEACTIVATED_REASON);
}
