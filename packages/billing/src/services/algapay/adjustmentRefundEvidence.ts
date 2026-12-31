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
  | { kind: 'legacy' | 'conflict' }
  | { kind: 'awaiting_identity'; delegation: AlgapayInvoiceDelegationRow; pinnedAttempt?: AlgapayAdjustmentAttemptRow }
  | { kind: 'matched'; match: MatchedRefund };

interface RefundCommandClaim {
  command: AlgapayCommandOutboxRow;
  attempt: AlgapayAdjustmentAttemptRow;
  payload: RefundCreateCommandPayload;
}

/** Find the failed attempt a mismatched refund refers to without authorizing a posting. */
export async function findConflictingFailedRefund(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  evidence: RefundEvidence,
  delegation: AlgapayInvoiceDelegationRow | null,
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string,
) {
  const pay = algapayTables(trx, tenant);
  const commands = await pay.commandOutbox()
    .where({ connection_id: connectionId, operation: ALGAPAY_OPERATION_REFUND_CREATE })
    .whereRaw("payload->>'payment_id' = ?", [evidence.paymentId])
    .andWhere(query => {
      if (evidence.refundId) query.whereRaw("payload->>'remote_refund_id' = ?", [evidence.refundId]);
      else query.whereRaw("payload->>'remote_allocation_id' = ?", [evidence.allocationId]);
    }).limit(2);
  if (commands.length !== 1) return;
  const command = commands[0];
  if (!command.delegation_id) return;
  const payload = RefundCreateCommandPayloadSchema.safeParse(command.payload);
  if (!payload.success || !payload.data.remote_transaction_id || !payload.data.remote_refund_id) return;
  const attempt = await algapayAdjustmentTables(trx, tenant).attempts().findOne({
    connection_id: connectionId, command_id: command.command_id,
  });
  const prior = attempt?.outcome_evidence;
  if (!attempt || attempt.state !== 'failed' || attempt.failure_code !== 'refund_failed' || !attempt.resolved_at ||
    attempt.remote_ref !== payload.data.remote_refund_id || prior?.status !== 'failed' ||
    prior.refund_id !== attempt.remote_ref || prior.transaction_id !== payload.data.remote_transaction_id ||
    typeof prior.allocation_id !== 'string') return;

  // The incoming original transaction can itself be the conflicting field.
  // Validate the command's settlement before attaching the hold to it.
  const originalTransactionId = payload.data.original_transaction_id;
  // Without either reversal identifier, require both the original refund ID
  // and its settlement before attempting to bind the quarantine.
  if (prior.transaction_id !== evidence.transactionId && prior.allocation_id !== evidence.allocationId &&
    (!evidence.refundId || evidence.originalTransactionId !== originalTransactionId)) return;
  // An event can identify the failed refund by its refund ID even when it
  // omits its route. Snapshot reversals omit the refund ID and need the
  // request to corroborate the unique allocation claim above.
  const routedSnapshotWithoutRefundId =
    evidence.refundId === null && Boolean(evidence.snapshotReversalId && evidence.requestId);
  if (payload.data.amount !== evidence.amount &&
    ((!routedSnapshotWithoutRefundId && evidence.refundId !== attempt.remote_ref) ||
      evidence.allocationId !== prior.allocation_id || evidence.originalTransactionId !== originalTransactionId)) return;

  const originalDelegation = await pay.invoiceDelegations().where({
    connection_id: connectionId, delegation_id: command.delegation_id,
  }).first();
  const requestId = payload.data.remote_request_id ?? originalDelegation?.remote_request_id;
  if (!originalDelegation || !requestId ||
    (delegation && delegation.delegation_id !== originalDelegation.delegation_id) ||
    (evidence.requestId && evidence.requestId !== requestId) ||
    (evidence.externalReference && evidence.externalReference !== payload.data.remote_external_reference &&
      evidence.externalReference !== originalDelegation.invoice_id &&
      evidence.externalReference !== originalDelegation.delegation_id &&
      evidence.externalReference !== externalReferenceResolver?.(originalDelegation))) return;

  const failure = await pay.transactionIdentities().where({
    connection_id: connectionId, transaction_id: prior.transaction_id, transaction_kind: 'refund_failed',
    original_transaction_id: originalTransactionId, delegation_id: command.delegation_id,
    currency_code: payload.data.currency, amount_minor: payload.data.amount,
  }).first();
  if (!failure?.applied_at || failure.metadata?.status !== 'failed' || failure.metadata.refund_id !== attempt.remote_ref ||
    failure.metadata?.payment_id !== evidence.paymentId) return;

  // Validate the stored failure against the applied settlement. The normalized
  // currency, amount and identities are used only to associate the quarantine.
  const correlation = await correlateAdjustmentRefund(trx, tenant, connectionId, {
    ...evidence, requestId, originalTransactionId, amount: payload.data.amount, currency: failure.currency_code,
    transactionId: prior.transaction_id, allocationId: prior.allocation_id,
  }, originalDelegation, externalReferenceResolver);
  if (correlation.kind === 'matched' && correlation.match.attempt.attempt_id === attempt.attempt_id) {
    return { transaction: failure, originalTransactionId, allocationId: prior.allocation_id };
  }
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
      command.idempotency_key === adjustmentRefundCommandKey(attempt) && parsed.data.initiator_reference === command.idempotency_key &&
      parsed.data.payment_id === evidence.paymentId && parsed.data.amount === evidence.amount &&
      parsed.data.currency === evidence.currency && parsed.data.original_transaction_id === evidence.originalTransactionId &&
      (attempt.state === 'unknown' || command.attempt_count > 0 || command.status === 'in_flight' ||
        command.last_error_code === REFUND_ACK_IDENTITY_CONFLICT)) {
      // These fields identify plausible early evidence. Only the remote
      // identities returned for this command can establish ownership. A parked
      // acknowledgment conflict proves dispatch even on the first attempt.
      awaitingIdentity.push({ command, attempt, payload: parsed.data });
    }
  }

  // Plausibility comes from the persisted command and applied original
  // settlement. An envelope may omit its route, but it must not contradict it.
  async function deferAgainstOriginalSettlement(
    candidates: RefundCommandClaim[], pinnedAttempt?: AlgapayAdjustmentAttemptRow,
  ): Promise<Correlation> {
    const settlement = await pay.transactionIdentities().where({
      connection_id: connectionId, transaction_id: evidence.originalTransactionId,
      transaction_kind: 'payment', currency_code: evidence.currency,
    }).first();
    if (!settlement?.applied_at || !settlement.delegation_id || settlement.original_transaction_id ||
      settlement.metadata?.status !== 'succeeded' || settlement.metadata?.payment_id !== evidence.paymentId) {
      return { kind: 'conflict' };
    }

    const originalDelegation = await pay.invoiceDelegations().where({
      connection_id: connectionId, delegation_id: settlement.delegation_id,
    }).first();
    if (!originalDelegation ||
      (delegation && delegation.delegation_id !== originalDelegation.delegation_id) ||
      (evidence.requestId && originalDelegation.remote_request_id && evidence.requestId !== originalDelegation.remote_request_id) ||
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
      if (allocation?.applied_at) return { kind: 'awaiting_identity', delegation: originalDelegation, pinnedAttempt };
    }
    return { kind: 'conflict' };
  }

  if (claims.length === 0) {
    return awaitingIdentity.length && !legacyClaim
      ? deferAgainstOriginalSettlement(awaitingIdentity) : { kind: 'legacy' };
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
  if (!evidence.requestId) return deferAgainstOriginalSettlement(claims, attempt);
  if (!delegation || (delegation.remote_request_id && delegation.remote_request_id !== evidence.requestId)) {
    return { kind: 'conflict' };
  }

  const adjustment = await ledger.adjustments().findOne({ adjustment_id: attempt.adjustment_id, connection_id: connectionId });
  if (!adjustment || adjustment.mode === 'credit' || command.delegation_id !== delegation.delegation_id ||
    (payload.remote_request_id ?? delegation.remote_request_id) !== evidence.requestId ||
    payload.invoice_id !== adjustment.source_invoice_id || payload.invoice_id !== delegation.invoice_id ||
    adjustment.source_transaction_id !== evidence.originalTransactionId ||
    adjustment.source_allocation_id === evidence.allocationId || Number(adjustment.cash_minor) !== evidence.amount ||
    adjustment.currency_code !== evidence.currency) return { kind: 'conflict' };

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

  // A replacement exists only after a definitive failure. Both a replay of
  // that failure and contradictory cash evidence must still bind to it.
  if (leg.state === 'replaced' && (
    lockedAttempt.state !== 'failed' || !lockedAttempt.resolved_at ||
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
