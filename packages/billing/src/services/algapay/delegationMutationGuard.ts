import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import {
  algapayTables, tenantDb,
  type AlgapayAttemptReservationRow,
  type AlgapayCommandOutboxRow,
  type AlgapayConnectionRow,
  type AlgapayConnectionStateJson,
  type AlgapayDelegationCoordinationStateJson,
  type AlgapayInvoiceDelegationRow,
  type AlgapayOutsideSettlementMismatch,
} from '@alga-psa/db';
import type { PaymentRequest } from '@alga-psa/shared/lib/algapay';
import { computeBalanceDue } from '../../lib/balanceDue';
import {
  listOutstandingInvoicePaymentLinks,
} from '../accountingSync/invoiceTerminalStatusHandlers';
import type { AlgapayDelegationReconciliationPatch } from './connectionStore';
import { hasAlgaPayExternalRefundHold } from './externalRefundHold';
import { isValidAlgaPayHostedUrl } from './publishPolicy';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import { createKnexAlgaPaySyncTx } from './syncStore';
import { ALGAPAY_PROVIDER, isAlgaPayConnectionUsable } from './types';

const OPERATION_PAYMENT_REQUEST_PUBLISH = 'payment_request.publish';

/**
 * Single canonical mutation guard and coordination state machine for AlgaPay-delegated
 * invoices (plan pl-9b55ce36, slice S9, feature F007).
 *
 * Architectural invariants:
 *  - Runs strictly inside the caller's existing `Knex.Transaction` (`trx`).
 *  - ZERO remote HTTP calls inside the transaction.
 *  - ZERO nested `knex.transaction(...)` calls.
 *  - Preserves the repository's lock ordering: caller holds `invoices` (`FOR UPDATE`) before
 *    invoking the guard; the guard locks `algapay_invoice_delegations` (`FOR UPDATE`), then
 *    `algapay_attempt_reservations`, and only if recording a discrepancy `algapay_connections`.
 *  - Fast-path no-op for non-delegated invoices (`{ delegated: false, allowed: true }`).
 *  - Active attempt reservations (`status IN ('reserved', 'confirmed')`) block conflicting
 *    mutations, while real outside settlements are ALWAYS accepted immediately, flagged on
 *    mismatch, and required to reconcile before authority renewal.
 *  - Shared CE + EE code with ZERO `ee/` imports.
 *
 * AlgaPay dependency (S12): AlgaPay v1 has no checkout-cancellation endpoint;
 * withdrawing a payment request does not cancel an already-open hosted checkout
 * and returns 409 `active_collection_attempt` while a checkout is active. PSA
 * therefore invalidates stale hosted links locally on every pending balance
 * change. AlgaPay must cancel obsolete checkout sessions or reject their
 * authorization against the current request revision and collection authority.
 */

export const ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND = 'payment_request.amend';
export const ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW = 'payment_request.withdraw';
export const ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW = 'payment_request.renew';
export const ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS = 'payment_request.read_status';

const MAX_STORED_MISMATCHES = 50;
const MAX_STORED_DISCREPANCIES = 100;

export type AlgaPayInvoiceMutationKind =
  | 'credit_apply'
  | 'credit_reversal'
  | 'outside_payment'
  | 'payment_reversal'
  | 'refund'
  | 'void'
  | 'unfinalize'
  | 'hard_delete'
  | 'manual_item_edit'
  | 'header_edit'
  | 'tax_source_change'
  | 'status_change';

export type AlgaPayDelegationBlockCode =
  | 'active_attempt_reservation'
  | 'payment_pending'
  | 'remote_already_settled'
  | 'delegated_delete_forbidden'
  | 'unfinalize_revocation_pending'
  | 'incompatible_delegated_edit'
  | 'delegation_state_conflict';

export class AlgaPayDelegationMutationBlockedError extends Error {
  readonly code: AlgaPayDelegationBlockCode;
  readonly delegationId: string;
  readonly connectionId: string;
  readonly pendingRevocationQueued: boolean;
  readonly commandId: string | null;

  constructor(init: {
    code: AlgaPayDelegationBlockCode;
    message: string;
    delegationId: string;
    connectionId: string;
    pendingRevocationQueued?: boolean;
    commandId?: string | null;
  }) {
    super(init.message);
    this.name = 'AlgaPayDelegationMutationBlockedError';
    this.code = init.code;
    this.delegationId = init.delegationId;
    this.connectionId = init.connectionId;
    this.pendingRevocationQueued = Boolean(init.pendingRevocationQueued);
    this.commandId = init.commandId ?? null;
  }
}

export function isAlgaPayDelegationBlockedError(
  error: unknown,
): error is AlgaPayDelegationMutationBlockedError {
  return error instanceof AlgaPayDelegationMutationBlockedError;
}

export interface AlgaPayDelegationMutationGuardInput {
  trx: Knex.Transaction;
  tenant: string;
  invoiceId: string;
  mutationKind: AlgaPayInvoiceMutationKind;
  /** The worker is resolving the locked initial publication hold. */
  initialCreditResolution?: boolean;
  /** Post-mutation (or current) invoice total in integer minor units. */
  totalAmount?: number;
  /** Post-mutation (or current) applied credit in integer minor units. */
  creditApplied?: number;
  /** Post-mutation (or current) net paid amount in integer minor units. */
  totalPaid?: number;
  /** Verified balance before applying the proposed credit, under the invoice lock. */
  currentBalanceDue?: number;
  /** Target status for `status_change` mutations (e.g. 'cancelled', 'paid', 'overdue', 'draft'). */
  targetStatus?: string | null;
  /** Non-PII metadata for real outside settlements (`outside_payment`). */
  outsidePayment?: {
    paymentId?: string | null;
    method?: string | null;
    amountMinor: number;
  };
  /** A Stripe refund already occurred and must be posted, even during a reservation. */
  providerConfirmedRefund?: boolean;
  /** Optional updated ISO calendar due date (`YYYY-MM-DD`) for compatible due-date amendments. */
  dueDate?: string | null;
  /** True when a finalized header edit changes incompatible structural terms (profile/method/currency). */
  incompatibleHeaderChange?: boolean;
  /** Non-PII operator/system reason (sanitized before persisting). */
  reason?: string | null;
  /** Acting internal user ID (converted to an opaque non-PII initiator reference). */
  actorUserId?: string | null;
  /** Optional clock override for deterministic tests. */
  now?: Date;
}

export type AlgaPayDelegationMutationGuardBlockedResult = {
  delegated: true;
  allowed: false;
  delegationId: string;
  connectionId: string;
  code: AlgaPayDelegationBlockCode;
  message: string;
  pendingRevocationQueued?: boolean;
  commandId?: string | null;
};

export type AlgaPayDelegationMutationGuardResult =
  | {
      delegated: false;
      allowed: true;
    }
  | {
      delegated: true;
      allowed: true;
      delegationId: string;
      connectionId: string;
      action:
        | 'noop'
        | 'amended_pre_publish'
        | 'withdrawn_pre_publish'
        | 'enqueued_amend'
        | 'enqueued_withdraw'
        | 'queued_authority_update'
        | 'flagged_reconciliation';
      commandId?: string | null;
      pendingAmountMinor: number | null;
      effectiveAmountMinor: number | null;
      reconciliationRequired: boolean;
      mismatchCode?: string | null;
    }
  | AlgaPayDelegationMutationGuardBlockedResult;

/**
 * Type guard that narrows blocked results cleanly under both strictNullChecks:true and false
 * (e.g. ee/server tsconfig).
 */
export function isAlgaPayDelegationGuardBlocked(
  result: AlgaPayDelegationMutationGuardResult,
): result is AlgaPayDelegationMutationGuardBlockedResult {
  return result.allowed === false;
}

export interface AlgaPayRenewalPreconditionResult {
  allowed: boolean;
  code?:
    | 'repayment_collection_held'
    | 'renewal_terminal_state'
    | 'renewal_awaiting_remote_publish'
    | 'renewal_blocked_active_reservation'
    | 'renewal_blocked_outside_settlement_mismatch'
    | 'renewal_blocked_reconciliation_required'
    | 'renewal_blocked_unreconciled_changes';
  message?: string;
}

export interface AlgaPayVoidBlocker {
  code: 'active_attempt_reservation' | 'remote_already_settled';
  message: string;
}

// ── Pure Helpers ─────────────────────────────────────────────────────────────

export function parseMinorAmount(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? Math.round(num) : null;
}

/** Read the posted AlgaPay portion of the ledger while holding the invoice lock. */
export async function readPostedAlgaPayAmount(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<number> {
  const ledger = algapayTables(trx, tenant);
  const delegation = await ledger.invoiceDelegations().where({ invoice_id: invoiceId }).first();
  if (delegation?.coordination_state?.repayment_manual_request_revision && delegation.remote_request_id) {
    const totals = await ledger.transactionIdentities().where({
      connection_id: delegation.connection_id, delegation_id: delegation.delegation_id,
    }).whereRaw("metadata->>'request_id' = ?", [delegation.remote_request_id])
      .whereNotNull('applied_at')
      .whereIn('transaction_kind', ['payment', 'payment_return'])
      .groupBy('transaction_kind')
      .select('transaction_kind').sum('amount_minor as total') as unknown as Array<{ transaction_kind: string; total: string }>;
    return Math.max(0, totals.reduce((amount, row) =>
      amount + (row.transaction_kind === 'payment' ? Number(row.total) : -Number(row.total)), 0));
  }
  const payments = await tenantDb(trx, tenant)
    .table('invoice_payments')
    .where({ invoice_id: invoiceId, payment_method: ALGAPAY_PROVIDER })
    .sum('amount as total')
    .first();
  return Number(payments?.total ?? 0);
}

export function normalizeCoordinationState(
  raw: unknown,
): AlgapayDelegationCoordinationStateJson {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return { ...(raw as AlgapayDelegationCoordinationStateJson) };
}

export function isDelegationAuthorityExpired(
  delegation: Pick<AlgapayInvoiceDelegationRow, 'authority_expires_at' | 'state'>,
  now: Date,
): boolean {
  const normalizedState = String(delegation.state ?? '').trim().toLowerCase();
  if (normalizedState === 'expired') return true;
  if (!delegation.authority_expires_at) return false;
  const expiryMs =
    delegation.authority_expires_at instanceof Date
      ? delegation.authority_expires_at.getTime()
      : Date.parse(String(delegation.authority_expires_at));
  return Number.isFinite(expiryMs) && expiryMs <= now.getTime();
}

export function hasUnresolvedOutsideSettlementMismatch(
  state: AlgapayDelegationCoordinationStateJson | null | undefined,
): boolean {
  const list = state?.outside_settlement_mismatches;
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some((entry) => !entry.reconciled_at);
}

/**
 * Derives a short opaque `initiator_reference` for remote withdraw/renew audit payloads
 * without transmitting raw emails, names, or raw database UUIDs directly.
 */
export function deriveAlgaPayInitiatorRef(actorUserId: string | null | undefined): string | undefined {
  const trimmed = actorUserId?.trim();
  if (!trimmed) return undefined;
  const hash = createHash('sha256').update(`algapay:initiator:${trimmed}`).digest('hex').slice(0, 24);
  return `usr_${hash}`;
}

export function buildAlgaPayAmendIdempotencyKey(
  delegationId: string,
  localChangeVersion: number,
  amountMinor?: number,
  dueDate?: string | null,
): string {
  const amtPart = amountMinor !== undefined ? `a${amountMinor}` : 'ak';
  const duePart = dueDate ? `d${dueDate}` : 'dk';
  return `amend:${delegationId}:v${localChangeVersion}:${amtPart}:${duePart}`;
}

export function buildAlgaPayWithdrawIdempotencyKey(
  delegationId: string,
  revision: number,
  localChangeVersion: number,
): string {
  return `withdraw:${delegationId}:r${revision}:v${localChangeVersion}`;
}

export function buildAlgaPayRenewIdempotencyKey(
  delegationId: string,
  revision: number,
  nonce: string,
): string {
  return `renew:${delegationId}:r${revision}:${nonce}`;
}

export function buildAlgaPayReadStatusIdempotencyKey(
  delegationId: string,
  nonce: string,
): string {
  return `read_status:${delegationId}:${nonce}`;
}

/**
 * Pure pre-renewal reconciliation gate shared by `payment_request.renew` outbox handler,
 * staff renew actions, and unit tests.
 *
 * Enforces CONTRACT.md & PRD:
 *  - Never renew terminal (`paid`, `withdrawn`) or unpublished delegations.
 *  - Never renew while an active attempt reservation (`reserved` | `confirmed`) exists.
 *  - Never renew while an unresolved outside-settlement mismatch or `reconciliation_required` holds.
 *  - Never renew while local changes or pending `publish`/`amend`/`withdraw` commands remain unsynced.
 */
export function evaluateRenewalPreconditions(input: {
  delegation: Pick<
    AlgapayInvoiceDelegationRow,
    'state' | 'remote_request_id' | 'effective_amount_minor' | 'pending_amount_minor' | 'coordination_state'
  >;
  activeReservations: ReadonlyArray<Pick<AlgapayAttemptReservationRow, 'status'>>;
  openCommands: ReadonlyArray<Pick<AlgapayCommandOutboxRow, 'operation' | 'status' | 'command_id'>>;
  ignoreCommandId?: string;
}): AlgaPayRenewalPreconditionResult {
  const { delegation, activeReservations, openCommands, ignoreCommandId } = input;
  const state = String(delegation.state ?? '').trim().toLowerCase();

  if (delegation.coordination_state?.repayment_hold_adjustment_id) {
    return {
      allowed: false,
      code: 'repayment_collection_held',
      message: 'Repayment requires a fresh manual payment request.',
    };
  }

  if (state === 'paid' || state === 'withdrawn') {
    return {
      allowed: false,
      code: 'renewal_terminal_state',
      message: `Cannot renew AlgaPay collection authority when the payment request is already ${state}.`,
    };
  }

  if (!delegation.remote_request_id) {
    return {
      allowed: false,
      code: 'renewal_awaiting_remote_publish',
      message: 'Cannot renew AlgaPay collection authority before initial publication completes.',
    };
  }

  const hasActiveRes = activeReservations.some(
    (r) => r.status === 'reserved' || r.status === 'confirmed',
  );
  if (hasActiveRes) {
    return {
      allowed: false,
      code: 'renewal_blocked_active_reservation',
      message:
        'Cannot renew AlgaPay collection authority while an active collection attempt reservation is in progress.',
    };
  }

  const coord = normalizeCoordinationState(delegation.coordination_state);
  if (hasUnresolvedOutsideSettlementMismatch(coord)) {
    return {
      allowed: false,
      code: 'renewal_blocked_outside_settlement_mismatch',
      message:
        'Cannot renew AlgaPay collection authority until the outside payment discrepancy has been reconciled.',
    };
  }

  if (coord.reconciliation_required === true) {
    return {
      allowed: false,
      code: 'renewal_blocked_reconciliation_required',
      message:
        'Cannot renew AlgaPay collection authority until local and remote balances are reconciled.',
    };
  }

  const blockingOps = new Set([
    OPERATION_PAYMENT_REQUEST_PUBLISH,
    ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
    ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  ]);
  const hasPendingMutationCommand = openCommands.some(
    (c) =>
      c.command_id !== ignoreCommandId &&
      (c.status === 'pending' || c.status === 'in_flight') &&
      blockingOps.has(c.operation),
  );
  if (
    hasPendingMutationCommand ||
    coord.pending_action === 'amend_pending' ||
    coord.pending_action === 'withdraw_pending'
  ) {
    return {
      allowed: false,
      code: 'renewal_blocked_unreconciled_changes',
      message:
        'Cannot renew AlgaPay collection authority while local invoice changes are still pending sync.',
    };
  }

  const effective = parseMinorAmount(delegation.effective_amount_minor);
  const pending = parseMinorAmount(delegation.pending_amount_minor);
  if (pending !== null && (effective === null || pending !== effective)) {
    return {
      allowed: false,
      code: 'renewal_blocked_unreconciled_changes',
      message:
        'Cannot renew AlgaPay collection authority while pending balance differs from the effective AlgaPay balance.',
    };
  }

  return { allowed: true };
}

/**
 * Merges canonical remote `PaymentRequest` fields into a reconciliation patch while
 * preserving unresolved outside-settlement mismatches and newer local pending changes.
 */
export function buildDelegationPatchFromRemoteRequest(
  existing: Pick<
    AlgapayInvoiceDelegationRow,
    'effective_amount_minor' | 'pending_amount_minor' | 'coordination_state' | 'writer_generation'
  > | null,
  remote: PaymentRequest,
  nowIso: string,
  options: {
    writerGeneration?: number;
    clearAmendPending?: boolean;
    clearWithdrawPending?: boolean;
    fromRenew?: boolean;
    blockedReasonOverride?: string | null;
    markReconciliationRequired?: boolean;
  } = {},
): AlgapayDelegationReconciliationPatch {
  const prevCoord = normalizeCoordinationState(existing?.coordination_state);
  const prevPending = parseMinorAmount(existing?.pending_amount_minor);
  const remoteEffective = remote.state === 'withdrawn' ? 0 : remote.amount_remaining;
  const unresolvedMismatch = hasUnresolvedOutsideSettlementMismatch(prevCoord);

  if (prevCoord.repayment_hold_adjustment_id) {
    const reconciliationRequired = Boolean(prevCoord.reconciliation_required || options.markReconciliationRequired);
    return {
      remote_request_id: remote.request_id,
      hosted_url: null,
      revision: remote.revision,
      state: remote.state,
      authority_expires_at: new Date(remote.collection.authority_until),
      ...(options.writerGeneration !== undefined ? { writer_generation: options.writerGeneration } : {}),
      effective_amount_minor: remoteEffective,
      coordination_state: {
        ...prevCoord,
        reconciliation_required: reconciliationRequired,
        blocked_reason: options.blockedReasonOverride ?? prevCoord.blocked_reason,
        repayment_remote_status: {
          adjustment_id: prevCoord.repayment_hold_adjustment_id,
          revision: remote.revision,
          state: remote.state,
          currency: remote.currency,
          amount_paid: remote.amount_paid,
          amount_remaining: remote.amount_remaining,
          active_attempt_id: remote.active_attempt_id,
        },
        last_reconciled_at: nowIso,
      },
    };
  }

  let nextPendingAmount: number | null = prevPending;
  let nextPendingAction = prevCoord.pending_action ?? null;
  let nextBlockedReason = prevCoord.blocked_reason ?? null;
  let nextReconciliationRequired = Boolean(prevCoord.reconciliation_required);

  if (remote.state === 'withdrawn') {
    if (prevPending !== null && prevPending > 0 && nextPendingAction !== 'withdraw_pending') {
      nextReconciliationRequired = true;
      nextPendingAction = 'reconciliation_required';
      nextBlockedReason = 'withdrawn_with_local_balance';
    } else if (nextPendingAction === 'withdraw_pending' || options.clearWithdrawPending || prevPending === 0) {
      nextPendingAmount = null;
      if (!unresolvedMismatch && !nextReconciliationRequired) {
        nextPendingAction = null;
        nextBlockedReason = null;
      } else {
        nextPendingAction = 'reconciliation_required';
      }
    }
  } else if (remote.state === 'paid') {
    const hadConflictingLocal =
      nextPendingAction === 'withdraw_pending' ||
      nextPendingAction === 'amend_pending' ||
      (prevPending !== null && prevPending > 0);
    if (hadConflictingLocal || options.markReconciliationRequired) {
      nextReconciliationRequired = true;
      nextPendingAction = 'reconciliation_required';
      nextBlockedReason = options.blockedReasonOverride ?? 'remote_already_settled';
    } else if (prevPending === 0) {
      nextPendingAmount = null;
      if (nextPendingAction === 'amend_pending' && !unresolvedMismatch && !nextReconciliationRequired) {
        nextPendingAction = null;
      }
    }
  } else {
    // open, partially_paid, collection_pending, expired
    if (prevPending !== null && prevPending === remoteEffective) {
      nextPendingAmount = null;
      if (nextPendingAction === 'amend_pending' || options.clearAmendPending) {
        if (!unresolvedMismatch && !nextReconciliationRequired) {
          nextPendingAction = null;
          nextBlockedReason = null;
        } else {
          nextPendingAction = 'reconciliation_required';
        }
      }
    }
    if (options.fromRenew) {
      if (nextPendingAction === 'authority_update_pending') {
        nextPendingAction = unresolvedMismatch || nextReconciliationRequired ? 'reconciliation_required' : null;
      }
      if (!unresolvedMismatch && !nextReconciliationRequired) {
        nextBlockedReason = null;
      }
    }
  }

  if (options.markReconciliationRequired) {
    nextReconciliationRequired = true;
    nextPendingAction = 'reconciliation_required';
  }
  if (options.blockedReasonOverride !== undefined) {
    nextBlockedReason = options.blockedReasonOverride;
  }

  const nextCoord: AlgapayDelegationCoordinationStateJson = {
    ...prevCoord,
    pending_action: nextPendingAction,
    blocked_reason: nextBlockedReason,
    reconciliation_required: nextReconciliationRequired,
    remote_amount_paid_minor: remote.amount_paid,
    remote_amount_remaining_minor: remote.amount_remaining,
    last_reconciled_at: nowIso,
  };

  const hasPendingBalanceDrift =
    nextPendingAmount !== null &&
    (remoteEffective === null || nextPendingAmount !== remoteEffective);
  const blocksHostedCheckout =
    hasPendingBalanceDrift ||
    nextPendingAction === 'amend_pending' ||
    nextPendingAction === 'withdraw_pending' ||
    nextPendingAction === 'reconciliation_required' ||
    nextPendingAction === 'authority_update_pending' ||
    nextReconciliationRequired ||
    remote.state === 'paid' ||
    remote.state === 'withdrawn';
  const safeHostedUrl =
    !blocksHostedCheckout && isValidAlgaPayHostedUrl(remote.hosted_url)
      ? remote.hosted_url
      : undefined;

  return {
    remote_request_id: remote.request_id,
    ...(safeHostedUrl ? { hosted_url: safeHostedUrl } : {}),
    revision: remote.revision,
    state: remote.state,
    authority_expires_at: new Date(remote.collection.authority_until),
    ...(options.writerGeneration !== undefined ? { writer_generation: options.writerGeneration } : {}),
    effective_amount_minor: remoteEffective,
    pending_amount_minor: nextPendingAmount,
    coordination_state: nextCoord,
  };
}

/**
 * Merges a `payment_request.*` lifecycle event payload into a reconciliation patch.
 */
export function buildDelegationPatchFromLifecycleEvent(
  existing: Pick<
    AlgapayInvoiceDelegationRow,
    'effective_amount_minor' | 'pending_amount_minor' | 'coordination_state'
  >,
  payload: {
    request_id: string;
    revision: number;
    state: string;
    amount: number;
    amount_remaining: number;
    authority_until: string;
  },
  nowIso: string,
): AlgapayDelegationReconciliationPatch {
  const prevCoord = normalizeCoordinationState(existing.coordination_state);
  const prevPending = parseMinorAmount(existing.pending_amount_minor);
  const remoteEffective = payload.state === 'withdrawn' ? 0 : payload.amount_remaining;
  const remotePaid = Math.max(0, payload.amount - payload.amount_remaining);
  const unresolvedMismatch = hasUnresolvedOutsideSettlementMismatch(prevCoord);

  if (prevCoord.repayment_hold_adjustment_id) {
    // Lifecycle events omit the active attempt and may be replayed out of order.
    return {
      remote_request_id: payload.request_id,
      hosted_url: null,
      revision: payload.revision,
      state: payload.state,
      effective_amount_minor: remoteEffective,
    };
  }

  let nextPendingAmount = prevPending;
  let nextPendingAction = prevCoord.pending_action ?? null;
  let nextBlockedReason = prevCoord.blocked_reason ?? null;
  let nextReconciliationRequired = Boolean(prevCoord.reconciliation_required);

  if (payload.state === 'withdrawn') {
    if (prevPending !== null && prevPending > 0 && nextPendingAction !== 'withdraw_pending') {
      nextReconciliationRequired = true;
      nextPendingAction = 'reconciliation_required';
      nextBlockedReason = 'withdrawn_with_local_balance';
    } else if (nextPendingAction === 'withdraw_pending' || prevPending === 0) {
      nextPendingAmount = null;
      if (!unresolvedMismatch && !nextReconciliationRequired) {
        nextPendingAction = null;
        nextBlockedReason = null;
      } else {
        nextPendingAction = 'reconciliation_required';
      }
    }
  } else if (payload.state === 'paid') {
    if (
      nextPendingAction === 'withdraw_pending' ||
      nextPendingAction === 'amend_pending' ||
      (prevPending !== null && prevPending > 0)
    ) {
      nextReconciliationRequired = true;
      nextPendingAction = 'reconciliation_required';
      nextBlockedReason = 'remote_already_settled';
    } else if (prevPending === 0) {
      nextPendingAmount = null;
    }
  } else if (prevPending !== null && prevPending === remoteEffective) {
    nextPendingAmount = null;
    if (nextPendingAction === 'amend_pending') {
      if (!unresolvedMismatch && !nextReconciliationRequired) {
        nextPendingAction = null;
        nextBlockedReason = null;
      } else {
        nextPendingAction = 'reconciliation_required';
      }
    }
  }

  const nextCoord: AlgapayDelegationCoordinationStateJson = {
    ...prevCoord,
    pending_action: nextPendingAction,
    blocked_reason: nextBlockedReason,
    reconciliation_required: nextReconciliationRequired,
    remote_amount_paid_minor: remotePaid,
    remote_amount_remaining_minor: payload.amount_remaining,
    last_reconciled_at: nowIso,
  };

  return {
    remote_request_id: payload.request_id,
    revision: payload.revision,
    state: payload.state,
    authority_expires_at: new Date(payload.authority_until),
    effective_amount_minor: remoteEffective,
    pending_amount_minor: nextPendingAmount,
    coordination_state: nextCoord,
  };
}

// ── Internal Transaction Helpers ─────────────────────────────────────────────

async function appendConnectionDiscrepancyInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  input: {
    code: string;
    entityType: 'delegation' | 'event' | 'command' | 'snapshot';
    entityRef: string;
    detail: string;
  },
  now: Date,
): Promise<void> {
  const conn = await tenantDb(trx, tenant)
    .table<AlgapayConnectionRow>('algapay_connections')
    .where({ connection_id: connectionId })
    .forUpdate()
    .first();
  if (!conn) return;

  const prevCaps: AlgapayConnectionStateJson = (conn.capabilities ?? {}) as AlgapayConnectionStateJson;
  const prevSync = prevCaps.sync ?? {};
  const existing = Array.isArray(prevSync.discrepancies) ? prevSync.discrepancies : [];
  const nextEntry = {
    code: sanitizeSyncErrorCode(input.code),
    entity_type: input.entityType,
    entity_ref: sanitizeSyncDetail(input.entityRef, 128),
    detail: sanitizeSyncDetail(input.detail),
    detected_at: now.toISOString(),
  };

  const byKey = new Map<string, typeof nextEntry>();
  for (const item of existing) {
    byKey.set(`${item.code}|${item.entity_type}|${item.entity_ref}`, item);
  }
  byKey.set(`${nextEntry.code}|${nextEntry.entity_type}|${nextEntry.entity_ref}`, nextEntry);
  const merged = [...byKey.values()];
  const bounded =
    merged.length > MAX_STORED_DISCREPANCIES
      ? merged.slice(merged.length - MAX_STORED_DISCREPANCIES)
      : merged;

  await tenantDb(trx, tenant)
    .table<AlgapayConnectionRow>('algapay_connections')
    .where({ connection_id: connectionId })
    .update({
      capabilities: JSON.stringify({
        ...prevCaps,
        sync: {
          ...prevSync,
          discrepancies: bounded,
        },
      }),
      updated_at: now,
    } as never);
}

function appendMismatch(
  prev: AlgapayOutsideSettlementMismatch[] | undefined,
  entry: AlgapayOutsideSettlementMismatch,
): AlgapayOutsideSettlementMismatch[] {
  const list = Array.isArray(prev) ? [...prev] : [];
  list.push(entry);
  if (list.length > MAX_STORED_MISMATCHES) {
    return list.slice(list.length - MAX_STORED_MISMATCHES);
  }
  return list;
}

async function cancelUnsentCommandsInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  commands: readonly AlgapayCommandOutboxRow[],
  operations: ReadonlySet<string>,
  errorCode: string,
  now: Date,
): Promise<void> {
  const unsentIds = commands
    .filter((c) => operations.has(c.operation)
      && (c.status === 'pending' || c.status === 'held_for_credit')
      && c.attempt_count === 0)
    .map((c) => c.command_id);
  if (unsentIds.length === 0) return;

  await tenantDb(trx, tenant)
    .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
    .where({ connection_id: connectionId })
    .whereIn('command_id', unsentIds)
    .update({
      status: 'cancelled',
      last_error_code: sanitizeSyncErrorCode(errorCode),
      completed_at: now,
      updated_at: now,
    } as never);
}

async function updateDelegationInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  delegationId: string,
  patch: AlgapayDelegationReconciliationPatch,
  now: Date,
): Promise<void> {
  const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
  await syncTx.updateDelegationReconciliation(tenant, connectionId, delegationId, patch);
}

function isValidDelegationRow(row: unknown): row is AlgapayInvoiceDelegationRow {
  if (!row || typeof row !== 'object') return false;
  const candidate = row as Record<string, unknown>;
  return (
    typeof candidate.delegation_id === 'string' &&
    candidate.delegation_id.length > 0 &&
    typeof candidate.connection_id === 'string' &&
    candidate.connection_id.length > 0
  );
}

async function lookupDelegationRow(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  forUpdate: boolean,
): Promise<AlgapayInvoiceDelegationRow | null> {
  const query = tenantDb(conn, tenant).table<AlgapayInvoiceDelegationRow>(
    'algapay_invoice_delegations',
  );
  const filtered = query.where({ invoice_id: invoiceId });
  const locked =
    forUpdate && typeof (filtered as { forUpdate?: unknown }).forUpdate === 'function'
      ? filtered.forUpdate()
      : filtered;
  const row = await locked.first();
  return isValidDelegationRow(row) ? row : null;
}

// ── Unlocked Fast-Fail Blocker for Void Paths ────────────────────────────────

/**
 * Unlocked fast-fail check invoked by `findLocalVoidBlocker`.
 * The authoritative check always runs under lock inside `voidInvoiceLocally` via
 * `guardAlgaPayDelegatedInvoiceMutationInTx`.
 */
export async function findAlgaPayVoidBlocker(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  options: { forUpdate?: boolean } = {},
): Promise<AlgaPayVoidBlocker | null> {
  const delegation = await lookupDelegationRow(knex, tenant, invoiceId, options.forUpdate === true);
  if (!delegation) return null;

  const reservationQuery = tenantDb(knex, tenant)
    .table<AlgapayAttemptReservationRow>('algapay_attempt_reservations')
    .where({
      connection_id: delegation.connection_id,
      delegation_id: delegation.delegation_id,
    })
    .whereIn('status', ['reserved', 'confirmed']);
  const lockedReservationQuery =
    options.forUpdate === true &&
    typeof (reservationQuery as { forUpdate?: unknown }).forUpdate === 'function'
      ? reservationQuery.forUpdate()
      : reservationQuery;
  const activeReservation = await lockedReservationQuery.first('reservation_id');
  if (activeReservation) {
    return {
      code: 'active_attempt_reservation',
      message:
        'This invoice has an active AlgaPay collection attempt in progress. Wait for the attempt to finish and reconcile before voiding.',
    };
  }

  const state = String(delegation.state ?? '').trim().toLowerCase();
  if (state === 'paid') {
    return {
      code: 'remote_already_settled',
      message:
        'This invoice has already been settled in AlgaPay. Reconcile the payment before voiding.',
    };
  }

  return null;
}

// ── Single Canonical Delegation Mutation Guard ───────────────────────────────

/**
 * Single canonical mutation guard for every local, accounting-sync, REST, bulk, and
 * webhook mutation path on an invoice.
 *
 * Caller MUST hold an active `Knex.Transaction` (`trx`) with the target `invoices` row
 * locked `FOR UPDATE`.
 */
export async function guardAlgaPayDelegatedInvoiceMutationInTx(
  input: AlgaPayDelegationMutationGuardInput,
): Promise<AlgaPayDelegationMutationGuardResult> {
  const { trx, tenant, invoiceId, mutationKind } = input;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  // 1. Lock delegation row for `(tenant, invoice_id)` — fast no-op when non-delegated.
  const delegation = await lookupDelegationRow(trx, tenant, invoiceId, true);
  if (!delegation) {
    return { delegated: false, allowed: true };
  }

  const delegationId = delegation.delegation_id;
  const connectionId = delegation.connection_id;

  // 2. Hard delete is ALWAYS refused for delegated invoices to preserve FK & audit integrity.
  if (mutationKind === 'hard_delete') {
    return {
      delegated: true,
      allowed: false,
      delegationId,
      connectionId,
      code: 'delegated_delete_forbidden',
      message:
        'Cannot delete an invoice delegated to AlgaPay. Void the invoice instead to withdraw collection and preserve audit history.',
    };
  }

  // 3. Load active attempt reservations, open commands, and connection on `trx`.
  const [activeReservations, openCommands, connection] = await Promise.all([
    tenantDb(trx, tenant)
      .table<AlgapayAttemptReservationRow>('algapay_attempt_reservations')
      .where({ connection_id: connectionId, delegation_id: delegationId })
      .whereIn('status', ['reserved', 'confirmed'])
      .forUpdate(),
    tenantDb(trx, tenant)
      .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
      .where({ connection_id: connectionId, delegation_id: delegationId })
      .whereIn('status', ['pending', 'in_flight', 'held_for_credit'])
      .orderBy('created_at', 'asc'),
    tenantDb(trx, tenant)
      .table<AlgapayConnectionRow>('algapay_connections')
      .where({ connection_id: connectionId })
      .first(),
  ]);

  const hasActiveReservation = activeReservations.length > 0;
  const normalizedState = String(delegation.state ?? '').trim().toLowerCase();
  const isWithdrawn = normalizedState === 'withdrawn';
  const isRemotePaid = normalizedState === 'paid';
  const isCollectionPending = normalizedState === 'collection_pending';
  const authorityExpired = isDelegationAuthorityExpired(delegation, now);
  const connectionUsable = Boolean(
    connection &&
      isAlgaPayConnectionUsable(connection) &&
      !connection.capabilities?.sync?.repair_required,
  );

  const publishCommands = openCommands.filter(
    (c) => c.operation === OPERATION_PAYMENT_REQUEST_PUBLISH,
  );
  const unsentPublish = publishCommands.find(
    (c) => (c.status === 'pending' || c.status === 'held_for_credit') && c.attempt_count === 0,
  );
  const sentOrInFlightPublish = publishCommands.some(
    (c) => c.status === 'in_flight' || c.attempt_count > 0,
  );
  const isHeldForCredit = unsentPublish?.status === 'held_for_credit';
  const isUnsentPrePublish =
    delegation.remote_request_id === null && Boolean(unsentPublish) && !sentOrInFlightPublish;

  const prevCoord = normalizeCoordinationState(delegation.coordination_state);
  const recoveredCredit = Boolean(prevCoord.initial_credit_resolved || prevCoord.initial_credit_released_to_direct);
  if (mutationKind === 'credit_apply' && (recoveredCredit || isHeldForCredit)) {
    // The caller holds the invoice lock also used to claim recovered Stripe
    // collection. Check for the EE tables without aborting a CE transaction.
    const { rows: [tables] } = await trx.raw(
      `SELECT to_regclass('public.invoice_autopay_attempts') IS NOT NULL AS has_attempts,
              to_regclass('public.invoice_payment_links') IS NOT NULL AS has_links,
              to_regclass('public.payment_webhook_events') IS NOT NULL AS has_payment_events`,
    );
    const directDebit = tables?.has_attempts && await tenantDb(trx, tenant).table('invoice_autopay_attempts')
      .where({ invoice_id: invoiceId, status: 'processing' })
      .modify((attempt) => {
        if (!input.initialCreditResolution || !isHeldForCredit || recoveredCredit) return;
        // The recovered invoice retains the existing processing hold. Only
        // initial automatic drawdown can proceed past an unmarked attempt.
        attempt.where((marked) => marked.whereNotNull('payment_intent_id')
          // Missing columns on a pre-migration schema leave the old hold intact.
          .orWhereRaw("to_jsonb(invoice_autopay_attempts)->'submission_pending' IS DISTINCT FROM 'null'::jsonb")
          .orWhereRaw("to_jsonb(invoice_autopay_attempts)->'submission_reservation' IS DISTINCT FROM 'null'::jsonb")
          .orWhereNot({ provider_type: 'stripe' }).orWhere({ failure_code: 'stripe_observation_unrecorded' })
          // A submitted bank debit marks its own column and leaves the card markers empty.
          .orWhereRaw("to_jsonb(invoice_autopay_attempts)->>'stripe_submission_started_at' IS NOT NULL")
          .modify((evidence) => {
            if (!tables.has_payment_events) return;
            evidence.orWhereExists(tenantDb(trx, tenant).table('payment_webhook_events')
              .where({ provider_type: 'stripe', event_type: 'payment_intent.succeeded' })
              .whereRaw("event_data #>> '{data,object,metadata,autopay_attempt_id}' = invoice_autopay_attempts.attempt_id::text")
              .select('event_id'));
          }));
      }).first('attempt_id');
    const checkout = tables?.has_links && await listOutstandingInvoicePaymentLinks(trx, tenant, invoiceId).first('link.link_id');
    if (directDebit || checkout) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'payment_pending',
        message: 'Wait for the direct payment or Checkout session to finish before applying credit.',
      };
    }
  }

  const isPaymentPending = isCollectionPending || Boolean(prevCoord.pending_payment);
  if (
    isPaymentPending &&
    (mutationKind === 'status_change' || mutationKind === 'header_edit') &&
    String(input.targetStatus ?? '').trim().toLowerCase() === 'overdue'
  ) {
    return {
      delegated: true,
      allowed: false,
      delegationId,
      connectionId,
      code: 'payment_pending',
      message: 'Cannot mark this invoice overdue while an AlgaPay payment is pending settlement.',
    };
  }
  const effectiveAmountMinor = parseMinorAmount(delegation.effective_amount_minor);
  const nextChangeVersion = (Number(prevCoord.pending_local_change_version ?? 0) || 0) + 1;
  const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
  const initiatorRef = deriveAlgaPayInitiatorRef(input.actorUserId);

  const totalAmount = Math.round(Number(input.totalAmount ?? 0));
  const creditApplied = Math.round(Number(input.creditApplied ?? 0));
  const totalPaid = Math.round(Number(input.totalPaid ?? 0));
  const rawRemaining = totalAmount - creditApplied - totalPaid;
  const balanceDue = computeBalanceDue({ totalAmount, creditApplied, totalPaid });
  const providerConfirmedRefund = mutationKind === 'refund' && input.providerConfirmedRefund === true;
  const newBalanceDue = providerConfirmedRefund ? Math.max(0, balanceDue) : balanceDue;

  const enqueueAmend = async (params: {
    amount?: number;
    dueDate?: string | null;
    reason: string;
  }): Promise<AlgapayCommandOutboxRow> => {
    await syncTx.invalidateInvoiceCapApprovals?.(
      tenant,
      connectionId,
      delegationId,
      `invoice_${input.mutationKind}`,
    );
    await cancelUnsentCommandsInTx(
      trx,
      tenant,
      connectionId,
      openCommands.filter((cmd) => cmd.operation !== ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW ||
        cmd.payload?.requires_zero_balance !== false),
      new Set(params.amount && params.amount > 0
        ? [ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND, ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW]
        : [ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND]),
      'superseded_by_newer_mutation',
      now,
    );
    const idempotencyKey = buildAlgaPayAmendIdempotencyKey(
      delegationId,
      nextChangeVersion,
      params.amount,
      params.dueDate,
    );
    const payload: Record<string, unknown> = {
      version: 1,
      invoice_id: invoiceId,
      if_match_revision: delegation.revision,
      local_change_version: nextChangeVersion,
      reason: sanitizeSyncDetail(params.reason, 500),
      ...(params.amount !== undefined ? {
        amount: params.amount,
        expected_amount_paid: await readPostedAlgaPayAmount(trx, tenant, invoiceId),
      } : {}),
      ...(params.dueDate ? { due_date: params.dueDate } : {}),
    };
    const { command } = await syncTx.insertCommand(tenant, {
      connectionId,
      delegationId,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      idempotencyKey,
      payload,
      nextAttemptAt: now,
    });
    return command;
  };

  const enqueueWithdraw = async (reason: string): Promise<AlgapayCommandOutboxRow> => {
    await syncTx.invalidateInvoiceCapApprovals?.(
      tenant,
      connectionId,
      delegationId,
      `invoice_${input.mutationKind}`,
    );
    await cancelUnsentCommandsInTx(
      trx,
      tenant,
      connectionId,
      openCommands,
      new Set([ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND, ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW]),
      'superseded_by_withdrawal',
      now,
    );

    const idempotencyKey = buildAlgaPayWithdrawIdempotencyKey(
      delegationId,
      delegation.revision,
      nextChangeVersion,
    );
    const payload: Record<string, unknown> = {
      version: 1,
      invoice_id: invoiceId,
      if_match_revision: delegation.revision,
      local_change_version: nextChangeVersion,
      requires_zero_balance: !['void', 'unfinalize', 'status_change'].includes(mutationKind),
      reason: sanitizeSyncDetail(reason, 500) || 'invoice_withdrawn',
      ...(initiatorRef ? { initiator_reference: initiatorRef } : {}),
    };
    const { command } = await syncTx.insertCommand(tenant, {
      connectionId,
      delegationId,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      idempotencyKey,
      payload,
      nextAttemptAt: now,
    });
    return command;
  };

  const updateUnsentPublishAmount = async (nextAmount: number): Promise<void> => {
    if (!unsentPublish || isHeldForCredit) return;
    const updatedPayload = {
      ...(unsentPublish.payload ?? {}),
      amount: nextAmount,
    };
    await syncTx.updateCommand(tenant, connectionId, unsentPublish.command_id, {
      payload: updatedPayload,
    });
  };

  // 4. Real outside settlement: ALWAYS accepted immediately, never rejected!
  if (
    mutationKind === 'outside_payment' ||
    (mutationKind === 'status_change' && String(input.targetStatus ?? '').toLowerCase() === 'paid')
  ) {
    const paymentAmountMinor = Math.max(
      0,
      Math.round(Number(input.outsidePayment?.amountMinor ?? totalPaid)),
    );
    const isOverpayment = rawRemaining < 0;

    if (isWithdrawn && !hasActiveReservation && !isOverpayment) {
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'noop',
        pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    let mismatchCode: string | null = null;
    let discrepancyDetail = '';

    if (hasActiveReservation) {
      mismatchCode = 'outside_payment_active_reservation';
      discrepancyDetail =
        'Outside payment recorded while an AlgaPay collection attempt reservation is active; both records preserved for reconciliation.';
    } else if (isRemotePaid) {
      mismatchCode = 'remote_already_settled';
      discrepancyDetail =
        'Outside payment recorded on an invoice already settled in AlgaPay; both records preserved for reconciliation.';
    } else if (isOverpayment) {
      mismatchCode = 'outside_payment_overpayment';
      discrepancyDetail =
        'Outside payment exceeded the remaining invoice balance on a delegated invoice; reconciliation required.';
    } else if (isCollectionPending) {
      mismatchCode = 'outside_payment_collection_pending';
      discrepancyDetail =
        'Outside payment recorded while an AlgaPay collection is pending settlement; reconciliation required.';
    } else if (authorityExpired && !isHeldForCredit) {
      mismatchCode = 'outside_payment_authority_expired';
      discrepancyDetail =
        'Outside payment recorded after AlgaPay collection authority expired; reconcile before renewing.';
    } else if (!connectionUsable && !isHeldForCredit) {
      mismatchCode = 'outside_payment_connection_unavailable';
      discrepancyDetail =
        'Outside payment recorded while AlgaPay connection was offline or unavailable; reconcile before renewing.';
    }

    if (mismatchCode) {
      const mismatchRecord: AlgapayOutsideSettlementMismatch = {
        code: mismatchCode,
        payment_id: input.outsidePayment?.paymentId ?? null,
        method: input.outsidePayment?.method
          ? sanitizeSyncErrorCode(input.outsidePayment.method)
          : null,
        amount_minor: paymentAmountMinor,
        local_balance_after_minor: newBalanceDue,
        effective_amount_minor: effectiveAmountMinor,
        detected_at: nowIso,
        reconciled_at: null,
      };

      // If overpaid while remote is still open/unexpired and no active reservation, also
      // queue a withdrawal so AlgaPay stops collecting on top of the overpayment, while
      // keeping `reconciliation_required: true`!
      let commandId: string | null = null;
      if (
        mismatchCode === 'outside_payment_overpayment' &&
        !isWithdrawn &&
        !isRemotePaid &&
        !isCollectionPending &&
        !hasActiveReservation
      ) {
        if (isUnsentPrePublish) {
          await cancelUnsentCommandsInTx(
            trx,
            tenant,
            connectionId,
            openCommands,
            new Set([OPERATION_PAYMENT_REQUEST_PUBLISH]),
            'settled_outside_algapay',
            now,
          );
        } else if (connectionUsable && !authorityExpired) {
          const cmd = await enqueueWithdraw('settled_outside_algapay');
          commandId = cmd.command_id;
        }
      }

      const nextCoord: AlgapayDelegationCoordinationStateJson = {
        ...prevCoord,
        pending_action: 'reconciliation_required',
        pending_local_change_version: nextChangeVersion,
        blocked_reason: mismatchCode,
        reconciliation_required: true,
        outside_settlement_mismatches: appendMismatch(
          prevCoord.outside_settlement_mismatches,
          mismatchRecord,
        ),
        last_local_mutation_kind: 'outside_payment',
        last_local_mutation_at: nowIso,
      };

      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          ...(isUnsentPrePublish && mismatchCode === 'outside_payment_overpayment'
            ? { state: 'withdrawn', effective_amount_minor: 0 }
            : {}),
          pending_amount_minor: isHeldForCredit ? null : newBalanceDue,
          hosted_url: null,
          coordination_state: nextCoord,
        },
        now,
      );

      await appendConnectionDiscrepancyInTx(
        trx,
        tenant,
        connectionId,
        {
          code: mismatchCode,
          entityType: 'delegation',
          entityRef: delegationId,
          detail: discrepancyDetail,
        },
        now,
      );

      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'flagged_reconciliation',
        commandId,
        pendingAmountMinor: isHeldForCredit ? null : newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: true,
        mismatchCode,
      };
    }

    // Healthy, active, unexpired delegation, no active reservation, no overpayment.
    if (isUnsentPrePublish) {
      if (newBalanceDue === 0) {
        await cancelUnsentCommandsInTx(
          trx,
          tenant,
          connectionId,
          openCommands,
          new Set([OPERATION_PAYMENT_REQUEST_PUBLISH]),
          'settled_outside_algapay',
          now,
        );
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            state: 'withdrawn',
            effective_amount_minor: 0,
            pending_amount_minor: null,
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_local_change_version: nextChangeVersion,
              // A fully paid unpublished invoice has no remaining credit headroom.
              ...(isHeldForCredit && { initial_credit_resolved: true }),
              pending_action: null,
              blocked_reason: null,
              last_local_mutation_kind: 'outside_payment',
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'withdrawn_pre_publish',
          pendingAmountMinor: null,
          effectiveAmountMinor: 0,
          reconciliationRequired: Boolean(prevCoord.reconciliation_required),
        };
      }

      await updateUnsentPublishAmount(newBalanceDue);
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: isHeldForCredit ? null : newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_local_change_version: nextChangeVersion,
            last_local_mutation_kind: 'outside_payment',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'amended_pre_publish',
        commandId: unsentPublish?.command_id ?? null,
        pendingAmountMinor: isHeldForCredit ? null : newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    if (newBalanceDue === 0) {
      const cmd = await enqueueWithdraw(input.reason || 'settled_outside_algapay');
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: 0,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'withdraw_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: null,
            last_local_mutation_kind: 'outside_payment',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'enqueued_withdraw',
        commandId: cmd.command_id,
        pendingAmountMinor: 0,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    const cmd = await enqueueAmend({
      amount: newBalanceDue,
      reason: input.reason || 'outside_payment_recorded',
    });
    await updateDelegationInTx(
      trx,
      tenant,
      connectionId,
      delegationId,
      {
        pending_amount_minor: newBalanceDue,
        hosted_url: null,
        coordination_state: {
          ...prevCoord,
          pending_action: 'amend_pending',
          pending_local_change_version: nextChangeVersion,
          blocked_reason: null,
          last_local_mutation_kind: 'outside_payment',
          last_local_mutation_at: nowIso,
        },
      },
      now,
    );
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'enqueued_amend',
      commandId: cmd.command_id,
      pendingAmountMinor: newBalanceDue,
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  if (providerConfirmedRefund && (hasActiveReservation || isPaymentPending)) {
    await updateDelegationInTx(trx, tenant, connectionId, delegationId, {
      pending_amount_minor: newBalanceDue,
      hosted_url: null,
      coordination_state: {
        ...prevCoord,
        pending_action: 'reconciliation_required',
        pending_local_change_version: nextChangeVersion,
        blocked_reason: hasActiveReservation ? 'active_attempt_reservation' : 'collection_pending',
        reconciliation_required: true,
        last_local_mutation_kind: mutationKind,
        last_local_mutation_at: nowIso,
      },
    }, now);
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'flagged_reconciliation',
      pendingAmountMinor: newBalanceDue,
      effectiveAmountMinor,
      reconciliationRequired: true,
    };
  }

  // 5. Active attempt reservation blocks EVERY non-settlement conflicting mutation!
  if (hasActiveReservation) {
    return {
      delegated: true,
      allowed: false,
      delegationId,
      connectionId,
      code: 'active_attempt_reservation',
      message:
        'This invoice has an active AlgaPay collection attempt in progress. Wait for the attempt to complete and reconcile before modifying this invoice.',
    };
  }

  // A request status refresh can arrive before the payment's ledger event.
  if (mutationKind === 'credit_apply' && isPaymentPending) {
    return {
      delegated: true,
      allowed: false,
      delegationId,
      connectionId,
      code: 'delegation_state_conflict',
      message:
        'Cannot apply credit while an AlgaPay collection is pending settlement. Wait for settlement to complete.',
    };
  }

  if (prevCoord.repayment_hold_adjustment_id &&
      ['credit_apply', 'credit_reversal', 'refund', 'payment_reversal'].includes(mutationKind)) {
    await updateDelegationInTx(trx, tenant, connectionId, delegationId, {
      hosted_url: null,
      pending_amount_minor: newBalanceDue,
    }, now);
    return {
      delegated: true, allowed: true, delegationId, connectionId, action: 'noop',
      pendingAmountMinor: newBalanceDue, effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // Allow finance to apply partial or full credit while an outside-refund hold is
  // open (provided no active attempt reservation or pending payment blocks it) without
  // queueing remote mutations during the hold; releasing the hold resumes collection
  // for the net balance, withdraws a still-live remote request at zero, or queues
  // nothing when the remote request is already terminal.
  if (mutationKind === 'credit_apply' && await hasAlgaPayExternalRefundHold(trx, tenant, invoiceId)) {
    await updateDelegationInTx(trx, tenant, connectionId, delegationId, {
      hosted_url: null,
      pending_amount_minor: newBalanceDue,
    }, now);
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'noop',
      pendingAmountMinor: newBalanceDue,
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // A withdrawal can have completed remotely before this balance was restored.
  if (isWithdrawn && newBalanceDue > 0 && ['payment_reversal', 'refund', 'credit_reversal'].includes(mutationKind)) {
    await updateDelegationInTx(trx, tenant, connectionId, delegationId, {
      pending_amount_minor: newBalanceDue,
      hosted_url: null,
      coordination_state: {
        ...prevCoord,
        pending_local_change_version: nextChangeVersion,
        pending_action: 'reconciliation_required',
        blocked_reason: 'withdrawn_with_local_balance',
        reconciliation_required: true,
      },
    }, now);
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'flagged_reconciliation',
      pendingAmountMinor: newBalanceDue,
      effectiveAmountMinor,
      reconciliationRequired: true,
    };
  }

  if (isWithdrawn) {
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'noop',
      pendingAmountMinor: null,
      effectiveAmountMinor: effectiveAmountMinor ?? 0,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // 7. Void / Cancel (`void` or `status_change` -> `cancelled`).
  if (
    mutationKind === 'void' ||
    (mutationKind === 'status_change' && String(input.targetStatus ?? '').toLowerCase() === 'cancelled')
  ) {
    if (isRemotePaid) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'remote_already_settled',
        message:
          'This invoice has already been settled in AlgaPay. Reconcile the payment before voiding.',
      };
    }

    if (isUnsentPrePublish) {
      await cancelUnsentCommandsInTx(
        trx,
        tenant,
        connectionId,
        openCommands,
        new Set([
          OPERATION_PAYMENT_REQUEST_PUBLISH,
          ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
        ]),
        'invoice_voided',
        now,
      );
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          state: 'withdrawn',
          effective_amount_minor: 0,
          pending_amount_minor: null,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_local_change_version: nextChangeVersion,
            pending_action: null,
            blocked_reason: null,
            last_local_mutation_kind: 'void',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'withdrawn_pre_publish',
        pendingAmountMinor: null,
        effectiveAmountMinor: 0,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    const cmd = await enqueueWithdraw(input.reason || 'invoice_voided');
    await updateDelegationInTx(
      trx,
      tenant,
      connectionId,
      delegationId,
      {
        pending_amount_minor: 0,
        hosted_url: null,
        coordination_state: {
          ...prevCoord,
          pending_action: 'withdraw_pending',
          pending_local_change_version: nextChangeVersion,
          blocked_reason: null,
          last_local_mutation_kind: 'void',
          last_local_mutation_at: nowIso,
        },
      },
      now,
    );
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'enqueued_withdraw',
      commandId: cmd.command_id,
      pendingAmountMinor: 0,
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // 8. Unfinalize (`unfinalize` or `status_change` -> `draft`).
  if (
    mutationKind === 'unfinalize' ||
    (mutationKind === 'status_change' && String(input.targetStatus ?? '').toLowerCase() === 'draft')
  ) {
    if (isRemotePaid) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'remote_already_settled',
        message:
          'Cannot unfinalize an invoice that has already been settled in AlgaPay.',
      };
    }
    if (isCollectionPending) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'delegation_state_conflict',
        message:
          'Cannot unfinalize this invoice while an AlgaPay collection is pending settlement.',
      };
    }
    if (isUnsentPrePublish) {
      await cancelUnsentCommandsInTx(
        trx,
        tenant,
        connectionId,
        openCommands,
        new Set([
          OPERATION_PAYMENT_REQUEST_PUBLISH,
          ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
        ]),
        'invoice_unfinalized',
        now,
      );
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          state: 'withdrawn',
          effective_amount_minor: 0,
          pending_amount_minor: null,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_local_change_version: nextChangeVersion,
            pending_action: null,
            blocked_reason: null,
            last_local_mutation_kind: 'unfinalize',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'withdrawn_pre_publish',
        pendingAmountMinor: null,
        effectiveAmountMinor: 0,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    // Actively delegated remotely: queue pending revocation and block unfinalize until
    // AlgaPay confirms withdrawal so an invoice can never sit in `draft` while still payable!
    const cmd = await enqueueWithdraw(input.reason || 'invoice_unfinalize_requested');
    await updateDelegationInTx(
      trx,
      tenant,
      connectionId,
      delegationId,
      {
        pending_amount_minor: 0,
        hosted_url: null,
        coordination_state: {
          ...prevCoord,
          pending_action: 'withdraw_pending',
          pending_local_change_version: nextChangeVersion,
          blocked_reason: 'unfinalize_revocation_pending',
          last_local_mutation_kind: 'unfinalize',
          last_local_mutation_at: nowIso,
        },
      },
      now,
    );
    return {
      delegated: true,
      allowed: false,
      delegationId,
      connectionId,
      code: 'unfinalize_revocation_pending',
      message:
        'AlgaPay collection withdrawal has been queued for this invoice. Wait for withdrawal to confirm before unfinalizing.',
      pendingRevocationQueued: true,
      commandId: cmd.command_id,
    };
  }

  // 9. Credit application.
  if (mutationKind === 'credit_apply') {
    if (isRemotePaid) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'remote_already_settled',
        message:
          'This invoice has already been settled in AlgaPay. Reconcile the payment before applying credit.',
      };
    }

    // Request status can report a settlement before either payment event arrives.
    const reportedBalanceDue = parseMinorAmount(prevCoord.remote_amount_remaining_minor);
    if (reportedBalanceDue !== null && reportedBalanceDue !== input.currentBalanceDue) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'delegation_state_conflict',
        message: 'Cannot apply credit until the local and AlgaPay balances are reconciled.',
      };
    }

    if (isUnsentPrePublish) {
      if (newBalanceDue === 0) {
        await cancelUnsentCommandsInTx(
          trx,
          tenant,
          connectionId,
          openCommands,
          new Set([OPERATION_PAYMENT_REQUEST_PUBLISH]),
          'balance_cleared_by_credit',
          now,
        );
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            state: 'withdrawn',
            effective_amount_minor: 0,
            pending_amount_minor: null,
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_local_change_version: nextChangeVersion,
              pending_action: null,
              blocked_reason: null,
              last_local_mutation_kind: 'credit_apply',
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'withdrawn_pre_publish',
          pendingAmountMinor: null,
          effectiveAmountMinor: 0,
          reconciliationRequired: Boolean(prevCoord.reconciliation_required),
        };
      }

      await updateUnsentPublishAmount(newBalanceDue);
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: isHeldForCredit ? null : newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_local_change_version: nextChangeVersion,
            last_local_mutation_kind: 'credit_apply',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'amended_pre_publish',
        commandId: unsentPublish?.command_id ?? null,
        pendingAmountMinor: isHeldForCredit ? null : newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    if (newBalanceDue === 0) {
      const cmd = await enqueueWithdraw(input.reason || 'balance_cleared_by_credit');
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: 0,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'withdraw_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: null,
            last_local_mutation_kind: 'credit_apply',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'enqueued_withdraw',
        commandId: cmd.command_id,
        pendingAmountMinor: 0,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    if (authorityExpired) {
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'authority_update_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: 'authority_expired',
            reconciliation_required: true,
            last_local_mutation_kind: 'credit_apply',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'queued_authority_update',
        pendingAmountMinor: newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: true,
      };
    }

    const cmd = await enqueueAmend({
      amount: newBalanceDue,
      reason: input.reason || 'credit_applied',
    });
    await updateDelegationInTx(
      trx,
      tenant,
      connectionId,
      delegationId,
      {
        pending_amount_minor: newBalanceDue,
        hosted_url: null,
        coordination_state: {
          ...prevCoord,
          pending_action: 'amend_pending',
          pending_local_change_version: nextChangeVersion,
          blocked_reason: null,
          last_local_mutation_kind: 'credit_apply',
          last_local_mutation_at: nowIso,
        },
      },
      now,
    );
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'enqueued_amend',
      commandId: cmd.command_id,
      pendingAmountMinor: newBalanceDue,
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // 10. Payment reversal / manual refund.
  if (mutationKind === 'payment_reversal' || mutationKind === 'refund' || mutationKind === 'credit_reversal') {
    if (isRemotePaid) {
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: isHeldForCredit ? null : newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'reconciliation_required',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: 'remote_already_settled',
            reconciliation_required: true,
            last_local_mutation_kind: mutationKind,
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      await appendConnectionDiscrepancyInTx(
        trx,
        tenant,
        connectionId,
        {
          code: 'remote_already_settled',
          entityType: 'delegation',
          entityRef: delegationId,
          detail:
            'Local payment reversal or refund reopened a balance on an invoice settled in AlgaPay.',
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'flagged_reconciliation',
        pendingAmountMinor: isHeldForCredit ? null : newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: true,
        mismatchCode: 'remote_already_settled',
      };
    }

    if (isUnsentPrePublish) {
      if (newBalanceDue === 0) {
        await cancelUnsentCommandsInTx(
          trx,
          tenant,
          connectionId,
          openCommands,
          new Set([OPERATION_PAYMENT_REQUEST_PUBLISH]),
          'balance_zero_after_adjustment',
          now,
        );
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            state: 'withdrawn',
            effective_amount_minor: 0,
            pending_amount_minor: null,
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_local_change_version: nextChangeVersion,
              pending_action: null,
              blocked_reason: null,
              last_local_mutation_kind: mutationKind,
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'withdrawn_pre_publish',
          pendingAmountMinor: null,
          effectiveAmountMinor: 0,
          reconciliationRequired: Boolean(prevCoord.reconciliation_required),
        };
      }
      await updateUnsentPublishAmount(newBalanceDue);
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: isHeldForCredit ? null : newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_local_change_version: nextChangeVersion,
            last_local_mutation_kind: mutationKind,
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'amended_pre_publish',
        commandId: unsentPublish?.command_id ?? null,
        pendingAmountMinor: isHeldForCredit ? null : newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    if (newBalanceDue === 0) {
      const cmd = await enqueueWithdraw(input.reason || 'balance_zero_after_adjustment');
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: 0,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'withdraw_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: null,
            last_local_mutation_kind: mutationKind,
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'enqueued_withdraw',
        commandId: cmd.command_id,
        pendingAmountMinor: 0,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    if (authorityExpired || !connectionUsable || isCollectionPending) {
      const reasonCode = isCollectionPending
        ? 'collection_pending'
        : authorityExpired
          ? 'authority_expired'
          : 'connection_unavailable';
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'authority_update_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: reasonCode,
            reconciliation_required: true,
            last_local_mutation_kind: mutationKind,
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'queued_authority_update',
        pendingAmountMinor: newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: true,
      };
    }

    const cmd = await enqueueAmend({
      amount: newBalanceDue,
      reason: input.reason || (mutationKind === 'refund' ? 'payment_refunded' : 'payment_reversed'),
    });
    await updateDelegationInTx(
      trx,
      tenant,
      connectionId,
      delegationId,
      {
        pending_amount_minor: newBalanceDue,
        hosted_url: null,
        coordination_state: {
          ...prevCoord,
          pending_action: 'amend_pending',
          pending_local_change_version: nextChangeVersion,
          blocked_reason: null,
          last_local_mutation_kind: mutationKind,
          last_local_mutation_at: nowIso,
        },
      },
      now,
    );
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'enqueued_amend',
      commandId: cmd.command_id,
      pendingAmountMinor: newBalanceDue,
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // 11. Manual item edit on a finalized delegated invoice.
  if (mutationKind === 'manual_item_edit') {
    return {
      delegated: true,
      allowed: false,
      delegationId,
      connectionId,
      code: 'incompatible_delegated_edit',
      message:
        'Line items cannot be edited while this invoice is actively delegated to AlgaPay. Withdraw the AlgaPay request first or issue a credit note.',
    };
  }

  // 12. Tax source change / external tax import on a finalized delegated invoice.
  if (mutationKind === 'tax_source_change') {
    if (isRemotePaid) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'remote_already_settled',
        message:
          'Cannot modify tax on an invoice that has already been settled in AlgaPay.',
      };
    }
    if (isCollectionPending) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'delegation_state_conflict',
        message:
          'Cannot modify tax while an AlgaPay collection is pending settlement.',
      };
    }
    if (input.totalAmount !== undefined) {
      if (isUnsentPrePublish) {
        if (newBalanceDue === 0) {
          await cancelUnsentCommandsInTx(
            trx,
            tenant,
            connectionId,
            openCommands,
            new Set([OPERATION_PAYMENT_REQUEST_PUBLISH]),
            'tax_adjusted_to_zero',
            now,
          );
          await updateDelegationInTx(
            trx,
            tenant,
            connectionId,
            delegationId,
            {
              state: 'withdrawn',
              effective_amount_minor: 0,
              pending_amount_minor: null,
              hosted_url: null,
              coordination_state: {
                ...prevCoord,
                pending_action: null,
                pending_local_change_version: nextChangeVersion,
                blocked_reason: null,
                last_local_mutation_kind: 'tax_source_change',
                last_local_mutation_at: nowIso,
              },
            },
            now,
          );
          return {
            delegated: true,
            allowed: true,
            delegationId,
            connectionId,
            action: 'withdrawn_pre_publish',
            pendingAmountMinor: null,
            effectiveAmountMinor: 0,
            reconciliationRequired: Boolean(prevCoord.reconciliation_required),
          };
        }
        await updateUnsentPublishAmount(newBalanceDue);
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            pending_amount_minor: isHeldForCredit ? null : newBalanceDue,
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_local_change_version: nextChangeVersion,
              last_local_mutation_kind: 'tax_source_change',
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'amended_pre_publish',
          commandId: unsentPublish?.command_id ?? null,
          pendingAmountMinor: isHeldForCredit ? null : newBalanceDue,
          effectiveAmountMinor,
          reconciliationRequired: Boolean(prevCoord.reconciliation_required),
        };
      }
      if (newBalanceDue === 0) {
        const cmd = await enqueueWithdraw(input.reason || 'tax_adjusted_to_zero');
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            pending_amount_minor: 0,
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_action: 'withdraw_pending',
              pending_local_change_version: nextChangeVersion,
              last_local_mutation_kind: 'tax_source_change',
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'enqueued_withdraw',
          commandId: cmd.command_id,
          pendingAmountMinor: 0,
          effectiveAmountMinor,
          reconciliationRequired: Boolean(prevCoord.reconciliation_required),
        };
      }
      if (authorityExpired) {
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            pending_amount_minor: newBalanceDue,
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_action: 'authority_update_pending',
              pending_local_change_version: nextChangeVersion,
              blocked_reason: 'authority_expired',
              reconciliation_required: true,
              last_local_mutation_kind: 'tax_source_change',
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'queued_authority_update',
          pendingAmountMinor: newBalanceDue,
          effectiveAmountMinor,
          reconciliationRequired: true,
        };
      }
      const cmd = await enqueueAmend({
        amount: newBalanceDue,
        reason: input.reason || 'external_tax_imported',
      });
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          pending_amount_minor: newBalanceDue,
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'amend_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: null,
            last_local_mutation_kind: 'tax_source_change',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'enqueued_amend',
        commandId: cmd.command_id,
        pendingAmountMinor: newBalanceDue,
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }
    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'noop',
      pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // 13. Header edits on a finalized delegated invoice (e.g. REST PATCH /invoices/:id).
  if (mutationKind === 'header_edit') {
    if (input.incompatibleHeaderChange) {
      return {
        delegated: true,
        allowed: false,
        delegationId,
        connectionId,
        code: 'incompatible_delegated_edit',
        message:
          'Billing profile, currency, and payment method cannot be changed while this invoice is actively delegated to AlgaPay. Withdraw the AlgaPay request first.',
      };
    }
    if (input.dueDate) {
      if (isRemotePaid) {
        return {
          delegated: true,
          allowed: false,
          delegationId,
          connectionId,
          code: 'remote_already_settled',
          message: 'Cannot change due date on an invoice already settled in AlgaPay.',
        };
      }
      if (isUnsentPrePublish && unsentPublish) {
        await syncTx.updateCommand(tenant, connectionId, unsentPublish.command_id, {
          payload: { ...(unsentPublish.payload ?? {}), due_date: input.dueDate },
        });
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'amended_pre_publish',
          commandId: unsentPublish.command_id,
          pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
          effectiveAmountMinor,
          reconciliationRequired: Boolean(prevCoord.reconciliation_required),
        };
      }
      if (authorityExpired) {
        await updateDelegationInTx(
          trx,
          tenant,
          connectionId,
          delegationId,
          {
            hosted_url: null,
            coordination_state: {
              ...prevCoord,
              pending_action: 'authority_update_pending',
              pending_local_change_version: nextChangeVersion,
              blocked_reason: 'authority_expired',
              reconciliation_required: true,
              last_local_mutation_kind: 'header_edit',
              last_local_mutation_at: nowIso,
            },
          },
          now,
        );
        return {
          delegated: true,
          allowed: true,
          delegationId,
          connectionId,
          action: 'queued_authority_update',
          pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
          effectiveAmountMinor,
          reconciliationRequired: true,
        };
      }
      const cmd = await enqueueAmend({
        dueDate: input.dueDate,
        reason: input.reason || 'due_date_updated',
      });
      await updateDelegationInTx(
        trx,
        tenant,
        connectionId,
        delegationId,
        {
          hosted_url: null,
          coordination_state: {
            ...prevCoord,
            pending_action: 'amend_pending',
            pending_local_change_version: nextChangeVersion,
            blocked_reason: null,
            last_local_mutation_kind: 'header_edit',
            last_local_mutation_at: nowIso,
          },
        },
        now,
      );
      return {
        delegated: true,
        allowed: true,
        delegationId,
        connectionId,
        action: 'enqueued_amend',
        commandId: cmd.command_id,
        pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
        effectiveAmountMinor,
        reconciliationRequired: Boolean(prevCoord.reconciliation_required),
      };
    }

    return {
      delegated: true,
      allowed: true,
      delegationId,
      connectionId,
      action: 'noop',
      pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
      effectiveAmountMinor,
      reconciliationRequired: Boolean(prevCoord.reconciliation_required),
    };
  }

  // 14. Benign non-terminal `status_change` (e.g. `sent` -> `overdue` when no active reservation).
  return {
    delegated: true,
    allowed: true,
    delegationId,
    connectionId,
    action: 'noop',
    pendingAmountMinor: parseMinorAmount(delegation.pending_amount_minor),
    effectiveAmountMinor,
    reconciliationRequired: Boolean(prevCoord.reconciliation_required),
  };
}

/**
 * Convenience wrapper that invokes `guardAlgaPayDelegatedInvoiceMutationInTx` and throws
 * `AlgaPayDelegationMutationBlockedError` if the mutation is refused.
 */
export async function assertAlgaPayDelegatedInvoiceMutationAllowedInTx(
  input: AlgaPayDelegationMutationGuardInput,
): Promise<Extract<AlgaPayDelegationMutationGuardResult, { allowed: true }>> {
  const result = await guardAlgaPayDelegatedInvoiceMutationInTx(input);
  if (isAlgaPayDelegationGuardBlocked(result)) {
    throw new AlgaPayDelegationMutationBlockedError({
      code: result.code,
      message: result.message,
      delegationId: result.delegationId,
      connectionId: result.connectionId,
      pendingRevocationQueued: result.pendingRevocationQueued,
      commandId: result.commandId,
    });
  }
  return result as Extract<AlgaPayDelegationMutationGuardResult, { allowed: true }>;
}
