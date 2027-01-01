import { algapayAdjustmentTables, algapayTables } from '@alga-psa/db';
import type { Knex } from 'knex';

/**
 * Ownership checks shared by the refund, release and S19 withdrawal paths.
 * A caller that writes on the answer must read it under the connection sync lock.
 */

const REFUND_CREATE = 'refund.create';
export const ALGAPAY_REPAYMENT_RELEASE = 'payment_request.release_repayment';

/**
 * A repayment `refund.create` that is still queued or running closes the old
 * payment request itself. Once its acknowledgment is stored the request was
 * already verified closed, so ownership ends there.
 */
export async function hasLiveRepaymentClose(
  trx: Knex | Knex.Transaction, tenant: string, connectionId: string, delegationId: string,
): Promise<boolean> {
  const commands = await algapayTables(trx, tenant).commandOutbox()
    .where({ connection_id: connectionId, delegation_id: delegationId, operation: REFUND_CREATE })
    .whereIn('status', ['pending', 'in_flight']);
  const ledger = algapayAdjustmentTables(trx, tenant);
  for (const command of commands) {
    if (command.payload?.remote_transaction_id) continue;
    const attempt = await ledger.attempts().findOne({ command_id: command.command_id });
    if (attempt && (await ledger.adjustments().findOne({ adjustment_id: attempt.adjustment_id }))?.mode === 'repayment') {
      return true;
    }
  }
  return false;
}

/**
 * True while any repayment cash refund on the invoice lacks authoritative
 * evidence: queued, sent, parked or unknown. Collection must not reopen then.
 */
export async function hasUnresolvedRepaymentRefund(
  trx: Knex | Knex.Transaction, tenant: string, invoiceId: string,
): Promise<boolean> {
  const ledger = algapayAdjustmentTables(trx, tenant);
  const adjustments = await ledger.adjustments().findMany({ source_invoice_id: invoiceId, mode: 'repayment' });
  for (const { adjustment_id } of adjustments) {
    const legs = await ledger.legs().findMany({ adjustment_id, kind: 'cash' });
    if (legs.some(leg => ['reserved', 'processing', 'unknown'].includes(leg.state))) return true;
  }
  return false;
}

/** The cash leg's latest attempt was refused by AlgaPay and nothing was posted. */
export async function hasConfirmedRefundFailure(
  trx: Knex | Knex.Transaction, tenant: string, adjustmentId: string,
): Promise<boolean> {
  const ledger = algapayAdjustmentTables(trx, tenant);
  const leg = await ledger.legs().findOne({ adjustment_id: adjustmentId, kind: 'cash' });
  if (leg?.state !== 'failed') return false;
  const attempt = await ledger.attempts().latest(adjustmentId, leg.leg_id);
  if (attempt?.state !== 'failed' || attempt.failure_code !== 'refund_failed' ||
      attempt.outcome_evidence?.status !== 'failed' || !attempt.resolved_at) return false;
  return !await ledger.effects().findOne({ leg_id: leg.leg_id, effect_kind: 'cash_reversal' });
}

/**
 * A release may already have issued a replacement request. 'pending' resolves by
 * itself; 'unresolved' stopped with a possibly live request and needs staff.
 */
export async function readRepaymentReleaseBlock(
  trx: Knex | Knex.Transaction, tenant: string, connectionId: string, delegationId: string,
): Promise<'pending' | 'unresolved' | null> {
  const releases = await algapayTables(trx, tenant).commandOutbox().where({
    connection_id: connectionId, delegation_id: delegationId, operation: ALGAPAY_REPAYMENT_RELEASE,
  });
  if (releases.some(row => row.status === 'pending' || row.status === 'in_flight')) return 'pending';
  return releases.some(row => (row.status === 'failed' || row.status === 'cancelled') &&
    row.payload?.body && !row.payload.issuance_resolution) ? 'unresolved' : null;
}
