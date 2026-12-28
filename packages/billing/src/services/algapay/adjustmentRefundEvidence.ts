import type { Knex } from 'knex';
import {
  algapayAdjustmentTables, algapayTables, tenantDb,
  type AlgapayAdjustmentAttemptRow, type AlgapayAdjustmentRow, type AlgapayCommandOutboxRow,
  type AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  ALGAPAY_OPERATION_REFUND_CREATE, REFUND_ACK_IDENTITY_CONFLICT, RefundCreateCommandPayloadSchema,
  type RefundCreateCommandPayload,
} from './refundHandlers';

export interface RefundEvidence {
  status: 'succeeded' | 'failed';
  refundId: string | null;
  snapshotReversalId: string | null;
  requestId: string | null;
  externalReference: string | null;
  paymentId: string;
  transactionId: string;
  allocationId: string;
  originalTransactionId: string;
  amount: number;
  currency: string;
  reason: string;
  failureReason: string | null;
}

export interface MatchedRefund {
  adjustment: AlgapayAdjustmentRow;
  attempt: AlgapayAdjustmentAttemptRow;
  refundId: string;
}

type Correlation =
  | { kind: 'legacy' | 'conflict' }
  | { kind: 'awaiting_identity'; delegation: AlgapayInvoiceDelegationRow }
  | { kind: 'matched'; match: MatchedRefund };

export async function correlateAdjustmentRefund(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  evidence: RefundEvidence,
  delegation: AlgapayInvoiceDelegationRow | null,
): Promise<Correlation> {
  const pay = algapayTables(trx, tenant);
  const ledger = algapayAdjustmentTables(trx, tenant);
  const db = tenantDb(trx, tenant);
  const commands = await pay.commandOutbox()
    .where({ connection_id: connectionId, operation: ALGAPAY_OPERATION_REFUND_CREATE })
    .andWhere(scope => {
      scope.whereRaw("payload->>'original_transaction_id' = ?", [evidence.originalTransactionId])
        .orWhereRaw("payload->>'remote_transaction_id' = ?", [evidence.transactionId])
        .orWhereRaw("payload->>'remote_allocation_id' = ?", [evidence.allocationId]);
      if (evidence.refundId) scope.orWhereRaw("payload->>'remote_refund_id' = ?", [evidence.refundId]);
    });

  const claims: Array<{
    command: AlgapayCommandOutboxRow;
    attempt: AlgapayAdjustmentAttemptRow;
    payload: RefundCreateCommandPayload;
  }> = [];
  let awaitingIdentity = false;
  let legacyClaim = false;
  for (const command of commands) {
    const remoteMatch = command.payload.remote_transaction_id === evidence.transactionId ||
      command.payload.remote_allocation_id === evidence.allocationId ||
      (evidence.refundId !== null && command.payload.remote_refund_id === evidence.refundId);
    const attempt = await ledger.attempts().findOne({ connection_id: connectionId, command_id: command.command_id });
    if (!attempt) {
      legacyClaim ||= remoteMatch;
      continue;
    }

    const parsed = RefundCreateCommandPayloadSchema.safeParse(command.payload);
    if (remoteMatch) {
      if (!parsed.success) return { kind: 'conflict' };
      claims.push({ command, attempt, payload: parsed.data });
    } else if (parsed.success && !parsed.data.remote_transaction_id && !parsed.data.remote_refund_id &&
      command.delegation_id === delegation?.delegation_id &&
      command.idempotency_key === attempt.leg_id && parsed.data.initiator_reference === attempt.leg_id &&
      parsed.data.payment_id === evidence.paymentId && parsed.data.amount === evidence.amount &&
      parsed.data.currency === evidence.currency && parsed.data.original_transaction_id === evidence.originalTransactionId &&
      (command.attempt_count > 0 || command.status === 'in_flight' ||
        command.last_error_code === REFUND_ACK_IDENTITY_CONFLICT)) {
      // These fields identify plausible early evidence. Only the remote
      // identities returned for this command can establish ownership. A parked
      // acknowledgment conflict proves dispatch even on the first attempt.
      awaitingIdentity = true;
    }
  }

  if (claims.length === 0) {
    return awaitingIdentity && delegation && !legacyClaim
      ? { kind: 'awaiting_identity', delegation } : { kind: 'legacy' };
  }
  if (claims.length !== 1 || legacyClaim || !delegation || !evidence.requestId ||
    (delegation.remote_request_id && delegation.remote_request_id !== evidence.requestId)) return { kind: 'conflict' };

  const [{ command, attempt, payload }] = claims;
  const adjustment = await ledger.adjustments().findOne({ adjustment_id: attempt.adjustment_id, connection_id: connectionId });
  if (!adjustment || adjustment.mode === 'credit' || command.delegation_id !== delegation.delegation_id ||
    command.idempotency_key !== attempt.leg_id || payload.initiator_reference !== attempt.leg_id ||
    !payload.remote_refund_id || payload.remote_transaction_id !== evidence.transactionId ||
    (evidence.refundId && payload.remote_refund_id !== evidence.refundId) ||
    (payload.remote_allocation_id && payload.remote_allocation_id !== evidence.allocationId) ||
    (evidence.externalReference && payload.remote_external_reference &&
      payload.remote_external_reference !== evidence.externalReference) ||
    (payload.remote_request_id ?? delegation.remote_request_id) !== evidence.requestId ||
    payload.invoice_id !== adjustment.source_invoice_id || payload.invoice_id !== delegation.invoice_id ||
    payload.payment_id !== evidence.paymentId || payload.original_transaction_id !== evidence.originalTransactionId ||
    adjustment.source_transaction_id !== evidence.originalTransactionId ||
    adjustment.source_allocation_id === evidence.allocationId || evidence.transactionId === evidence.originalTransactionId ||
    !Number.isSafeInteger(evidence.amount) || evidence.amount <= 0 ||
    payload.amount !== evidence.amount || Number(adjustment.cash_minor) !== evidence.amount ||
    payload.currency !== evidence.currency || adjustment.currency_code !== evidence.currency) return { kind: 'conflict' };

  const duplicateCommand = await pay.commandOutbox().where({
    connection_id: connectionId, operation: ALGAPAY_OPERATION_REFUND_CREATE,
  }).whereNot('command_id', command.command_id)
    .whereRaw("payload->>'remote_refund_id' = ?", [payload.remote_refund_id]).first('command_id');
  if (duplicateCommand) return { kind: 'conflict' };
  const duplicateRefund = await pay.transactionIdentities().where({ connection_id: connectionId })
    .whereNot('transaction_id', evidence.transactionId)
    .whereIn('transaction_kind', ['refund', 'refund_failed'])
    .andWhere(query => query.whereRaw("metadata->>'refund_id' = ?", [payload.remote_refund_id])
      .orWhereRaw("metadata->>'algapay_refund_id' = ?", [payload.remote_refund_id]))
    .first('transaction_id');
  if (duplicateRefund) return { kind: 'conflict' };

  // The sync transaction already holds the connection lock. Match S6's
  // invoice -> payment -> source allocation order, then lock leg and attempt.
  const invoice = await db.table('invoices').where({ invoice_id: adjustment.source_invoice_id }).forUpdate().first();
  const payment = await db.table('invoice_payments').where({
    invoice_id: adjustment.source_invoice_id, payment_id: adjustment.source_payment_id,
  }).forShare().first();
  const allocation = await pay.allocationIdentities().where({
    connection_id: connectionId, allocation_id: adjustment.source_allocation_id,
    transaction_id: evidence.originalTransactionId, invoice_id: adjustment.source_invoice_id,
    alga_payment_id: adjustment.source_payment_id, currency_code: evidence.currency,
  }).forShare().first();
  const settlement = await pay.transactionIdentities().where({
    connection_id: connectionId, transaction_id: evidence.originalTransactionId, transaction_kind: 'payment',
    delegation_id: delegation.delegation_id, currency_code: evidence.currency,
  }).forShare().first();
  const leg = await ledger.legs().lockOne({ adjustment_id: adjustment.adjustment_id, leg_id: attempt.leg_id });
  const lockedAttempt = await ledger.attempts().lockOne({ attempt_id: attempt.attempt_id, command_id: command.command_id });
  if (!invoice || !invoice.finalized_at || invoice.invoice_type !== 'standard' || invoice.is_prepayment ||
    invoice.client_id !== adjustment.client_id || invoice.billing_profile_id !== adjustment.billing_profile_id ||
    invoice.currency_code !== evidence.currency || payment?.payment_method !== 'algapay' || payment.status !== 'completed' ||
    payment.metadata?.algapay_payment_id !== evidence.paymentId ||
    payment.metadata?.algapay_connection_id !== connectionId ||
    payment.metadata?.algapay_delegation_id !== delegation.delegation_id ||
    payment.metadata?.algapay_allocation_id !== adjustment.source_allocation_id ||
    payment.metadata?.algapay_transaction_id !== evidence.originalTransactionId ||
    !allocation?.applied_at || Number(payment.amount) !== Number(allocation.amount_minor) ||
    Number(payment.amount) < evidence.amount || !settlement?.applied_at || settlement.original_transaction_id ||
    settlement.metadata?.payment_id !== evidence.paymentId ||
    settlement.metadata?.alga_payment_id !== adjustment.source_payment_id ||
    settlement.metadata?.status !== 'succeeded' || Number(allocation.amount_minor) > Number(settlement.amount_minor) ||
    leg?.kind !== 'cash' || leg.connection_id !== connectionId || leg.state === 'replaced' ||
    leg.billing_profile_id !== adjustment.billing_profile_id || Number(leg.reserved_minor) !== evidence.amount ||
    !lockedAttempt || (lockedAttempt.remote_ref && lockedAttempt.remote_ref !== payload.remote_refund_id)) {
    return { kind: 'conflict' };
  }
  const originalAllocations = await pay.allocationIdentities()
    .where({ connection_id: connectionId, transaction_id: evidence.originalTransactionId }).select('allocation_id');
  if (originalAllocations.length !== 1) return { kind: 'conflict' };

  return { kind: 'matched', match: { adjustment, attempt: lockedAttempt, refundId: payload.remote_refund_id } };
}
