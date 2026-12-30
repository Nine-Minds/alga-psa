import { algapayAdjustmentTables, algapayTables, type AlgapayAdjustmentLegRow, type AlgapayAdjustmentRow } from '@alga-psa/db';
import type { Knex } from 'knex';

export const REFUND_ENTITLEMENT_ALREADY_PAID = 'refund_entitlement_already_paid';
export const CONTRADICTORY_REFUND = 'refund_contradictory_success';
export const DEFERRED_REFUND_SUCCESS = 'deferred_refund_success';
export const REFUND_IDENTITY = 'refund_identity';
export const REFUND_IDENTITY_VERIFIED = 'refund_identity_verified';

/** Scope a quarantined identity to its persisted failure, even when the incoming allocation is wrong. */
export async function hasUnresolvedRefundIdentity(
  trx: Knex.Transaction, tenant: string, connectionId: string, sourceTransactionId: string,
) {
  const pay = algapayTables(trx, tenant);
  const failedRefunds = pay.transactionIdentities().where({
    connection_id: connectionId,
    original_transaction_id: sourceTransactionId,
    transaction_kind: 'refund_failed',
  }).select('transaction_id');
  return Boolean(await pay.reconciliationDiscrepancies()
    .where({ connection_id: connectionId, conflict_kind: 'identity' })
    .whereIn('transaction_id', failedRefunds)
    .whereRaw('dedupe_key = ? || transaction_id', [`${REFUND_IDENTITY}:`])
    // Staff acknowledgment alone cannot overturn quarantined financial evidence.
    .whereRaw("coalesce(history->-1->>'action', '') <> ?", [REFUND_IDENTITY_VERIFIED])
    .first('discrepancy_id'));
}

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

export async function isRefundCreditBlocked(
  trx: Knex.Transaction, tenant: string, adjustment: AlgapayAdjustmentRow,
  leg: Pick<AlgapayAdjustmentLegRow, 'replaces_leg_id'>,
) {
  return await hasContradictoryRefund(trx, tenant, adjustment) ||
    Boolean(leg.replaces_leg_id && (
      await hasContradictoryRefundMovement(trx, tenant, adjustment.adjustment_id, leg.replaces_leg_id) ||
      await hasUnresolvedRefundIdentity(trx, tenant, adjustment.connection_id, adjustment.source_transaction_id)
    ));
}
