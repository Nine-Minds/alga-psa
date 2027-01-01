import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import {
  ALGAPAY_ADJUSTMENT_TABLES, algapayAdjustmentTables, algapayTables, tenantDb,
  type AlgapayAdjustmentAttemptRow, type AlgapayAdjustmentRow, type AlgapayCommandOutboxRow,
  type AlgapayInvoiceDelegationRow, type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import {
  adjustmentRefundCommandKey, hasUnacknowledgedRefundDispatch, ALGAPAY_OPERATION_REFUND_CREATE, REFUND_ACK_IDENTITY_CONFLICT, RefundCreateCommandPayloadSchema,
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

type RefundIdentity = Partial<Pick<RefundEvidence,
  'allocationId' | 'requestId' | 'transactionId' | 'amount' | 'currency' | 'paymentId' | 'originalTransactionId' |
  'externalReference' | 'refundId' | 'snapshotReversalId'
>>;

const REFUND_IDENTITY_FIELDS = [
  'allocationId', 'requestId', 'transactionId', 'amount', 'currency', 'paymentId', 'originalTransactionId',
  'externalReference', 'refundId', 'snapshotReversalId',
] as const;

export function compatibleRefundIdentity(left: RefundIdentity, right: RefundIdentity) {
  return REFUND_IDENTITY_FIELDS.every(field =>
    left[field] == null || right[field] == null || left[field] === right[field]);
}

export function sameRefundIdentity(left: RefundEvidence, right: RefundEvidence) {
  return REFUND_IDENTITY_FIELDS.every(field => left[field] === right[field]);
}

export function acknowledgedRefundIdentity(payload: RefundCreateCommandPayload, requestId?: string | null): RefundIdentity {
  return {
    allocationId: payload.remote_allocation_id,
    requestId: payload.remote_request_id ?? requestId,
    transactionId: payload.remote_transaction_id,
    amount: payload.amount,
    currency: payload.currency,
    paymentId: payload.payment_id,
    originalTransactionId: payload.original_transaction_id,
    externalReference: payload.remote_external_reference,
    refundId: payload.remote_refund_id,
  };
}

/**
 * A released repayment hold rotates the delegation to a new request. Refunds of
 * earlier payments still name the retired one, which remains this delegation's.
 */
export function refundRequestId(delegation: AlgapayInvoiceDelegationRow | null | undefined, requestId: string | null) {
  return requestId && delegation?.coordination_state?.repayment_retired_request_ids?.includes(requestId)
    ? requestId : delegation?.remote_request_id;
}

/** The provider reversal is stable within a tenant and connection, even when a row changes. */
export function refundSnapshotReversalIdentity(evidence: RefundEvidence) {
  if (!evidence.snapshotReversalId) return;
  return createHash('sha256').update(evidence.snapshotReversalId).digest('hex');
}

export function matchesRefundSnapshotReversal(identity: unknown, evidence: RefundEvidence) {
  const stable = refundSnapshotReversalIdentity(evidence);
  if (!stable || typeof identity !== 'string') return false;
  if (identity === stable) return true;
  // Previously persisted reviews used the routed settlement context in their hash.
  return evidence.requestId !== null && identity === createHash('sha256').update(JSON.stringify([
    evidence.snapshotReversalId, evidence.originalTransactionId, evidence.paymentId,
    evidence.requestId, evidence.amount, evidence.currency,
  ])).digest('hex');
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
  | { kind: 'legacy'; verifiedCommand: boolean; claimedCommandId?: string }
  /** Nothing in Alga asked for this refund. It passes the same identity holds as a legacy one. */
  | { kind: 'unmatched' }
  | { kind: 'awaiting_identity'; delegation: AlgapayInvoiceDelegationRow; pinnedAttempt?: AlgapayAdjustmentAttemptRow }
  | { kind: 'matched'; match: MatchedRefund };

interface RefundCommandClaim {
  command: AlgapayCommandOutboxRow;
  attempt: AlgapayAdjustmentAttemptRow;
  payload: RefundCreateCommandPayload;
}

/**
 * An Alga refund with a definitive outcome that other successes on its settlement must be told apart
 * from: one that failed, or one whose success was verified after that failure.
 */
export interface RecordedRefund {
  status: 'succeeded' | 'failed';
  commandId: string;
  transactionId: string;
  allocationId: string;
  originalTransactionId: string;
  paymentId: string;
  amount: number;
  currency: string;
  refundId: string | null;
  snapshotReversalId: string | null;
}

interface RefundHoldCandidate {
  settlement: AlgapayTransactionIdentityRow;
  adjustment: AlgapayAdjustmentRow;
  failure?: AlgapayTransactionIdentityRow;
  recordedRefund?: RecordedRefund;
  allocationId?: string;
  commandId: string;
  open: boolean;
  strong: boolean;
  neverDispatched: boolean;
  mayReplayAcknowledgment: boolean;
  compatibleIdentity: boolean;
}

/**
 * Locate financial scope for quarantine. A single durable anchor is enough
 * here. Posting still requires independently corroborated command evidence.
 */
export async function findConflictingRefundScopes(
  trx: Knex.Transaction, tenant: string, connectionId: string, evidence: RefundEvidence,
  { preserveDeferredReplayCandidates = false }: { preserveDeferredReplayCandidates?: boolean } = {},
) {
  const pay = algapayTables(trx, tenant);
  const ledger = algapayAdjustmentTables(trx, tenant);
  const delegations = pay.invoiceDelegations().where({
    connection_id: connectionId, remote_request_id: evidence.requestId,
  }).select('delegation_id');
  const strongAnchors = {
    remote_transaction_id: evidence.transactionId,
    remote_allocation_id: evidence.allocationId,
    remote_refund_id: evidence.refundId,
  };
  const db = tenantDb(trx, tenant);
  const settlements = pay.transactionIdentities()
    .where({ connection_id: connectionId, transaction_kind: 'payment' }).whereNotNull('applied_at')
    .andWhere(query => {
      query.where({ transaction_id: evidence.originalTransactionId })
        .orWhereRaw("metadata->>'payment_id' = ?", [evidence.paymentId]);
      if (evidence.requestId) query.orWhereIn('delegation_id', delegations.clone());
    })
    .select('transaction_id');
  const adjustments = db.table(ALGAPAY_ADJUSTMENT_TABLES.adjustments).where({ connection_id: connectionId })
    .andWhere(query => query.where({ source_allocation_id: evidence.allocationId })
      .orWhereIn('source_transaction_id', settlements))
    .select('adjustment_id');
  const linkedAttempts = db.table(ALGAPAY_ADJUSTMENT_TABLES.attempts)
    .where({ connection_id: connectionId }).whereNotNull('command_id')
    .andWhere(query => {
      query.whereIn('adjustment_id', adjustments)
        .orWhereRaw("outcome_evidence->>'transaction_id' = ?", [evidence.transactionId])
        .orWhereRaw("outcome_evidence->>'allocation_id' = ?", [evidence.allocationId]);
      if (evidence.refundId) query.orWhere({ remote_ref: evidence.refundId });
      if (evidence.snapshotReversalId) query.orWhereRaw(
        "(outcome_evidence->>'snapshot_reversal_id' = ? OR outcome_evidence->'contradictory_success'->>'snapshot_reversal_id' = ?)",
        [evidence.snapshotReversalId, evidence.snapshotReversalId],
      );
    }).select('command_id');
  const commands = await pay.commandOutbox()
    .where({ connection_id: connectionId, operation: ALGAPAY_OPERATION_REFUND_CREATE })
    .andWhere(query => {
      query.whereRaw("payload->>'payment_id' = ?", [evidence.paymentId])
        .orWhereRaw("payload->>'original_transaction_id' = ?", [evidence.originalTransactionId])
        .orWhereIn('command_id', linkedAttempts);
      for (const [field, value] of Object.entries(strongAnchors)) {
        if (value) query.orWhereRaw('payload->>?::text = ?', [field, value]);
      }
      if (evidence.requestId) query.orWhereRaw("payload->>'remote_request_id' = ?", [evidence.requestId])
        .orWhereIn('delegation_id', delegations);
    });

  const candidates: RefundHoldCandidate[] = [];
  for (const command of commands) {
    const attempt = await ledger.attempts().findOne({ connection_id: connectionId, command_id: command.command_id });
    if (!attempt) continue; // Historical commands keep their original semantics.
    const adjustment = await ledger.adjustments().findOne({ connection_id: connectionId, adjustment_id: attempt.adjustment_id });
    if (!adjustment) continue;
    const leg = await ledger.legs().findOne({ adjustment_id: adjustment.adjustment_id, leg_id: attempt.leg_id, kind: 'cash' });
    if (!leg) continue;
    const settlement = await pay.transactionIdentities().where({
      connection_id: connectionId, transaction_id: adjustment.source_transaction_id, transaction_kind: 'payment',
      delegation_id: command.delegation_id,
    }).whereNotNull('applied_at').first();
    if (!settlement || settlement.metadata?.alga_payment_id !== adjustment.source_payment_id) continue;
    const prior = attempt.outcome_evidence;
    const failure = attempt.state === 'failed' && attempt.failure_code === 'refund_failed' && attempt.resolved_at &&
      prior?.status === 'failed' && typeof prior.transaction_id === 'string' && typeof prior.allocation_id === 'string'
      ? await pay.transactionIdentities().where({
        connection_id: connectionId, transaction_id: prior.transaction_id, transaction_kind: 'refund_failed',
        original_transaction_id: settlement.transaction_id, delegation_id: settlement.delegation_id,
      }).whereNotNull('applied_at').first()
      : undefined;
    const movement = attempt.state === 'failed'
      ? prior?.contradictory_success as Record<string, unknown> | undefined : undefined;
    const latePosting = movement && typeof movement.transaction_id === 'string'
      ? await pay.transactionIdentities().where({
        connection_id: connectionId, transaction_id: movement.transaction_id, transaction_kind: 'refund',
        original_transaction_id: settlement.transaction_id, delegation_id: settlement.delegation_id,
      }).whereNotNull('applied_at').first()
      : undefined;
    const outcome = failure ?? latePosting;
    const outcomeReversalId = failure ? prior?.snapshot_reversal_id
      : movement?.snapshot_reversal_id ?? latePosting?.metadata?.refund_snapshot_reversal_id;
    const parsed = RefundCreateCommandPayloadSchema.safeParse(command.payload);
    candidates.push({
      settlement, adjustment, failure, commandId: command.command_id,
      allocationId: failure && typeof prior?.allocation_id === 'string' ? prior.allocation_id : undefined,
      open: attempt.state === 'unknown' || attempt.state === 'processing',
      recordedRefund: outcome && {
        status: failure ? 'failed' : 'succeeded',
        commandId: command.command_id,
        transactionId: outcome.transaction_id,
        allocationId: (failure ? prior!.allocation_id : movement!.allocation_id) as string,
        originalTransactionId: settlement.transaction_id,
        paymentId: outcome.metadata?.payment_id as string,
        amount: Number(outcome.amount_minor),
        currency: outcome.currency_code,
        refundId: attempt.remote_ref,
        snapshotReversalId: typeof outcomeReversalId === 'string' ? outcomeReversalId : null,
      },
      strong: Object.entries(strongAnchors).some(([field, value]) => value && command.payload[field] === value) ||
        prior?.transaction_id === evidence.transactionId || prior?.allocation_id === evidence.allocationId ||
        (evidence.refundId !== null && attempt.remote_ref === evidence.refundId) ||
        Boolean(evidence.snapshotReversalId && (prior?.snapshot_reversal_id === evidence.snapshotReversalId ||
          (prior?.contradictory_success as Record<string, unknown> | undefined)?.snapshot_reversal_id === evidence.snapshotReversalId)),
      // Claiming a lease can precede transport authorization. The attempt's
      // transition out of reserved is committed before the worker may send.
      neverDispatched: attempt.state === 'reserved' && command.attempt_count === 0 &&
        !attempt.remote_ref && !attempt.outcome_evidence && parsed.success &&
        !parsed.data.remote_transaction_id && !parsed.data.remote_refund_id && !parsed.data.remote_allocation_id &&
        !parsed.data.remote_request_id && !parsed.data.remote_external_reference,
      mayReplayAcknowledgment: parsed.success && hasUnacknowledgedRefundDispatch(attempt, command, parsed.data),
      compatibleIdentity: !parsed.success || compatibleRefundIdentity(acknowledgedRefundIdentity(parsed.data), evidence),
    });
  }

  const strong = candidates.filter(candidate => candidate.strong);
  const plausible = strong.length ? strong : candidates;
  const owner = plausible.length === 1 && plausible[0].failure ? plausible[0] : undefined;
  const scopes = new Map(candidates.map(candidate => [candidate.settlement.transaction_id, candidate]));
  return [...scopes.values()].map(scope => {
    const inScope = candidates.filter(candidate => candidate.settlement.transaction_id === scope.settlement.transaction_id);
    const anchored = inScope.filter(candidate => candidate.strong);
    // Strong anchors can narrow the financial candidates within each held
    // settlement. They cannot cancel a surviving anchor on another settlement.
    const hasAnchor = anchored.some(candidate => !candidate.neverDispatched);
    const possible = inScope.filter(candidate => !candidate.neverDispatched && (
      !hasAnchor || candidate.strong ||
      // A deferred reversal can mix remote IDs from two lost acknowledgments.
      // Keep compatible original dispatches eligible for replay until their
      // own acknowledgments have supplied the missing identities.
      (preserveDeferredReplayCandidates && candidate.mayReplayAcknowledgment && candidate.compatibleIdentity)
    ));
    const bound = owner?.settlement.transaction_id === scope.settlement.transaction_id ? owner : undefined;
    return {
      ...scope,
      failure: bound?.failure,
      boundCommandId: bound?.commandId,
      allocationId: bound?.allocationId,
      // An unassigned review can close on a complete snapshot only when it
      // explicitly proves no effect for every financially possible command.
      possibleCommandIds: possible.map(candidate => candidate.commandId),
      neverDispatchedCommandIds: inScope.filter(candidate => candidate.neverDispatched).map(candidate => candidate.commandId),
      acknowledgmentReplayCommandIds: possible.filter(candidate => candidate.mayReplayAcknowledgment)
        .map(candidate => candidate.commandId),
      failureTransactionIds: possible.flatMap(candidate => candidate.failure?.transaction_id ?? []),
      hasFinancialAnchor: hasAnchor,
      hasOpenAttempt: inScope.some(candidate => candidate.open),
      recordedRefunds: inScope.flatMap(candidate => candidate.recordedRefund ?? []),
    };
  });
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
  let verifiedLegacyCommand = false;
  const unacknowledgedLegacy: AlgapayCommandOutboxRow[] = [];
  for (const command of commands) {
    const remoteMatch = command.payload.remote_transaction_id === evidence.transactionId ||
      command.payload.remote_allocation_id === evidence.allocationId ||
      (evidence.refundId !== null && command.payload.remote_refund_id === evidence.refundId);
    const attempt = await ledger.attempts().findOne({ connection_id: connectionId, command_id: command.command_id });
    if (!attempt) {
      legacyClaim ||= remoteMatch;
      if (remoteMatch) {
        const parsed = RefundCreateCommandPayloadSchema.safeParse(command.payload);
        if (parsed.success) {
          const payload = parsed.data;
          // A fully identified historical refund belongs to its own command,
          // even if it shares the settlement of an adjustment under review.
          verifiedLegacyCommand ||= Boolean(payload.remote_refund_id &&
            payload.remote_transaction_id === evidence.transactionId &&
            payload.remote_allocation_id === evidence.allocationId &&
            (!evidence.refundId || payload.remote_refund_id === evidence.refundId) &&
            (!evidence.requestId || (payload.remote_request_id ?? refundRequestId(delegation, evidence.requestId)) === evidence.requestId) &&
            (!evidence.externalReference || payload.remote_external_reference === evidence.externalReference) &&
            (!delegation || command.delegation_id === delegation.delegation_id) &&
            payload.payment_id === evidence.paymentId && payload.original_transaction_id === evidence.originalTransactionId &&
            payload.amount === evidence.amount && payload.currency === evidence.currency);
        }
      }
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
      settlement.metadata?.status !== 'succeeded' || settlement.metadata?.payment_id !== evidence.paymentId ||
      (evidence.requestId && settlement.metadata?.request_id && settlement.metadata.request_id !== evidence.requestId)) {
      return { kind: 'conflict' };
    }

    const originalDelegation = await pay.invoiceDelegations().where({
      connection_id: connectionId, delegation_id: settlement.delegation_id,
    }).first();
    if (!originalDelegation ||
      (delegation && delegation.delegation_id !== originalDelegation.delegation_id) ||
      (evidence.requestId && originalDelegation.remote_request_id &&
        evidence.requestId !== refundRequestId(originalDelegation, evidence.requestId)) ||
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
    if (awaitingIdentity.length && !legacyClaim) return deferAgainstOriginalSettlement(awaitingIdentity);
    if (legacyClaim) return { kind: 'legacy', verifiedCommand: verifiedLegacyCommand };
    // One command causes at most one refund, so a second lookalike is external.
    for (const { command_id } of unacknowledgedLegacy) {
      const claimed = await pay.transactionIdentities()
        .where({ connection_id: connectionId })
        .whereNot('transaction_id', evidence.transactionId)
        .whereRaw("metadata->>'legacy_refund_command_id' = ?", [command_id])
        .first('transaction_id');
      if (!claimed) return { kind: 'legacy', verifiedCommand: false, claimedCommandId: command_id };
    }
    return { kind: 'unmatched' };
  }
  if (claims.length !== 1 || legacyClaim) return { kind: 'conflict' };

  const [{ command, attempt, payload }] = claims;
  if (!payload.remote_refund_id || payload.remote_transaction_id !== evidence.transactionId ||
    !compatibleRefundIdentity(acknowledgedRefundIdentity(payload, refundRequestId(delegation, evidence.requestId)), evidence) ||
    command.idempotency_key !== adjustmentRefundCommandKey(attempt) || payload.initiator_reference !== command.idempotency_key ||
    evidence.transactionId === evidence.originalTransactionId || !Number.isSafeInteger(evidence.amount) ||
    evidence.amount <= 0) {
    return { kind: 'conflict' };
  }
  // Command replay may see the same incomplete envelope after acknowledgment.
  // Keep it deferred until evidence supplies a request to validate.
  if (!evidence.requestId) return deferAgainstOriginalSettlement(claims, attempt);
  const pinnedRequestId = refundRequestId(delegation, evidence.requestId);
  if (!delegation || (pinnedRequestId && pinnedRequestId !== evidence.requestId)) {
    return { kind: 'conflict' };
  }

  const adjustment = await ledger.adjustments().findOne({ adjustment_id: attempt.adjustment_id, connection_id: connectionId });
  if (!adjustment || adjustment.mode === 'credit' || command.delegation_id !== delegation.delegation_id ||
    (payload.remote_request_id ?? pinnedRequestId) !== evidence.requestId ||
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
