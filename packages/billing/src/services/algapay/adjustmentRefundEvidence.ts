import type { Knex } from 'knex';
import {
  algapayAdjustmentTables, algapayTables, tenantDb,
  type AlgapayAdjustmentAttemptRow, type AlgapayAdjustmentRow, type AlgapayCommandOutboxRow,
  type AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  adjustmentRefundCommandKey, ALGAPAY_OPERATION_REFUND_CREATE, REFUND_ACK_IDENTITY_CONFLICT, RefundCreateCommandPayloadSchema,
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
  superseded: boolean;
}

type Correlation =
  | { kind: 'conflict' }
  /**
   * A legacy refund command owns this refund. `claimedCommandId` marks evidence
   * that arrived before the command recorded its remote identities: ownership
   * is provisional until the command is acknowledged or rejected.
   */
  | { kind: 'legacy'; claimedCommandId?: string }
  /** Nothing in Alga asked for this refund. */
  | { kind: 'unmatched' }
  | { kind: 'awaiting_identity'; delegation: AlgapayInvoiceDelegationRow }
  | { kind: 'matched'; match: MatchedRefund };

interface RefundCommandClaim {
  command: AlgapayCommandOutboxRow;
  attempt: AlgapayAdjustmentAttemptRow;
  payload: RefundCreateCommandPayload;
}

export async function correlateAdjustmentRefund(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  evidence: RefundEvidence,
  delegation: AlgapayInvoiceDelegationRow | null,
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string,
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

  const claims: RefundCommandClaim[] = [];
  const awaitingIdentity: RefundCommandClaim[] = [];
  let legacyClaim = false;
  const unacknowledgedLegacy: AlgapayCommandOutboxRow[] = [];
  for (const command of commands) {
    const remoteMatch = command.payload.remote_transaction_id === evidence.transactionId ||
      command.payload.remote_allocation_id === evidence.allocationId ||
      (evidence.refundId !== null && command.payload.remote_refund_id === evidence.refundId);
    const attempt = await ledger.attempts().findOne({ connection_id: connectionId, command_id: command.command_id });
    if (!attempt) {
      legacyClaim ||= remoteMatch;
      // Only a dispatched command that can still be acknowledged may have caused
      // a refund whose identities it does not know yet.
      if (!remoteMatch && !command.payload.remote_transaction_id && !command.payload.remote_refund_id &&
        (command.status === 'in_flight' || (command.status === 'pending' && command.attempt_count > 0)) &&
        command.payload.original_transaction_id === evidence.originalTransactionId &&
        command.payload.payment_id === evidence.paymentId && command.payload.amount === evidence.amount &&
        command.payload.currency === evidence.currency) {
        unacknowledgedLegacy.push(command);
      }
      continue;
    }

    const parsed = RefundCreateCommandPayloadSchema.safeParse(command.payload);
    if (remoteMatch) {
      if (!parsed.success) return { kind: 'conflict' };
      claims.push({ command, attempt, payload: parsed.data });
    } else if (parsed.success && !parsed.data.remote_transaction_id && !parsed.data.remote_refund_id &&
      command.idempotency_key === adjustmentRefundCommandKey(attempt) && parsed.data.initiator_reference === command.idempotency_key &&
      parsed.data.payment_id === evidence.paymentId && parsed.data.amount === evidence.amount &&
      parsed.data.currency === evidence.currency && parsed.data.original_transaction_id === evidence.originalTransactionId &&
      (command.attempt_count > 0 || command.status === 'in_flight' ||
        command.last_error_code === REFUND_ACK_IDENTITY_CONFLICT)) {
      // These fields identify plausible early evidence. Only the remote
      // identities returned for this command can establish ownership. A parked
      // acknowledgment conflict proves dispatch even on the first attempt.
      awaitingIdentity.push({ command, attempt, payload: parsed.data });
    }
  }

  // Plausibility comes from the persisted command and applied original
  // settlement. An envelope may omit its route, but it must not contradict it.
  async function deferAgainstOriginalSettlement(candidates: RefundCommandClaim[]): Promise<Correlation> {
    const settlement = await pay.transactionIdentities().where({
      connection_id: connectionId, transaction_id: evidence.originalTransactionId,
      transaction_kind: 'payment', currency_code: evidence.currency,
    }).first();
    if (!settlement?.applied_at || !settlement.delegation_id || settlement.original_transaction_id ||
      settlement.metadata?.status !== 'succeeded' || settlement.metadata?.payment_id !== evidence.paymentId ||
      (evidence.requestId && settlement.metadata?.request_id && settlement.metadata.request_id !== evidence.requestId)) {
      return { kind: 'conflict' };
    }

    const originalDelegation = await pay.invoiceDelegations().where({
      connection_id: connectionId, delegation_id: settlement.delegation_id,
    }).first();
    if (!originalDelegation ||
      (delegation && delegation.delegation_id !== originalDelegation.delegation_id) ||
      (evidence.requestId && originalDelegation.remote_request_id && evidence.requestId !== originalDelegation.remote_request_id &&
        !originalDelegation.coordination_state?.repayment_retired_request_ids?.includes(evidence.requestId)) ||
      (evidence.externalReference && evidence.externalReference !== originalDelegation.invoice_id &&
        evidence.externalReference !== originalDelegation.delegation_id &&
        evidence.externalReference !== externalReferenceResolver?.(originalDelegation))) {
      return { kind: 'conflict' };
    }

    for (const { command, attempt, payload } of candidates) {
      if (command.delegation_id !== originalDelegation.delegation_id || payload.invoice_id !== originalDelegation.invoice_id) {
        continue;
      }
      const adjustment = await ledger.adjustments().findOne({
        adjustment_id: attempt.adjustment_id, connection_id: connectionId,
        source_invoice_id: originalDelegation.invoice_id, source_transaction_id: evidence.originalTransactionId,
        currency_code: evidence.currency,
      });
      if (!adjustment || adjustment.source_payment_id !== settlement.metadata?.alga_payment_id) continue;
      const allocation = await pay.allocationIdentities().where({
        connection_id: connectionId, transaction_id: evidence.originalTransactionId,
        allocation_id: adjustment.source_allocation_id, invoice_id: adjustment.source_invoice_id,
        alga_payment_id: adjustment.source_payment_id, currency_code: evidence.currency,
      }).first();
      if (allocation?.applied_at) return { kind: 'awaiting_identity', delegation: originalDelegation };
    }
    return { kind: 'conflict' };
  }

  if (claims.length === 0) {
    if (awaitingIdentity.length && !legacyClaim) return deferAgainstOriginalSettlement(awaitingIdentity);
    if (legacyClaim) return { kind: 'legacy' };
    // One command causes at most one refund, so a second lookalike is external.
    for (const { command_id } of unacknowledgedLegacy) {
      const claimed = await pay.transactionIdentities()
        .where({ connection_id: connectionId })
        .whereNot('transaction_id', evidence.transactionId)
        .whereRaw("metadata->>'legacy_refund_command_id' = ?", [command_id])
        .first('transaction_id');
      if (!claimed) return { kind: 'legacy', claimedCommandId: command_id };
    }
    return { kind: 'unmatched' };
  }
  if (claims.length !== 1 || legacyClaim) return { kind: 'conflict' };

  const [{ command, attempt, payload }] = claims;
  if (!payload.remote_refund_id || payload.remote_transaction_id !== evidence.transactionId ||
    (evidence.refundId && payload.remote_refund_id !== evidence.refundId) ||
    (payload.remote_allocation_id && payload.remote_allocation_id !== evidence.allocationId) ||
    (evidence.externalReference && payload.remote_external_reference &&
      payload.remote_external_reference !== evidence.externalReference) ||
    command.idempotency_key !== adjustmentRefundCommandKey(attempt) || payload.initiator_reference !== command.idempotency_key ||
    payload.payment_id !== evidence.paymentId || payload.original_transaction_id !== evidence.originalTransactionId ||
    evidence.transactionId === evidence.originalTransactionId || !Number.isSafeInteger(evidence.amount) ||
    evidence.amount <= 0 || payload.amount !== evidence.amount || payload.currency !== evidence.currency) {
    return { kind: 'conflict' };
  }
  // Command replay may see the same incomplete envelope after acknowledgment.
  // Keep it deferred until evidence supplies a request to validate.
  if (!evidence.requestId) return deferAgainstOriginalSettlement(claims);
  if (!delegation || (delegation.remote_request_id && delegation.remote_request_id !== evidence.requestId &&
    !delegation.coordination_state?.repayment_retired_request_ids?.includes(evidence.requestId))) {
    return { kind: 'conflict' };
  }

  const adjustment = await ledger.adjustments().findOne({ adjustment_id: attempt.adjustment_id, connection_id: connectionId });
  if (!adjustment || adjustment.mode === 'credit' || command.delegation_id !== delegation.delegation_id ||
    (payload.remote_request_id ?? delegation.remote_request_id) !== evidence.requestId ||
    payload.invoice_id !== adjustment.source_invoice_id || payload.invoice_id !== delegation.invoice_id ||
    adjustment.source_transaction_id !== evidence.originalTransactionId ||
    adjustment.source_allocation_id === evidence.allocationId || Number(adjustment.cash_minor) !== evidence.amount ||
    adjustment.currency_code !== evidence.currency) return { kind: 'conflict' };

  const source = await pay.transactionIdentities().where({
    connection_id: connectionId, transaction_id: evidence.originalTransactionId,
  }).first('metadata');
  if (source?.metadata?.request_id && source.metadata.request_id !== evidence.requestId) return { kind: 'conflict' };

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
    leg?.kind !== 'cash' || leg.connection_id !== connectionId ||
    leg.billing_profile_id !== adjustment.billing_profile_id || Number(leg.reserved_minor) !== evidence.amount ||
    !lockedAttempt || (lockedAttempt.remote_ref && lockedAttempt.remote_ref !== payload.remote_refund_id)) {
    return { kind: 'conflict' };
  }
  const originalAllocations = await pay.allocationIdentities()
    .where({ connection_id: connectionId, transaction_id: evidence.originalTransactionId }).select('allocation_id');
  if (originalAllocations.length !== 1) return { kind: 'conflict' };

  // The posting handler can acknowledge a recorded failure on a replaced leg.
  // Require a definitive failure here so it can only take the replay path.
  if (leg.state === 'replaced' && (
    evidence.status !== 'failed' || lockedAttempt.state !== 'failed' || !lockedAttempt.resolved_at ||
    lockedAttempt.failure_code !== 'refund_failed' || lockedAttempt.remote_ref !== payload.remote_refund_id ||
    lockedAttempt.outcome_evidence?.status !== 'failed' ||
    lockedAttempt.outcome_evidence.refund_id !== payload.remote_refund_id
  )) return { kind: 'conflict' };

  const current = await ledger.attempts().latest(adjustment.adjustment_id, leg.leg_id);
  return { kind: 'matched', match: {
    adjustment, attempt: lockedAttempt, refundId: payload.remote_refund_id,
    superseded: current?.attempt_id !== lockedAttempt.attempt_id,
  } };
}
