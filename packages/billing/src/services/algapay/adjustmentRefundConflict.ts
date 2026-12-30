import { algapayTables, type AlgapayAdjustmentRow } from '@alga-psa/db';
import type { Knex } from 'knex';

export const CONTRADICTORY_REFUND = 'refund_contradictory_success';

export async function hasContradictoryRefund(
  trx: Knex.Transaction, tenant: string,
  adjustment: Pick<AlgapayAdjustmentRow, 'connection_id' | 'source_transaction_id'>,
) {
  return Boolean(await algapayTables(trx, tenant).reconciliationDiscrepancies()
    .where({
      connection_id: adjustment.connection_id,
      original_transaction_id: adjustment.source_transaction_id,
      status: 'open',
      conflict_kind: 'reversal_mismatch',
    })
    .whereRaw('starts_with(dedupe_key, ?)', [`${CONTRADICTORY_REFUND}:`])
    .first('discrepancy_id'));
}
