import { z } from 'zod';
import {
  AlgaPayAuthError,
  AlgaPayValidationError,
  CollectionConfirmationRequestedPayloadSchema,
  CollectionConfirmationResolvedPayloadSchema,
  CurrencyCodeSchema,
  IsoDateTimeSchema,
  OpaqueReferenceSchema,
  PaymentMoneyEventPayloadSchema,
  PaymentRequestSchema,
  PositiveMinorUnitAmountSchema,
  RevisionSchema,
  computeAlgaPayScheduledAttemptAt,
  evaluateAlgaPayApprovalCap,
  type AlgaPayClient,
  type AlgaPayEventEnvelope,
  type Payment,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayAttemptReservationRow,
  AlgapayBillingProfileAuthorizationRow,
  AlgapayCommandOutboxRow,
  AlgapayConnectionRow,
  AlgapayConnectionStateJson,
  AlgapayInvoiceCapApprovalRow,
  AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import type { InvoiceCollectionOwnerResolution } from '../invoiceCollectionOwner';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  buildAlgaPayReadStatusIdempotencyKey,
  buildDelegationPatchFromRemoteRequest,
  hasUnresolvedOutsideSettlementMismatch,
  normalizeCoordinationState,
  parseMinorAmount,
} from './delegationMutationGuard';
import { isAlgaPayCollectibleInvoice } from './publishPolicy';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import type {
  AlgaPayCommandHandler,
  AlgaPayEventHandler,
  AlgaPaySnapshotReconciler,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistry';
import type {
  AlgaPayLiveInvoiceState,
  AlgaPaySyncStore,
  AlgaPaySyncTx,
  AlgapayAttemptReservationStatus,
} from './syncStore';
import { AlgaPayPublishGateError, isAlgaPayConnectionUsable } from './types';

/**
 * Automatic-debit confirmation, attempt reservation, and reconciliation handlers
 * for Slice S10 (plan pl-9b55ce36, feature F010, tests T004 & T005).
 *
 * Shared CE + EE code with ZERO `ee/` imports:
 *  - `collection.confirmation_requested`: re-verifies live invoice balance, currency,
 *    invoice status, delegation revision, authority window, confirmation deadline,
 *    connection usability, reconciliation state, and exclusive S6 provider ownership
 *    inside the event transaction; either creates a single-use `'reserved'` row and
 *    enqueues `confirmation.approve`, or defers without reserving and reconciles.
 *  - `confirmation.approve`: `category: 'automatic_debit'` outbound `POST /v1/confirmations`
 *    with pre-send re-verification on every dispatch, exact-body replay while
 *    the original reservation is eligible, and authoritative 409 conflict
 *    resolution.
 *  - `confirmation.defer`: `category: 'mutation'` (`requiresUsableAuthority: false`,
 *    no `autopay` capability requirement) outbound `POST /v1/confirmations` (`defer`).
 *  - `confirmation.reconcile`: `category: 'read_reconcile'` reservation resolution
 *    against `GET /v1/payment-requests/{id}` + `GET /v1/payments?request_id={id}`.
 *  - Generic event + snapshot repair reconcilers that transition reservations strictly
 *    from authoritative remote outcomes without posting S11 receivables payments.
 */

export const ALGAPAY_OPERATION_CONFIRMATION_APPROVE = 'confirmation.approve';
export const ALGAPAY_OPERATION_CONFIRMATION_DEFER = 'confirmation.defer';
export const ALGAPAY_OPERATION_CONFIRMATION_RECONCILE = 'confirmation.reconcile';

const MAX_PAYMENT_LIST_PAGES = 20;
const MAX_STORED_DISCREPANCIES = 100;
const STILL_ACTIVE_RECONCILE_DELAY_MS = 5_000;

const TERMINAL_DELEGATION_STATES = new Set(['paid', 'withdrawn', 'expired']);
const BLOCKING_PENDING_ACTIONS = new Set([
  'amend_pending',
  'withdraw_pending',
  'reconciliation_required',
  'authority_update_pending',
]);
const BLOCKING_MUTATION_OPERATIONS = new Set([
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
]);
const TERMINAL_PAYMENT_STATUSES = new Set<Payment['status']>([
  'succeeded',
  'failed',
  'returned',
  'refunded',
  'partially_refunded',
  'disputed',
]);
const TERMINAL_RESERVATION_STATUSES = new Set<AlgapayAttemptReservationStatus>([
  'resolved',
  'released',
  'expired',
]);

// ── Outbox Command Payload Schemas ───────────────────────────────────────────

export const ConfirmationApproveCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    reservation_id: z.string().min(1),
    invoice_id: z.string().min(1),
    attempt_id: OpaqueReferenceSchema,
    request_id: OpaqueReferenceSchema,
    amount: PositiveMinorUnitAmountSchema,
    currency: CurrencyCodeSchema,
    revision: RevisionSchema,
    deadline: IsoDateTimeSchema,
    authorization_reference: OpaqueReferenceSchema.optional(),
    reason: z.string().min(1).max(500).optional(),
  })
  .strict();
export type ConfirmationApproveCommandPayload = z.infer<
  typeof ConfirmationApproveCommandPayloadSchema
>;

export const ConfirmationDeferCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    attempt_id: OpaqueReferenceSchema,
    request_id: OpaqueReferenceSchema,
    amount: PositiveMinorUnitAmountSchema,
    currency: CurrencyCodeSchema,
    revision: RevisionSchema,
    reason: z.string().min(1).max(500),
    invoice_id: z.string().min(1).optional(),
  })
  .strict();
export type ConfirmationDeferCommandPayload = z.infer<
  typeof ConfirmationDeferCommandPayloadSchema
>;

export const ConfirmationReconcileCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    attempt_id: OpaqueReferenceSchema,
    request_id: OpaqueReferenceSchema,
    delegation_id: z.string().min(1).optional(),
  })
  .strict();
export type ConfirmationReconcileCommandPayload = z.infer<
  typeof ConfirmationReconcileCommandPayloadSchema
>;

// ── Deterministic Single-Use Idempotency Keys ────────────────────────────────

export function buildAlgaPayConfirmationApproveIdempotencyKey(
  delegationId: string,
  attemptId: string,
): string {
  return `confirm:approve:${delegationId}:${attemptId}`;
}

export function buildAlgaPayConfirmationDeferIdempotencyKey(
  delegationId: string | null | undefined,
  attemptId: string,
): string {
  return `confirm:defer:${delegationId ?? 'unknown'}:${attemptId}`;
}

export function buildAlgaPayConfirmationReconcileIdempotencyKey(
  delegationId: string | null | undefined,
  attemptId: string,
): string {
  return `confirm:reconcile:${delegationId ?? 'unknown'}:${attemptId}`;
}

// ── Pure Precondition Evaluation ─────────────────────────────────────────────

export type AlgaPayConfirmationDeferReason =
  | 'repayment_collection_held'
  | 'connection_not_usable'
  | 'connection_repair_required'
  | 'missing_confirmations_grant'
  | 'autopay_capability_disabled'
  | 'unknown_delegation'
  | 'external_reference_mismatch'
  | 'delegation_terminal_or_expired'
  | 'authority_expired'
  | 'stale_revision'
  | 'confirmation_deadline_elapsed'
  | 'direct_provider_owner'
  | 'ownership_lookup_unavailable'
  | 'collection_disabled'
  | 'invoice_not_found'
  | 'invoice_not_collectible'
  | 'currency_mismatch'
  | 'balance_mismatch'
  | 'pending_local_changes'
  | 'payment_pending'
  | 'active_attempt_reservation'
  | 'authorization_not_found'
  | 'authorization_revoked'
  | 'authorization_mismatch'
  | 'authorization_currency_mismatch'
  | 'approval_cap_exceeded'
  | 'schedule_not_due';

export type AlgaPayConfirmationEvaluationResult =
  | { decision: 'approve' }
  | {
      decision: 'defer';
      reason: AlgaPayConfirmationDeferReason;
      shouldReconcile: boolean;
      recordDiscrepancy: boolean;
    };

export interface EvaluateAlgaPayConfirmationPreconditionsInput {
  now: Date;
  request: {
    request_id: string;
    external_reference?: string | null;
    revision: number;
    amount: number;
    currency: string;
    deadline: string;
    authorization_reference?: string | null;
  };
  connection: Pick<
    AlgapayConnectionRow,
    'status' | 'revoked_at' | 'grants' | 'capabilities'
  > | null;
  delegation: AlgapayInvoiceDelegationRow | null;
  expectedExternalReference?: string | null;
  liveInvoice: AlgaPayLiveInvoiceState | null;
  ownerResolution: InvoiceCollectionOwnerResolution | null;
  activeReservations: ReadonlyArray<Pick<AlgapayAttemptReservationRow, 'reservation_id' | 'status'>>;
  openCommands: ReadonlyArray<
    Pick<AlgapayCommandOutboxRow, 'command_id' | 'delegation_id' | 'operation' | 'status'>
  >;
  /** Profile-scoped AlgaPay payer authorization (S13, F009). */
  profileAuthorization?: AlgapayBillingProfileAuthorizationRow | null;
  /** Active per-invoice above-cap payer approval for this delegation & revision (S13, F009). */
  activeCapApproval?: AlgapayInvoiceCapApprovalRow | null;
  /** When true, missing `profileAuthorization` defers with `authorization_not_found`. */
  enforceProfileAuthorization?: boolean;
  /** Ignored when re-verifying the reservation already created for this exact attempt (TOCTOU). */
  ignoreReservationId?: string;
}

/**
 * Pure, deterministic evaluator for all 9 S10 automatic-debit confirmation preconditions.
 * Shared between `collection.confirmation_requested` ingestion and `confirmation.approve`
 * pre-send TOCTOU re-verification.
 */
export function evaluateAlgaPayConfirmationPreconditions(
  input: EvaluateAlgaPayConfirmationPreconditionsInput,
): AlgaPayConfirmationEvaluationResult {
  const {
    now,
    request,
    connection,
    delegation,
    expectedExternalReference,
    liveInvoice,
    ownerResolution,
    activeReservations,
    openCommands,
    profileAuthorization,
    activeCapApproval,
    enforceProfileAuthorization,
    ignoreReservationId,
  } = input;

  // 1. Connection is usable, synced, granted, and autopay-enabled.
  if (!isAlgaPayConnectionUsable(connection)) {
    return {
      decision: 'defer',
      reason: 'connection_not_usable',
      shouldReconcile: false,
      recordDiscrepancy: false,
    };
  }
  if (connection!.capabilities?.sync?.repair_required) {
    return {
      decision: 'defer',
      reason: 'connection_repair_required',
      shouldReconcile: false,
      recordDiscrepancy: false,
    };
  }
  const granted = new Set(connection!.grants?.granted ?? []);
  if (!granted.has('confirmations:write')) {
    return {
      decision: 'defer',
      reason: 'missing_confirmations_grant',
      shouldReconcile: false,
      recordDiscrepancy: false,
    };
  }
  if (connection!.capabilities?.enabled?.autopay !== true) {
    return {
      decision: 'defer',
      reason: 'autopay_capability_disabled',
      shouldReconcile: false,
      recordDiscrepancy: false,
    };
  }

  if (delegation?.coordination_state?.repayment_hold_adjustment_id ||
      delegation?.coordination_state?.repayment_manual_request_revision) {
    return {
      decision: 'defer',
      reason: 'repayment_collection_held',
      shouldReconcile: false,
      recordDiscrepancy: false,
    };
  }

  // 2. Delegation exists, matches request_id (and external_reference if mapped), active & within authority.
  if (!delegation || delegation.remote_request_id !== request.request_id) {
    return {
      decision: 'defer',
      reason: 'unknown_delegation',
      shouldReconcile: false,
      recordDiscrepancy: true,
    };
  }
  if (
    expectedExternalReference &&
    request.external_reference &&
    expectedExternalReference !== request.external_reference
  ) {
    return {
      decision: 'defer',
      reason: 'external_reference_mismatch',
      shouldReconcile: true,
      recordDiscrepancy: true,
    };
  }

  const normalizedDelegationState = String(delegation.state ?? '').trim().toLowerCase();
  if (TERMINAL_DELEGATION_STATES.has(normalizedDelegationState) ||
      !['open', 'partially_paid', 'collection_pending'].includes(normalizedDelegationState)) {
    return {
      decision: 'defer',
      reason: 'delegation_terminal_or_expired',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }
  if (!delegation.authority_expires_at) {
    return {
      decision: 'defer',
      reason: 'authority_expired',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }
  const authorityExpiresMs =
    delegation.authority_expires_at instanceof Date
      ? delegation.authority_expires_at.getTime()
      : Date.parse(String(delegation.authority_expires_at));
  if (!Number.isFinite(authorityExpiresMs) || authorityExpiresMs <= now.getTime()) {
    return {
      decision: 'defer',
      reason: 'authority_expired',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 3. Exact revision match.
  if (request.revision !== delegation.revision) {
    return {
      decision: 'defer',
      reason: 'stale_revision',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 4. Confirmation deadline not elapsed.
  const deadlineMs = Date.parse(request.deadline);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= now.getTime()) {
    return {
      decision: 'defer',
      reason: 'confirmation_deadline_elapsed',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 5. Exclusive provider ownership (S6): fail closed unless owner === 'algapay'.
  if (!ownerResolution || ownerResolution.owner !== 'algapay') {
    const isLookupError = ownerResolution?.reason === 'provider-error';
    return {
      decision: 'defer',
      reason: isLookupError ? 'ownership_lookup_unavailable' : 'direct_provider_owner',
      shouldReconcile: !isLookupError,
      recordDiscrepancy: false,
    };
  }

  // 6. Live invoice collectible.
  if (!liveInvoice) {
    return {
      decision: 'defer',
      reason: 'invoice_not_found',
      shouldReconcile: true,
      recordDiscrepancy: true,
    };
  }
  if (!isAlgaPayCollectibleInvoice(liveInvoice)) {
    return {
      decision: 'defer',
      reason: 'invoice_not_collectible',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  if (liveInvoice.external_refund_hold) {
    return {
      decision: 'defer',
      reason: 'pending_local_changes',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 7. Currency and live balance match exactly (never hardcode a currency).
  const invoiceCurrency =
    typeof liveInvoice.currency_code === 'string'
      ? liveInvoice.currency_code.trim().toUpperCase()
      : '';
  const requestedCurrency = request.currency.trim().toUpperCase();
  if (!invoiceCurrency || invoiceCurrency !== requestedCurrency) {
    return {
      decision: 'defer',
      reason: 'currency_mismatch',
      shouldReconcile: true,
      recordDiscrepancy: true,
    };
  }
  if (!Number.isFinite(liveInvoice.balance_due) || liveInvoice.balance_due <= 0 || liveInvoice.balance_due !== request.amount ||
      parseMinorAmount(delegation.effective_amount_minor) !== request.amount) {
    return {
      decision: 'defer',
      reason: 'balance_mismatch',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 8. No competing in-flight payment or conflicting pending local changes,
  //    mismatches, or open amend/withdraw commands. A competing payment is
  //    deferred and held for reconciliation instead of collected.
  const coord = normalizeCoordinationState(delegation.coordination_state);
  if (normalizedDelegationState === 'collection_pending' || Boolean(coord.pending_payment)) {
    return {
      decision: 'defer',
      reason: 'payment_pending',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }
  const pendingAmount = parseMinorAmount(delegation.pending_amount_minor);
  const hasBlockingPendingAction = Boolean(
    coord.pending_action && BLOCKING_PENDING_ACTIONS.has(coord.pending_action),
  );
  const hasOpenMutationCommand = openCommands.some(
    (c) =>
      c.delegation_id === delegation.delegation_id &&
      (c.status === 'pending' || c.status === 'in_flight') &&
      BLOCKING_MUTATION_OPERATIONS.has(c.operation),
  );
  if (
    coord.reconciliation_required === true ||
    hasUnresolvedOutsideSettlementMismatch(coord) ||
    hasBlockingPendingAction ||
    hasOpenMutationCommand ||
    (pendingAmount !== null && pendingAmount !== request.amount)
  ) {
    return {
      decision: 'defer',
      reason: 'pending_local_changes',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 9. No other active reservation (including past-deadline unresolved ones).
  const competingActive = activeReservations.some(
    (r) =>
      r.reservation_id !== ignoreReservationId &&
      (r.status === 'reserved' || r.status === 'confirmed'),
  );
  if (competingActive) {
    return {
      decision: 'defer',
      reason: 'active_attempt_reservation',
      shouldReconcile: true,
      recordDiscrepancy: false,
    };
  }

  // 10. Profile-scoped payer authorization, approval cap, and schedule/advance-notice policy (S13, F009).
  const shouldEnforceAuthorization = Boolean(profileAuthorization || enforceProfileAuthorization);
  if (shouldEnforceAuthorization) {
    if (!profileAuthorization) {
      return {
        decision: 'defer',
        reason: 'authorization_not_found',
        shouldReconcile: false,
        recordDiscrepancy: false,
      };
    }
    if (profileAuthorization.consent_status === 'revoked') {
      return {
        decision: 'defer',
        reason: 'authorization_revoked',
        shouldReconcile: false,
        recordDiscrepancy: false,
      };
    }
    if (
      profileAuthorization.consent_status !== 'active' ||
      !profileAuthorization.authorization_reference
    ) {
      return {
        decision: 'defer',
        reason: 'authorization_not_found',
        shouldReconcile: false,
        recordDiscrepancy: false,
      };
    }

    if (
      request.authorization_reference &&
      profileAuthorization.authorization_reference !== request.authorization_reference
    ) {
      return {
        decision: 'defer',
        reason: 'authorization_mismatch',
        shouldReconcile: false,
        recordDiscrepancy: true,
      };
    }
    if (
      !liveInvoice.client_id ||
      profileAuthorization.client_id !== liveInvoice.client_id ||
      !liveInvoice.billing_profile_id ||
      profileAuthorization.billing_profile_id !== liveInvoice.billing_profile_id
    ) {
      return {
        decision: 'defer',
        reason: 'authorization_mismatch',
        shouldReconcile: false,
        recordDiscrepancy: true,
      };
    }

    const capEval = evaluateAlgaPayApprovalCap({
      amountMinor: request.amount,
      currency: request.currency,
      revision: request.revision,
      maxAmountMinor: profileAuthorization.max_amount_minor,
      authorizationCurrency: profileAuthorization.currency_code,
      activeApproval: activeCapApproval ?? null,
    });
    if (!capEval.approved) {
      return {
        decision: 'defer',
        reason: capEval.reason,
        shouldReconcile: false,
        recordDiscrepancy: capEval.reason === 'authorization_currency_mismatch',
      };
    }

    if (liveInvoice.finalized_at) {
      const scheduledAt = computeAlgaPayScheduledAttemptAt({
        scheduleTiming: profileAuthorization.schedule_timing,
        advanceNoticeDays: profileAuthorization.advance_notice_days,
        finalizedAt: liveInvoice.finalized_at,
        dueDate: liveInvoice.due_date ?? null,
      });
      if (now.getTime() < scheduledAt.getTime()) {
        return {
          decision: 'defer',
          reason: 'schedule_not_due',
          shouldReconcile: false,
          recordDiscrepancy: false,
        };
      }
    }
  }

  return { decision: 'approve' };
}

// ── Internal Helpers ─────────────────────────────────────────────────────────

/**
 * Monotonically transitions a reservation status without ever regressing a terminal
 * state (`resolved` / `released` / `expired`) back to an active state (`reserved` / `confirmed`).
 */
async function transitionReservationMonotonically(
  tx: AlgaPaySyncTx,
  tenant: string,
  connectionId: string,
  reservation: AlgapayAttemptReservationRow,
  targetStatus: AlgapayAttemptReservationStatus,
  now: Date,
): Promise<AlgapayAttemptReservationRow> {
  if (TERMINAL_RESERVATION_STATUSES.has(reservation.status)) {
    return reservation;
  }
  if (reservation.status === targetStatus) {
    return reservation;
  }
  if (targetStatus === 'reserved') {
    return reservation;
  }
  return tx.updateAttemptReservationStatus(tenant, connectionId, reservation.reservation_id, {
    status: targetStatus,
    resolved_at: TERMINAL_RESERVATION_STATUSES.has(targetStatus) ? now : null,
  });
}

async function appendDiscrepancyInSyncTx(
  tx: AlgaPaySyncTx,
  tenant: string,
  connectionId: string,
  input: {
    code: string;
    entityType: 'delegation' | 'event' | 'command' | 'snapshot';
    entityRef: string;
    detail: string;
  },
  nowIso: string,
): Promise<void> {
  const conn = await tx.findById(tenant, connectionId);
  if (!conn) return;

  const prevCaps: AlgapayConnectionStateJson = conn.capabilities ?? {};
  const prevSync = prevCaps.sync ?? {};
  const existing = Array.isArray(prevSync.discrepancies) ? prevSync.discrepancies : [];
  const nextEntry = {
    code: sanitizeSyncErrorCode(input.code),
    entity_type: input.entityType,
    entity_ref: sanitizeSyncDetail(input.entityRef, 128),
    detail: sanitizeSyncDetail(input.detail),
    detected_at: nowIso,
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

  await tx.update(tenant, connectionId, {
    capabilities: {
      ...prevCaps,
      sync: {
        ...prevSync,
        discrepancies: bounded,
      },
    },
  });
}

async function listPaymentsForRequest(
  client: AlgaPayClient,
  requestId: string,
): Promise<{ ok: true; payments: Payment[] } | { ok: false }> {
  const payments: Payment[] = [];
  let pageToken: string | undefined;
  let pages = 0;

  while (pages < MAX_PAYMENT_LIST_PAGES) {
    try {
      const page = await client.listPayments({
        requestId,
        pageToken,
        limit: 100,
      });
      payments.push(...page.data);
      pages += 1;
      if (!page.has_more || !page.next_page_token) {
        return { ok: true, payments };
      }
      pageToken = page.next_page_token;
    } catch (error) {
      if (
        (error instanceof AlgaPayAuthError || error instanceof AlgaPayPublishGateError) &&
        (error.code === 'stale_writer_generation' || error.code === 'connection_revoked')
      ) {
        throw error;
      }
      return { ok: false };
    }
  }

  return { ok: true, payments };
}

function readConflictAttemptStatus(currentState: unknown): string | null {
  if (!currentState || typeof currentState !== 'object') return null;
  const raw = (currentState as Record<string, unknown>).status;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : null;
}

/**
 * Enqueues a `confirmation.reconcile` (`read_reconcile`) command inside an existing `AlgaPaySyncTx`.
 */
export async function enqueueAlgaPayConfirmationReconcileInTx(
  tx: AlgaPaySyncTx,
  input: {
    tenant: string;
    connectionId: string;
    delegationId?: string | null;
    attemptId: string;
    requestId: string;
    nextAttemptAt?: Date;
  },
): Promise<{ command: AlgapayCommandOutboxRow; created: boolean }> {
  return tx.insertCommand(input.tenant, {
    connectionId: input.connectionId,
    delegationId: input.delegationId ?? null,
    operation: ALGAPAY_OPERATION_CONFIRMATION_RECONCILE,
    idempotencyKey: buildAlgaPayConfirmationReconcileIdempotencyKey(
      input.delegationId ?? null,
      input.attemptId,
    ),
    payload: {
      version: 1,
      attempt_id: input.attemptId,
      request_id: input.requestId,
      ...(input.delegationId ? { delegation_id: input.delegationId } : {}),
    },
    nextAttemptAt: input.nextAttemptAt,
  });
}

/**
 * Convenience helper to enqueue a `confirmation.reconcile` (`read_reconcile`) command
 * outside a transaction (e.g. from an operator reconciliation sweep or stuck-reservation check).
 */
export async function enqueueAlgaPayConfirmationReconcile(
  store: AlgaPaySyncStore,
  input: {
    tenant: string;
    connectionId: string;
    delegationId?: string | null;
    attemptId: string;
    requestId: string;
    nextAttemptAt?: Date;
  },
): Promise<{ command: AlgapayCommandOutboxRow; created: boolean }> {
  return store.connectionTransaction(input.tenant, input.connectionId, (tx) =>
    enqueueAlgaPayConfirmationReconcileInTx(tx, input),
  );
}

// ── Event Handler: `collection.confirmation_requested` ───────────────────────

export function createAlgaPayConfirmationRequestedEventHandler(): AlgaPayEventHandler {
  return async (ctx) => {
    const { tenant, connectionId, event, tx, clock } = ctx;
    const now = clock();
    const nowIso = now.toISOString();

    const parsed = CollectionConfirmationRequestedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      return {
        status: 'quarantined',
        discrepancyCode: 'malformed_confirmation_request',
        detail: 'collection.confirmation_requested payload failed v1 schema validation.',
      };
    }
    const payload = parsed.data;

    // 1. Unlocked delegation lookup first so we preserve S9's lock ordering:
    //    `invoices` (FOR UPDATE) -> `algapay_invoice_delegations` (FOR UPDATE) -> `algapay_attempt_reservations` (FOR UPDATE).
    const unlockedDelegation = await tx.findDelegationByRemoteRequestId(
      tenant,
      connectionId,
      payload.request_id,
    );

    let liveInvoice: AlgaPayLiveInvoiceState | null = null;
    let delegation: AlgapayInvoiceDelegationRow | null = null;
    if (unlockedDelegation) {
      liveInvoice = await tx.getLiveInvoiceState(tenant, unlockedDelegation.invoice_id);
      delegation = await tx.findDelegationById(tenant, unlockedDelegation.delegation_id);
    }

    // 2. Replay protection: if this `attempt_id` was already seen (reservation in ANY status
    //    or an existing approve/defer command), never create a second reservation or approve again.
    const existingReservation = await tx.findAttemptReservationByAttemptRef(
      tenant,
      connectionId,
      payload.attempt_id,
    );
    if (existingReservation) {
      return { status: 'ignored' };
    }

    const deferKey = buildAlgaPayConfirmationDeferIdempotencyKey(
      delegation?.delegation_id ?? null,
      payload.attempt_id,
    );
    const unknownDeferKey = buildAlgaPayConfirmationDeferIdempotencyKey(null, payload.attempt_id);
    const [existingApproveCmd, existingDeferCmd, existingUnknownDeferCmd] = await Promise.all([
      delegation
        ? tx.findCommandByIdempotencyKey(
            tenant,
            connectionId,
            buildAlgaPayConfirmationApproveIdempotencyKey(
              delegation.delegation_id,
              payload.attempt_id,
            ),
          )
        : Promise.resolve(null),
      tx.findCommandByIdempotencyKey(tenant, connectionId, deferKey),
      delegation
        ? tx.findCommandByIdempotencyKey(tenant, connectionId, unknownDeferKey)
        : Promise.resolve(null),
    ]);
    if (existingApproveCmd || existingDeferCmd || existingUnknownDeferCmd) {
      return { status: 'ignored' };
    }

    // 3. Resolve effective billing profile (explicit or client default), then load connection,
    //    active reservations (FOR UPDATE), open commands, S6 owner, and S13 profile authorization
    //    + per-invoice above-cap approval.
    let effectiveBillingProfileId = liveInvoice?.billing_profile_id ?? null;
    if (!effectiveBillingProfileId && liveInvoice?.client_id && tx.findDefaultBillingProfileId) {
      effectiveBillingProfileId = await tx.findDefaultBillingProfileId(
        tenant,
        liveInvoice.client_id,
      );
    }
    const resolvedLiveInvoice =
      liveInvoice && effectiveBillingProfileId && !liveInvoice.billing_profile_id
        ? { ...liveInvoice, billing_profile_id: effectiveBillingProfileId }
        : liveInvoice;

    const [
      connection,
      activeReservations,
      openCommands,
      ownerResolution,
      authzByProfile,
      authzByRef,
      activeCapApproval,
    ] = await Promise.all([
      tx.findById(tenant, connectionId),
      delegation
        ? tx.listActiveAttemptReservationsByDelegation(
            tenant,
            connectionId,
            delegation.delegation_id,
          )
        : Promise.resolve([]),
      tx.listCommandsByConnection(tenant, connectionId, {
        statuses: ['pending', 'in_flight'],
      }),
      delegation
        ? tx.resolveExclusiveCollectionOwner(tenant, delegation.invoice_id)
        : Promise.resolve(null),
      effectiveBillingProfileId && tx.findProfileAuthorizationByProfileId
        ? tx.findProfileAuthorizationByProfileId(
            tenant,
            connectionId,
            effectiveBillingProfileId,
          )
        : Promise.resolve(null),
      payload.authorization_reference && tx.findProfileAuthorizationByReference
        ? tx.findProfileAuthorizationByReference(
            tenant,
            connectionId,
            payload.authorization_reference,
          )
        : Promise.resolve(null),
      delegation && tx.findActiveInvoiceCapApproval
        ? tx.findActiveInvoiceCapApproval(
            tenant,
            connectionId,
            delegation.delegation_id,
            payload.revision,
          )
        : Promise.resolve(null),
    ]);

    const profileAuthorization = authzByProfile ?? authzByRef ?? null;
    const enforceProfileAuthorization = Boolean(
      profileAuthorization ||
        (effectiveBillingProfileId && payload.authorization_reference),
    );

    const expectedExternalReference =
      delegation && ctx.externalReferenceResolver
        ? ctx.externalReferenceResolver(delegation)
        : null;

    const evaluation = evaluateAlgaPayConfirmationPreconditions({
      now,
      request: {
        request_id: payload.request_id,
        external_reference: payload.external_reference,
        revision: payload.revision,
        amount: payload.amount,
        currency: payload.currency,
        deadline: payload.deadline,
        authorization_reference: payload.authorization_reference,
      },
      connection,
      delegation,
      expectedExternalReference,
      liveInvoice: resolvedLiveInvoice,
      ownerResolution,
      activeReservations,
      openCommands,
      profileAuthorization,
      activeCapApproval,
      enforceProfileAuthorization,
    });

    const enqueueDeferAndReconcile = async (
      reason: AlgaPayConfirmationDeferReason,
      shouldReconcile: boolean,
      recordDiscrepancy: boolean,
    ) => {
      await tx.insertCommand(tenant, {
        connectionId,
        delegationId: delegation?.delegation_id ?? null,
        operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
        idempotencyKey: buildAlgaPayConfirmationDeferIdempotencyKey(
          delegation?.delegation_id ?? null,
          payload.attempt_id,
        ),
        payload: {
          version: 1,
          attempt_id: payload.attempt_id,
          request_id: payload.request_id,
          amount: payload.amount,
          currency: payload.currency.toUpperCase(),
          revision: payload.revision,
          reason,
          ...(delegation ? { invoice_id: delegation.invoice_id } : {}),
        },
        nextAttemptAt: now,
      });

      if (shouldReconcile && delegation) {
        await tx.insertCommand(tenant, {
          connectionId,
          delegationId: delegation.delegation_id,
          operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
          idempotencyKey: buildAlgaPayReadStatusIdempotencyKey(
            delegation.delegation_id,
            `confirm_${payload.attempt_id}`,
          ),
          payload: {
            version: 1,
            invoice_id: delegation.invoice_id,
          },
          nextAttemptAt: now,
        });
      }

      if (recordDiscrepancy) {
        await appendDiscrepancyInSyncTx(
          tx,
          tenant,
          connectionId,
          {
            code: `confirmation_deferred_${reason}`,
            entityType: delegation ? 'delegation' : 'event',
            entityRef: delegation ? delegation.delegation_id : event.event_id,
            detail: `Automatic debit confirmation deferred due to ${reason}.`,
          },
          nowIso,
        );
      }
    };

    if (ctx.collectionEnabled === false) {
      await enqueueDeferAndReconcile('collection_disabled', false, false);
      return { status: 'applied' };
    }

    if (evaluation.decision === 'defer') {
      await enqueueDeferAndReconcile(
        evaluation.reason,
        evaluation.shouldReconcile,
        evaluation.recordDiscrepancy,
      );
      return { status: 'applied' };
    }

    // 4. All preconditions hold: transactionally reserve the live balance and enqueue `approve`.
    const inserted = await tx.insertAttemptReservation(tenant, {
      connection_id: connectionId,
      delegation_id: delegation!.delegation_id,
      attempt_ref: payload.attempt_id,
      revision: payload.revision,
      amount_minor: payload.amount,
      currency_code: payload.currency.toUpperCase(),
      status: 'reserved',
      expires_at: new Date(payload.deadline),
      resolved_at: null,
    });

    if (!inserted.created) {
      if (inserted.conflictReason === 'duplicate_attempt') {
        return { status: 'ignored' };
      }
      await enqueueDeferAndReconcile('active_attempt_reservation', false, false);
      return { status: 'applied' };
    }

    await tx.insertCommand(tenant, {
      connectionId,
      delegationId: delegation!.delegation_id,
      operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
      idempotencyKey: buildAlgaPayConfirmationApproveIdempotencyKey(
        delegation!.delegation_id,
        payload.attempt_id,
      ),
      payload: {
        version: 1,
        reservation_id: inserted.reservation.reservation_id,
        invoice_id: delegation!.invoice_id,
        attempt_id: payload.attempt_id,
        request_id: payload.request_id,
        amount: payload.amount,
        currency: payload.currency.toUpperCase(),
        revision: payload.revision,
        deadline: payload.deadline,
        ...(payload.authorization_reference
          ? { authorization_reference: payload.authorization_reference }
          : {}),
        reason: 'Balance reserved transactionally in PSA',
      },
      nextAttemptAt: now,
    });

    return { status: 'applied' };
  };
}

// ── Generic Event Resolution Hook (non-colliding with S11 `payment.*`) ───────

/**
 * Updates `algapay_attempt_reservations` strictly from authoritative remote events
 * inside `syncEngine.applyEventPageTransaction`.
 *
 * Runs alongside registered domain handlers without occupying the `payment.*` event
 * handler slots needed by Slice S11, and performs ZERO receivables/ledger posting.
 */
export async function applyAlgaPayReservationEventUpdate(
  tx: AlgaPaySyncTx,
  tenant: string,
  connectionId: string,
  event: AlgaPayEventEnvelope,
  now: Date,
): Promise<boolean> {
  if (event.type === 'collection.confirmation_resolved') {
    const parsed = CollectionConfirmationResolvedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) return false;
    const reservation = await tx.findAttemptReservationByAttemptRef(
      tenant,
      connectionId,
      parsed.data.attempt_id,
    );
    if (!reservation) return false;

    const targetStatus: AlgapayAttemptReservationStatus =
      parsed.data.decision === 'approve' ? 'confirmed' : 'released';
    await transitionReservationMonotonically(
      tx,
      tenant,
      connectionId,
      reservation,
      targetStatus,
      now,
    );
    return true;
  }

  if (
    event.type === 'payment.processing' ||
    event.type === 'payment.succeeded' ||
    event.type === 'payment.failed'
  ) {
    const parsed = PaymentMoneyEventPayloadSchema.safeParse(event.payload);
    if (!parsed.success || !parsed.data.attempt_id) return false;
    const reservation = await tx.findAttemptReservationByAttemptRef(
      tenant,
      connectionId,
      parsed.data.attempt_id,
    );
    if (!reservation) return false;

    const targetStatus: AlgapayAttemptReservationStatus =
      event.type === 'payment.processing' ? 'confirmed' : 'resolved';
    await transitionReservationMonotonically(
      tx,
      tenant,
      connectionId,
      reservation,
      targetStatus,
      now,
    );
    return true;
  }

  return false;
}

// ── Outbound Command Handler: `confirmation.approve` ─────────────────────────

export function createAlgaPayConfirmationApproveHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
    category: 'automatic_debit',
    requiredGrant: 'confirmations:write',
    requiredCapability: 'autopay',
    requiresUsableAuthority: true,
    requiresSyncedState: true,
    getRemoteRequestId: (cmd, route) => {
      const fromPayload = cmd.payload?.request_id;
      return typeof fromPayload === 'string' && fromPayload.length > 0
        ? fromPayload
        : (route.delegation?.remote_request_id ?? null);
    },
    execute: async (ctx) => {
      const parsed = ConfirmationApproveCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Confirmation approve outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const now = ctx.clock();

      // An ambiguous transport outcome can still represent a fresh approval
      // on replay. Recheck collection before replaying the owning reservation.
      const toctouCheck = await ctx.store.connectionTransaction(
        ctx.tenant,
        ctx.connectionId,
        async (tx) => {
          const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
          const liveInvoice = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
          const delegation = delegationId
            ? await tx.findDelegationById(ctx.tenant, delegationId)
            : null;
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );

          if (
            !reservation || reservation.status !== 'reserved' ||
            reservation.delegation_id !== delegationId ||
            reservation.revision !== payload.revision ||
            Number(reservation.amount_minor) !== payload.amount ||
            reservation.currency_code !== payload.currency
          ) {
            return {
              proceed: false as const,
              reason: 'reservation_not_reserved',
              downgradeToDefer: false,
            };
          }

          const reservationExpiryMs =
            reservation.expires_at instanceof Date
              ? reservation.expires_at.getTime()
              : Date.parse(String(reservation.expires_at));
          const effectiveDeadline =
            Number.isFinite(reservationExpiryMs) &&
            reservationExpiryMs < Date.parse(payload.deadline)
              ? new Date(reservationExpiryMs).toISOString()
              : payload.deadline;

          let effectiveBillingProfileId = liveInvoice?.billing_profile_id ?? null;
          if (
            !effectiveBillingProfileId &&
            liveInvoice?.client_id &&
            tx.findDefaultBillingProfileId
          ) {
            effectiveBillingProfileId = await tx.findDefaultBillingProfileId(
              ctx.tenant,
              liveInvoice.client_id,
            );
          }
          const resolvedLiveInvoice =
            liveInvoice && effectiveBillingProfileId && !liveInvoice.billing_profile_id
              ? { ...liveInvoice, billing_profile_id: effectiveBillingProfileId }
              : liveInvoice;

          const [
            connection,
            activeReservations,
            openCommands,
            ownerResolution,
            authzByProfile,
            authzByRef,
            activeCapApproval,
          ] = await Promise.all([
            tx.findById(ctx.tenant, ctx.connectionId),
            delegation
              ? tx.listActiveAttemptReservationsByDelegation(
                  ctx.tenant,
                  ctx.connectionId,
                  delegation.delegation_id,
                )
              : Promise.resolve([]),
            tx.listCommandsByConnection(ctx.tenant, ctx.connectionId, {
              statuses: ['pending', 'in_flight'],
            }),
            tx.resolveExclusiveCollectionOwner(ctx.tenant, payload.invoice_id),
            effectiveBillingProfileId && tx.findProfileAuthorizationByProfileId
              ? tx.findProfileAuthorizationByProfileId(
                  ctx.tenant,
                  ctx.connectionId,
                  effectiveBillingProfileId,
                )
              : Promise.resolve(null),
            payload.authorization_reference && tx.findProfileAuthorizationByReference
              ? tx.findProfileAuthorizationByReference(
                  ctx.tenant,
                  ctx.connectionId,
                  payload.authorization_reference,
                )
              : Promise.resolve(null),
            delegation && tx.findActiveInvoiceCapApproval
              ? tx.findActiveInvoiceCapApproval(
                  ctx.tenant,
                  ctx.connectionId,
                  delegation.delegation_id,
                  payload.revision,
                )
              : Promise.resolve(null),
          ]);

          const profileAuthorization = authzByProfile ?? authzByRef ?? null;
          const enforceProfileAuthorization = Boolean(
            profileAuthorization ||
              (effectiveBillingProfileId && payload.authorization_reference),
          );

          const evaluation = evaluateAlgaPayConfirmationPreconditions({
            now,
            request: {
              request_id: payload.request_id,
              revision: payload.revision,
              amount: payload.amount,
              currency: payload.currency,
              deadline: effectiveDeadline,
              authorization_reference: payload.authorization_reference,
            },
            connection,
            delegation,
            liveInvoice: resolvedLiveInvoice,
            ownerResolution,
            activeReservations,
            openCommands,
            profileAuthorization,
            activeCapApproval,
            enforceProfileAuthorization,
            ignoreReservationId: reservation.reservation_id,
          });

          if (evaluation.decision === 'defer') {
            if (ctx.command.attempt_count > 0) {
              // The provider may already have accepted the original approval.
              await enqueueAlgaPayConfirmationReconcileInTx(tx, {
                tenant: ctx.tenant,
                connectionId: ctx.connectionId,
                delegationId: delegation?.delegation_id ?? ctx.command.delegation_id,
                attemptId: payload.attempt_id,
                requestId: payload.request_id,
                nextAttemptAt: now,
              });
            }
            // Do NOT release the reservation locally yet; enqueue `defer` + reconciliation
            // so the reservation releases only after remote confirms deferral/expiry.
            await tx.insertCommand(ctx.tenant, {
              connectionId: ctx.connectionId,
              delegationId: delegation?.delegation_id ?? ctx.command.delegation_id ?? null,
              operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
              idempotencyKey: buildAlgaPayConfirmationDeferIdempotencyKey(
                delegation?.delegation_id ?? ctx.command.delegation_id ?? null,
                payload.attempt_id,
              ),
              payload: {
                version: 1,
                attempt_id: payload.attempt_id,
                request_id: payload.request_id,
                amount: payload.amount,
                currency: payload.currency,
                revision: payload.revision,
                reason: evaluation.reason,
                invoice_id: payload.invoice_id,
              },
              nextAttemptAt: now,
            });

            if (delegation) {
              await tx.insertCommand(ctx.tenant, {
                connectionId: ctx.connectionId,
                delegationId: delegation.delegation_id,
                operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
                idempotencyKey: buildAlgaPayReadStatusIdempotencyKey(
                  delegation.delegation_id,
                  `confirm_${payload.attempt_id}`,
                ),
                payload: {
                  version: 1,
                  invoice_id: delegation.invoice_id,
                },
                nextAttemptAt: now,
              });
            }

            return {
              proceed: false as const,
              reason: evaluation.reason,
              downgradeToDefer: true,
            };
          }

          return { proceed: true as const };
        },
      );

      if (!toctouCheck.proceed) {
        return {
          outcome: 'cancelled',
          errorCode: toctouCheck.reason,
        };
      }

      const response = await ctx.client.submitConfirmation(
        {
          attempt_id: payload.attempt_id,
          request_id: payload.request_id,
          amount: payload.amount,
          currency: payload.currency,
          revision: payload.revision,
          decision: 'approve',
          ...(payload.reason ? { reason: sanitizeSyncDetail(payload.reason, 500) } : {}),
        },
        {
          idempotencyKey: ctx.command.idempotency_key,
        },
      );

      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        const reservation = await tx.findAttemptReservationByAttemptRef(
          ctx.tenant,
          ctx.connectionId,
          payload.attempt_id,
        );
        if (!reservation) return;
        const targetStatus: AlgapayAttemptReservationStatus =
          response.status === 'accepted' ? 'confirmed' : 'released';
        await transitionReservationMonotonically(
          tx,
          ctx.tenant,
          ctx.connectionId,
          reservation,
          targetStatus,
          ctx.clock(),
        );
      });

      return { outcome: 'succeeded' };
    },
    onConflict: async (ctx, error, currentState) => {
      const now = ctx.clock();
      const nowIso = now.toISOString();
      const parsedPayload = ConfirmationApproveCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsedPayload.success) {
        return {
          outcome: 'park',
          errorCode: sanitizeSyncErrorCode(error.code || 'confirmation_conflict'),
          detail: 'Confirmation approve payload was invalid during conflict resolution.',
        };
      }
      const payload = parsedPayload.data;

      const parsedCanonical = PaymentRequestSchema.safeParse(currentState);
      const canonical = parsedCanonical.success ? parsedCanonical.data : null;
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id ?? null;
      const delegation = delegationId
        ? await ctx.store.findDelegationById(ctx.tenant, delegationId)
        : (ctx.route.delegation ?? null);

      const delegationPatch = canonical
        ? buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          })
        : undefined;

      const paymentsResult = await listPaymentsForRequest(ctx.client, payload.request_id);
      const attemptPayments = paymentsResult.ok
        ? paymentsResult.payments.filter((p) => p.attempt_id === payload.attempt_id)
        : [];
      const conflictStatus = readConflictAttemptStatus(error.currentState);

      // 1. Remote payment for this attempt already reached a terminal state -> resolve reservation.
      if (attemptPayments.some((p) => TERMINAL_PAYMENT_STATUSES.has(p.status))) {
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );
          if (reservation) {
            await transitionReservationMonotonically(
              tx,
              ctx.tenant,
              ctx.connectionId,
              reservation,
              'resolved',
              now,
            );
          }
        });
        return {
          outcome: 'cancelled',
          errorCode: sanitizeSyncErrorCode(error.code || 'attempt_already_resolved'),
          delegationPatch,
        };
      }

      // 2. Remote proves attempt is accepted / processing -> keep reservation confirmed & active.
      if (
        attemptPayments.some((p) => p.status === 'processing') ||
        conflictStatus === 'accepted'
      ) {
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );
          if (reservation) {
            await transitionReservationMonotonically(
              tx,
              ctx.tenant,
              ctx.connectionId,
              reservation,
              'confirmed',
              now,
            );
          }
        });
        return {
          outcome: 'succeeded',
          delegationPatch,
        };
      }

      // 3. Remote authoritatively proves attempt is deferred or expired and no payment exists.
      const remoteProvesInactive =
        paymentsResult.ok &&
        attemptPayments.length === 0 &&
        canonical !== null &&
        canonical.active_attempt_id !== payload.attempt_id &&
        (conflictStatus === 'deferred' ||
          conflictStatus === 'expired' ||
          error.code === 'authority_expired');

      if (remoteProvesInactive) {
        const targetStatus: AlgapayAttemptReservationStatus =
          conflictStatus === 'expired' ? 'expired' : 'released';
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );
          if (reservation) {
            await transitionReservationMonotonically(
              tx,
              ctx.tenant,
              ctx.connectionId,
              reservation,
              targetStatus,
              now,
            );
          }
        });
        return {
          outcome: 'cancelled',
          errorCode: sanitizeSyncErrorCode(error.code || 'confirmation_conflict'),
          delegationPatch,
        };
      }

      // 4. Ambiguous remote outcome: keep reservation active, schedule read_reconcile, park command.
      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        await enqueueAlgaPayConfirmationReconcileInTx(tx, {
          tenant: ctx.tenant,
          connectionId: ctx.connectionId,
          delegationId,
          attemptId: payload.attempt_id,
          requestId: payload.request_id,
          nextAttemptAt: now,
        });
      });

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'confirmation_conflict'),
        detail:
          'Confirmation conflict left remote attempt outcome ambiguous; keeping reservation active pending reconciliation.',
        delegationPatch,
      };
    },
  };
}

// ── Outbound Command Handler: `confirmation.defer` ───────────────────────────

export function createAlgaPayConfirmationDeferHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
    category: 'mutation',
    requiredGrant: 'confirmations:write',
    requiresUsableAuthority: false,
    requiresSyncedState: false,
    getRemoteRequestId: (cmd, route) => {
      const fromPayload = cmd.payload?.request_id;
      return typeof fromPayload === 'string' && fromPayload.length > 0
        ? fromPayload
        : (route.delegation?.remote_request_id ?? null);
    },
    execute: async (ctx) => {
      const parsed = ConfirmationDeferCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Confirmation defer outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;

      await ctx.client.submitConfirmation(
        {
          attempt_id: payload.attempt_id,
          request_id: payload.request_id,
          amount: payload.amount,
          currency: payload.currency,
          revision: payload.revision,
          decision: 'defer',
          reason: sanitizeSyncDetail(payload.reason, 500),
        },
        {
          idempotencyKey: ctx.command.idempotency_key,
        },
      );

      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        const reservation = await tx.findAttemptReservationByAttemptRef(
          ctx.tenant,
          ctx.connectionId,
          payload.attempt_id,
        );
        if (reservation) {
          await transitionReservationMonotonically(
            tx,
            ctx.tenant,
            ctx.connectionId,
            reservation,
            'released',
            ctx.clock(),
          );
        }
      });

      return { outcome: 'succeeded' };
    },
    onConflict: async (ctx, error, currentState) => {
      const now = ctx.clock();
      const nowIso = now.toISOString();
      const parsedPayload = ConfirmationDeferCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsedPayload.success) {
        return {
          outcome: 'park',
          errorCode: sanitizeSyncErrorCode(error.code || 'defer_conflict'),
          detail: 'Confirmation defer payload was invalid during conflict resolution.',
        };
      }
      const payload = parsedPayload.data;

      const parsedCanonical = PaymentRequestSchema.safeParse(currentState);
      const canonical = parsedCanonical.success ? parsedCanonical.data : null;
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id ?? null;
      const delegation = delegationId
        ? await ctx.store.findDelegationById(ctx.tenant, delegationId)
        : (ctx.route.delegation ?? null);

      const delegationPatch = canonical
        ? buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          })
        : undefined;

      const paymentsResult = await listPaymentsForRequest(ctx.client, payload.request_id);
      const attemptPayments = paymentsResult.ok
        ? paymentsResult.payments.filter((p) => p.attempt_id === payload.attempt_id)
        : [];
      const conflictStatus = readConflictAttemptStatus(error.currentState);

      if (attemptPayments.some((p) => TERMINAL_PAYMENT_STATUSES.has(p.status))) {
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );
          if (reservation) {
            await transitionReservationMonotonically(
              tx,
              ctx.tenant,
              ctx.connectionId,
              reservation,
              'resolved',
              now,
            );
          }
        });
        return { outcome: 'succeeded', delegationPatch };
      }

      if (
        attemptPayments.some((p) => p.status === 'processing') ||
        conflictStatus === 'accepted'
      ) {
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );
          if (reservation) {
            await transitionReservationMonotonically(
              tx,
              ctx.tenant,
              ctx.connectionId,
              reservation,
              'confirmed',
              now,
            );
          }
        });
        return {
          outcome: 'cancelled',
          errorCode: 'attempt_already_accepted',
          delegationPatch,
        };
      }

      const remoteProvesInactive =
        paymentsResult.ok &&
        attemptPayments.length === 0 &&
        canonical !== null &&
        canonical.active_attempt_id !== payload.attempt_id;

      if (remoteProvesInactive) {
        const targetStatus: AlgapayAttemptReservationStatus =
          conflictStatus === 'expired' ? 'expired' : 'released';
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          const reservation = await tx.findAttemptReservationByAttemptRef(
            ctx.tenant,
            ctx.connectionId,
            payload.attempt_id,
          );
          if (reservation) {
            await transitionReservationMonotonically(
              tx,
              ctx.tenant,
              ctx.connectionId,
              reservation,
              targetStatus,
              now,
            );
          }
        });
        return { outcome: 'succeeded', delegationPatch };
      }

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'defer_conflict'),
        detail: 'Confirmation defer conflicted with ambiguous remote state; reconciliation required.',
        delegationPatch,
      };
    },
  };
}

// ── Outbound Command Handler: `confirmation.reconcile` (`read_reconcile`) ────

export function createAlgaPayConfirmationReconcileHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_CONFIRMATION_RECONCILE,
    category: 'read_reconcile',
    requiredGrant: ['payment_requests:read', 'payments:read'],
    requiresUsableAuthority: false,
    requiresSyncedState: false,
    getRemoteRequestId: (cmd, route) => {
      const fromPayload = cmd.payload?.request_id;
      return typeof fromPayload === 'string' && fromPayload.length > 0
        ? fromPayload
        : (route.delegation?.remote_request_id ?? null);
    },
    execute: async (ctx) => {
      const parsed = ConfirmationReconcileCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Confirmation reconcile outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const now = ctx.clock();
      const nowIso = now.toISOString();

      const remoteRequest = await ctx.client.getPaymentRequest(payload.request_id);
      const paymentsResult = await listPaymentsForRequest(ctx.client, payload.request_id);
      if (!paymentsResult.ok) {
        return {
          outcome: 'defer',
          errorCode: 'payments_lookup_unavailable',
          delayMs: STILL_ACTIVE_RECONCILE_DELAY_MS,
        };
      }

      const attemptPayments = paymentsResult.payments.filter(
        (p) => p.attempt_id === payload.attempt_id,
      );

      const delegationId =
        payload.delegation_id ?? ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id ?? null;
      const existingDelegation = delegationId
        ? await ctx.store.findDelegationById(ctx.tenant, delegationId)
        : (ctx.route.delegation ?? null);

      const delegationPatch = existingDelegation
        ? buildDelegationPatchFromRemoteRequest(existingDelegation, remoteRequest, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          })
        : undefined;

      let stillActiveRemotely = false;

      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        const reservation = await tx.findAttemptReservationByAttemptRef(
          ctx.tenant,
          ctx.connectionId,
          payload.attempt_id,
        );
        if (!reservation || TERMINAL_RESERVATION_STATUSES.has(reservation.status)) {
          return;
        }

        if (attemptPayments.some((p) => TERMINAL_PAYMENT_STATUSES.has(p.status))) {
          await transitionReservationMonotonically(
            tx,
            ctx.tenant,
            ctx.connectionId,
            reservation,
            'resolved',
            now,
          );
          return;
        }

        if (attemptPayments.some((p) => p.status === 'processing')) {
          await transitionReservationMonotonically(
            tx,
            ctx.tenant,
            ctx.connectionId,
            reservation,
            'confirmed',
            now,
          );
          stillActiveRemotely = true;
          return;
        }

        if (remoteRequest.active_attempt_id === payload.attempt_id) {
          stillActiveRemotely = true;
          return;
        }

        const expiresMs =
          reservation.expires_at instanceof Date
            ? reservation.expires_at.getTime()
            : Date.parse(String(reservation.expires_at));
        const targetStatus: AlgapayAttemptReservationStatus =
          Number.isFinite(expiresMs) && now.getTime() >= expiresMs ? 'expired' : 'released';
        await transitionReservationMonotonically(
          tx,
          ctx.tenant,
          ctx.connectionId,
          reservation,
          targetStatus,
          now,
        );
      });

      if (stillActiveRemotely) {
        return {
          outcome: 'defer',
          errorCode: 'attempt_still_active_remotely',
          delayMs: STILL_ACTIVE_RECONCILE_DELAY_MS,
          delegationPatch,
        };
      }

      return {
        outcome: 'succeeded',
        delegationPatch,
      };
    },
  };
}

// ── Snapshot Repair Reconciler ───────────────────────────────────────────────

export function createAlgaPayAttemptReservationSnapshotReconciler(): AlgaPaySnapshotReconciler {
  return async (ctx) => {
    const { tenant, connectionId, snapshot, tx, clock, recordDiscrepancy } = ctx;
    const now = clock();

    const activeReservations = await tx.listActiveAttemptReservationsByConnection(
      tenant,
      connectionId,
    );
    if (activeReservations.length === 0) return;

    const txnsByAttemptId = new Map<string, Payment[]>();
    for (const payment of snapshot.transactions) {
      if (!payment.attempt_id) continue;
      const list = txnsByAttemptId.get(payment.attempt_id) ?? [];
      list.push(payment);
      txnsByAttemptId.set(payment.attempt_id, list);
    }

    const delegations = await tx.listDelegationsByConnection(tenant, connectionId);
    const delegationById = new Map(delegations.map((d) => [d.delegation_id, d]));
    const openReqByRequestId = new Map<string, PaymentRequest>(
      snapshot.open_payment_requests.map((r) => [r.request_id, r]),
    );

    for (const reservation of activeReservations) {
      const txns = txnsByAttemptId.get(reservation.attempt_ref) ?? [];

      if (txns.some((t) => TERMINAL_PAYMENT_STATUSES.has(t.status))) {
        await transitionReservationMonotonically(
          tx,
          tenant,
          connectionId,
          reservation,
          'resolved',
          now,
        );
        continue;
      }

      if (txns.some((t) => t.status === 'processing')) {
        await transitionReservationMonotonically(
          tx,
          tenant,
          connectionId,
          reservation,
          'confirmed',
          now,
        );
        continue;
      }

      const delegation = delegationById.get(reservation.delegation_id) ?? null;
      const openReq = delegation?.remote_request_id
        ? (openReqByRequestId.get(delegation.remote_request_id) ?? null)
        : null;

      if (openReq) {
        if (openReq.active_attempt_id === reservation.attempt_ref) {
          // Still active remotely: keep reservation active.
          continue;
        }
        const expiresMs =
          reservation.expires_at instanceof Date
            ? reservation.expires_at.getTime()
            : Date.parse(String(reservation.expires_at));
        if (Number.isFinite(expiresMs) && now.getTime() > expiresMs) {
          await transitionReservationMonotonically(
            tx,
            tenant,
            connectionId,
            reservation,
            'expired',
            now,
          );
          continue;
        }
        // Open request no longer lists this attempt_ref before expiry: verify via read_reconcile
        // rather than blindly releasing.
        await enqueueAlgaPayConfirmationReconcileInTx(tx, {
          tenant,
          connectionId,
          delegationId: reservation.delegation_id,
          attemptId: reservation.attempt_ref,
          requestId: openReq.request_id,
          nextAttemptAt: now,
        });
        continue;
      }

      // Request absent from open_payment_requests and no transaction found for attempt_ref:
      // keep reservation active, record discrepancy, and schedule read_reconcile.
      recordDiscrepancy({
        code: 'unresolved_attempt_reservation',
        entityType: 'delegation',
        entityRef: reservation.delegation_id,
        detail:
          'Active attempt reservation had no matching snapshot transaction or open request; scheduled read reconciliation.',
      });
      if (delegation?.remote_request_id) {
        await enqueueAlgaPayConfirmationReconcileInTx(tx, {
          tenant,
          connectionId,
          delegationId: reservation.delegation_id,
          attemptId: reservation.attempt_ref,
          requestId: delegation.remote_request_id,
          nextAttemptAt: now,
        });
      }
    }
  };
}

// ── Registry Registration Helper ─────────────────────────────────────────────

export function registerAlgaPayConfirmationHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  options: RegisterHandlerOptions = {},
): AlgaPaySyncHandlerRegistry {
  registry.registerEventHandler(
    'collection.confirmation_requested',
    createAlgaPayConfirmationRequestedEventHandler(),
    options,
  );
  registry.registerCommandHandler(createAlgaPayConfirmationApproveHandler(), options);
  registry.registerCommandHandler(createAlgaPayConfirmationDeferHandler(), options);
  registry.registerCommandHandler(createAlgaPayConfirmationReconcileHandler(), options);
  registry.registerSnapshotReconciler(
    'attempt_reservations',
    createAlgaPayAttemptReservationSnapshotReconciler(),
    options,
  );
  return registry;
}
