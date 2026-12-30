import { algapayAdjustmentTables, algapayTables, type AlgapayAdjustmentRow } from '@alga-psa/db';
import type { Knex } from 'knex';

export const CONTRADICTORY_REFUND = 'refund_contradictory_success';
export const DEFERRED_REFUND_SUCCESS = 'deferred_refund_success';

/** A verified reversal spends the original cash entitlement even after review closes. */
export async function hasContradictoryRefundMovement(
  trx: Knex.Transaction, tenant: string, adjustmentId: string, originalLegId: string,
) {
  const attempts = await algapayAdjustmentTables(trx, tenant).attempts().findMany({
    adjustment_id: adjustmentId, leg_id: originalLegId,
  });
  return attempts.some(attempt => Boolean(attempt.outcome_evidence?.contradictory_success));
}

export async function hasContradictoryRefund(
  trx: Knex.Transaction, tenant: string,
  adjustment: Pick<AlgapayAdjustmentRow, 'connection_id' | 'source_transaction_id'>,
) {
  const pay = algapayTables(trx, tenant);
  const source = {
    connection_id: adjustment.connection_id,
    original_transaction_id: adjustment.source_transaction_id,
  };
  const pending = await pay.transactionIdentities()
    .where({ ...source, transaction_kind: 'refund_failed' })
    .whereRaw('metadata->? IS NOT NULL', [DEFERRED_REFUND_SUCCESS])
    .first('transaction_id');
  if (pending) return true;

  return Boolean(await pay.reconciliationDiscrepancies()
    .where({
      ...source,
      status: 'open',
      conflict_kind: 'reversal_mismatch',
    })
    .whereRaw('starts_with(dedupe_key, ?)', [`${CONTRADICTORY_REFUND}:`])
    .first('discrepancy_id'));
}
