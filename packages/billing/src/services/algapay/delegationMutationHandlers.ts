import { createAlgaPayExternalRefundResumeHandler } from './externalRefundResume';
import { createAlgaPayRepaymentReleaseHandler, createAlgaPayRetiredRepaymentWithdrawalHandler } from './repaymentReleaseHandler';
import { z } from 'zod';
import {
  AlgaPayValidationError,
  IsoDateSchema,
  IsoDateTimeSchema,
  OpaqueReferenceSchema,
  PatchPaymentRequestRequestSchema,
  PaymentRequestSchema,
  PositiveMinorUnitAmountSchema,
  RenewPaymentRequestRequestSchema,
  RevisionSchema,
  WithdrawPaymentRequestRequestSchema,
  type PatchPaymentRequestRequest,
  type PaymentRequest,
  type RenewPaymentRequestRequest,
  type WithdrawPaymentRequestRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  buildAlgaPayWithdrawIdempotencyKey,
  buildDelegationPatchFromRemoteRequest,
  evaluateRenewalPreconditions,
  isDelegationAuthorityExpired,
  normalizeCoordinationState,
  parseMinorAmount,
} from './delegationMutationGuard';
import { deferWhileExternalRefundHeld } from './externalRefundDeferral';
import { hasLiveRepaymentClose } from './repaymentRefundState';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import type {
  AlgaPayCommandHandler,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistryCore';

const REPAYMENT_HOLD_REASON = 'repayment_collection_hold';
const REPAYMENT_REFUND_OWNS_CLOSE = 'repayment_refund_owns_close';

/**
 * Outbox command handlers for Slice S9 delegation consistency
 * (plan pl-9b55ce36, feature F007):
 *  - `payment_request.amend`       -> `PATCH /v1/payment-requests/{id}` (`If-Match`, `Idempotency-Key`)
 *  - `payment_request.withdraw`    -> `POST /v1/payment-requests/{id}/withdraw` (`If-Match`, `Idempotency-Key`)
 *  - `payment_request.renew`       -> `POST /v1/payment-requests/{id}/renew` (`If-Match`, `Idempotency-Key`)
 *  - `payment_request.read_status` -> `GET /v1/payment-requests/{id}` (`read_reconcile`)
 *
 * Shared CE + EE code with zero `ee/` imports.
 *
 * AlgaPay dependency (S12): AlgaPay v1 has no checkout-cancellation endpoint, and
 * `/payment-requests/{id}/withdraw` rejects while a checkout/collection attempt is
 * active (`409 active_collection_attempt`). Withdrawing a request therefore does
 * not cancel an already open hosted checkout. PSA must invalidate stale hosted
 * links locally and rely on AlgaPay rechecking revision and authority on
 * authorization-time submission for pre-existing checkout sessions.
 */

export const PaymentRequestAmendCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    if_match_revision: RevisionSchema,
    amount: PositiveMinorUnitAmountSchema.optional(),
    expected_amount_paid: z.number().int().nonnegative().optional(),
    due_date: IsoDateSchema.optional(),
    reason: z.string().min(1).max(500).optional(),
    local_change_version: z.number().int().positive().optional(),
  })
  .strict()
  .refine((data) => data.amount !== undefined || data.due_date !== undefined, {
    message: 'Amendment payload must specify at least amount or due_date.',
  })
  .refine((data) => data.amount === undefined || Number.isSafeInteger(data.amount + (data.expected_amount_paid ?? 0)), {
    message: 'Amended request total must be a safe integer.',
  });

export type PaymentRequestAmendCommandPayload = z.infer<
  typeof PaymentRequestAmendCommandPayloadSchema
>;

export const PaymentRequestWithdrawCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    if_match_revision: RevisionSchema,
    local_change_version: z.number().int().positive().optional(),
    requires_zero_balance: z.boolean().optional(),
    reason: z.string().min(1).max(500),
    initiator_reference: OpaqueReferenceSchema.optional(),
  })
  .strict();

export type PaymentRequestWithdrawCommandPayload = z.infer<
  typeof PaymentRequestWithdrawCommandPayloadSchema
>;

export const PaymentRequestRenewCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    if_match_revision: RevisionSchema,
    authority_until: IsoDateTimeSchema.optional(),
    reason: z.string().min(1).max(500).optional(),
  })
  .strict();

export type PaymentRequestRenewCommandPayload = z.infer<
  typeof PaymentRequestRenewCommandPayloadSchema
>;

export const PaymentRequestReadStatusCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
  })
  .strict();

export type PaymentRequestReadStatusCommandPayload = z.infer<
  typeof PaymentRequestReadStatusCommandPayloadSchema
>;

const DEFER_DELAY_MS = 5_000;
const RENEWAL_BLOCKED_DELAY_MS = 15_000;

async function hasActiveReservationForDelegation(
  ctx: Parameters<AlgaPayCommandHandler['execute']>[0],
  delegationId: string,
): Promise<boolean> {
  const reservations = await ctx.store.listActiveAttemptReservationsByTenant(ctx.tenant);
  return reservations.some(
    (r) =>
      r.connection_id === ctx.connectionId &&
      r.delegation_id === delegationId &&
      (r.status === 'reserved' || r.status === 'confirmed'),
  );
}

function hasAmendedBalance(request: PaymentRequest, payload: PaymentRequestAmendCommandPayload): boolean {
  const expectedPaid = payload.expected_amount_paid ?? 0;
  return payload.amount === undefined || (
    request.amount_paid === expectedPaid &&
    request.amount === payload.amount + expectedPaid &&
    request.amount_remaining === payload.amount
  );
}

/**
 * `payment_request.amend` — executes `PATCH /v1/payment-requests/{id}` with `If-Match`
 * and `Idempotency-Key`. Blocked at authority expiry (`requiresUsableAuthority: true`).
 */
export function createAlgaPayPaymentRequestAmendHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
    category: 'mutation',
    requiredGrant: 'payment_requests:write',
    requiresUsableAuthority: true,
    getRemoteRequestId: (_cmd, route) => route.delegation?.remote_request_id ?? null,
    execute: async (ctx) => {
      const parsed = PaymentRequestAmendCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request amend outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      if (!delegationId) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request amend command is missing delegation_id.',
        });
      }

      const delegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegationId)) ?? ctx.route.delegation;
      if (!delegation) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay delegation not found for amend command.',
        });
      }

      if (!delegation.remote_request_id) {
        return {
          outcome: 'defer',
          errorCode: 'awaiting_remote_publish',
          delayMs: DEFER_DELAY_MS,
        };
      }

      if (delegation.coordination_state?.repayment_hold_adjustment_id) {
        return { outcome: 'cancelled', errorCode: 'repayment_collection_held' };
      }

      if (delegation.state === 'paid' || delegation.state === 'withdrawn') {
        return {
          outcome: 'park',
          errorCode:
            delegation.state === 'paid' ? 'remote_already_settled' : 'remote_already_withdrawn',
          detail: `Cannot amend a payment request in terminal state "${delegation.state}".`,
        };
      }

      const replacementRevision = delegation.coordination_state?.repayment_manual_request_revision;
      if (replacementRevision && payload.if_match_revision < replacementRevision) {
        return { outcome: 'cancelled', errorCode: 'superseded_repayment_request' };
      }

      // Reject a stale amend command server-side instead of sending an outdated
      // amount/version after a newer manual credit, reversal, void, or refund.
      const coord = normalizeCoordinationState(delegation.coordination_state);
      const latestLocalVersion = Number(coord.pending_local_change_version ?? 0) || 0;
      if (
        typeof payload.local_change_version === 'number' &&
        payload.local_change_version < latestLocalVersion
      ) {
        return {
          outcome: 'cancelled',
          errorCode: 'superseded_by_newer_mutation',
          detail: `Amend command local_change_version ${payload.local_change_version} was superseded by newer local change version ${latestLocalVersion}.`,
        };
      }
      const currentPendingAmount = parseMinorAmount(delegation.pending_amount_minor);
      if (
        payload.amount !== undefined &&
        currentPendingAmount !== null &&
        currentPendingAmount !== payload.amount
      ) {
        return {
          outcome: 'cancelled',
          errorCode: 'superseded_by_newer_mutation',
          detail: `Amend command amount ${payload.amount} no longer matches pending delegated balance ${currentPendingAmount}.`,
        };
      }

      if (await hasActiveReservationForDelegation(ctx, delegation.delegation_id)) {
        return {
          outcome: 'defer',
          errorCode: 'active_attempt_reservation',
          delayMs: DEFER_DELAY_MS,
        };
      }

      const held = await deferWhileExternalRefundHeld(ctx, delegation.invoice_id);
      if (held) return held;

      // Keep the desired remainder in the outbox. PATCH takes the request total.
      // The paid offset is pinned at enqueue so a lost response can replay the same body.
      const expectedPaid = payload.expected_amount_paid ?? 0;
      if (payload.amount !== undefined) {
        const remote = await ctx.client.getPaymentRequest(delegation.remote_request_id);
        if (remote.amount_paid !== expectedPaid) {
          return {
            outcome: 'park',
            errorCode: 'amend_paid_amount_mismatch',
            detail: 'AlgaPay reports a different paid amount than the posted ledger amount for this amendment.',
            delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, remote, ctx.clock().toISOString(), {
              writerGeneration: ctx.route.writerGeneration,
              markReconciliationRequired: true,
              blockedReasonOverride: 'amend_paid_amount_mismatch',
            }),
          };
        }
      }
      const patchBody: PatchPaymentRequestRequest = PatchPaymentRequestRequestSchema.parse({
        ...(payload.amount !== undefined ? { amount: payload.amount + expectedPaid } : {}),
        ...(payload.due_date !== undefined ? { due_date: payload.due_date } : {}),
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
      });

      const latest = await ctx.store.findDelegationById(ctx.tenant, delegation.delegation_id);
      if (latest?.coordination_state?.repayment_hold_adjustment_id) {
        return { outcome: 'cancelled', errorCode: 'repayment_collection_held' };
      }
      const updated = await ctx.client.patchPaymentRequest(
        delegation.remote_request_id,
        patchBody,
        {
          ifMatch: payload.if_match_revision,
          idempotencyKey: ctx.command.idempotency_key,
        },
      );

      const latestDelegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegation.delegation_id)) ?? delegation;
      const balanceMatches = hasAmendedBalance(updated, payload);
      return {
        ...(balanceMatches
          ? { outcome: 'succeeded' as const }
          : { outcome: 'park' as const, errorCode: 'amend_balance_mismatch' }),
        delegationPatch: buildDelegationPatchFromRemoteRequest(
          latestDelegation,
          updated,
          ctx.clock().toISOString(),
          {
            writerGeneration: ctx.route.writerGeneration,
            clearAmendPending: balanceMatches,
            markReconciliationRequired: !balanceMatches,
            ...(balanceMatches ? {} : { blockedReasonOverride: 'amend_balance_mismatch' }),
          },
        ),
      };
    },
    onConflict: async (ctx, error, currentState) => {
      const now = ctx.clock();
      const nowIso = now.toISOString();
      const parsedPayload = PaymentRequestAmendCommandPayloadSchema.safeParse(ctx.command.payload);
      const parsedCanonical = PaymentRequestSchema.safeParse(currentState);
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      const delegation = delegationId
        ? await ctx.store.findDelegationById(ctx.tenant, delegationId)
        : (ctx.route.delegation ?? null);

      const canonical = parsedCanonical.success ? parsedCanonical.data : null;

      // 1. Active remote collection attempt: reconcile metadata and retry with backoff.
      if (
        error.code === 'active_collection_attempt' ||
        (canonical && canonical.active_attempt_id !== null)
      ) {
        const delegationPatch = canonical
          ? buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
              writerGeneration: ctx.route.writerGeneration,
              blockedReasonOverride: 'active_collection_attempt',
            })
          : undefined;
        return {
          outcome: 'retry',
          errorCode: 'active_collection_attempt',
          delegationPatch,
        };
      }

      // 2. Terminal remote state (`paid` or `withdrawn`): never overwrite financial history.
      if (canonical && (canonical.state === 'paid' || canonical.state === 'withdrawn')) {
        const errorCode =
          canonical.state === 'paid' ? 'remote_already_settled' : 'remote_already_withdrawn';
        return {
          outcome: 'park',
          errorCode,
          detail: `Amendment conflicted with terminal remote state "${canonical.state}" and requires reconciliation.`,
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
            markReconciliationRequired: true,
            blockedReasonOverride: errorCode,
          }),
        };
      }

      // 3. Target amount below remote `amount_paid`: never rewrite financial history.
      if (
        canonical &&
        parsedPayload.success &&
        parsedPayload.data.amount !== undefined &&
        parsedPayload.data.amount + (parsedPayload.data.expected_amount_paid ?? 0) < canonical.amount_paid
      ) {
        return {
          outcome: 'park',
          errorCode: 'amend_below_paid',
          detail:
            'Amended balance is lower than the amount already paid in AlgaPay and requires reconciliation.',
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
            markReconciliationRequired: true,
            blockedReasonOverride: 'amend_below_paid',
          }),
        };
      }

      if (canonical && parsedPayload.success && parsedPayload.data.amount !== undefined &&
          canonical.amount_paid !== (parsedPayload.data.expected_amount_paid ?? 0)) {
        return {
          outcome: 'park',
          errorCode: 'amend_paid_amount_mismatch',
          detail: 'AlgaPay paid amount changed before the amendment could be retried.',
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
            markReconciliationRequired: true,
            blockedReasonOverride: 'amend_paid_amount_mismatch',
          }),
        };
      }

      // 4. Stale `If-Match` revision on a live request: reconcile revision and retry unless expired.
      if (error.code === 'revision_conflict' && canonical && parsedPayload.success) {
        const payload = parsedPayload.data;
        const remoteExpired =
          canonical.state === 'expired' ||
          isDelegationAuthorityExpired(
            {
              state: canonical.state,
              authority_expires_at: new Date(canonical.collection.authority_until),
            },
            now,
          );

        if (remoteExpired) {
          const prevCoord = normalizeCoordinationState(delegation?.coordination_state);
          const basePatch = buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
            markReconciliationRequired: true,
            blockedReasonOverride: 'authority_expired',
          });
          return {
            outcome: 'park',
            errorCode: 'authority_expired',
            detail:
              'Collection authority expired before amendment could apply; reconcile and renew before re-amending.',
            delegationPatch: {
              ...basePatch,
              coordination_state: {
                ...prevCoord,
                ...(basePatch.coordination_state ?? {}),
                pending_action: 'authority_update_pending',
                reconciliation_required: true,
                blocked_reason: 'authority_expired',
              },
            },
          };
        }

        const amountMatches = hasAmendedBalance(canonical, payload);
        const dueDateMatches =
          payload.due_date === undefined || canonical.due_date === payload.due_date;
        if (amountMatches && dueDateMatches) {
          return {
            outcome: 'succeeded',
            delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
              writerGeneration: ctx.route.writerGeneration,
              clearAmendPending: true,
            }),
          };
        }

        return {
          outcome: 'retry',
          delayMs: 0,
          errorCode: 'revision_conflict',
          payload: {
            ...payload,
            if_match_revision: canonical.revision,
          },
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          }),
        };
      }

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'amend_conflict'),
        detail: 'Payment request amendment conflicted with remote state and requires reconciliation.',
        ...(canonical
          ? {
              delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
                writerGeneration: ctx.route.writerGeneration,
                markReconciliationRequired: true,
                blockedReasonOverride: sanitizeSyncErrorCode(error.code || 'amend_conflict'),
              }),
            }
          : {}),
      };
    },
  };
}

/**
 * `payment_request.withdraw` — executes `POST /v1/payment-requests/{id}/withdraw` with
 * `If-Match` and `Idempotency-Key`.
 */
export function createAlgaPayPaymentRequestWithdrawHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
    category: 'mutation',
    requiredGrant: 'payment_requests:write',
    requiresUsableAuthority: false,
    getRemoteRequestId: (_cmd, route) => route.delegation?.remote_request_id ?? null,
    execute: async (ctx) => {
      const parsed = PaymentRequestWithdrawCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request withdraw outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      if (!delegationId) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request withdraw command is missing delegation_id.',
        });
      }

      const { delegation, invoice, activeReservations } = await ctx.store.connectionTransaction(
        ctx.tenant,
        ctx.connectionId,
        async (tx) => {
          const invoice = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
          const delegation = await tx.findDelegationById(ctx.tenant, delegationId);
          const activeReservations = await tx.listActiveAttemptReservationsByDelegation(
            ctx.tenant, ctx.connectionId, delegationId,
          );
          return { delegation, invoice, activeReservations };
        },
      );
      if (!delegation || delegation.invoice_id !== payload.invoice_id) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay delegation does not match the invoice on the withdrawal.',
        });
      }

      const replacementRevision = delegation.coordination_state?.repayment_manual_request_revision;
      if (replacementRevision && payload.if_match_revision < replacementRevision) {
        return { outcome: 'cancelled', errorCode: 'superseded_repayment_request' };
      }

      const localVersion = payload.local_change_version ??
        Number(ctx.command.idempotency_key.match(/:v(\d+)$/)?.[1] ?? 0);
      const latestVersion = normalizeCoordinationState(delegation.coordination_state).pending_local_change_version ?? 0;
      const lastMutation = normalizeCoordinationState(delegation.coordination_state).last_local_mutation_kind;
      const balanceWithdrawal = payload.requires_zero_balance ??
        (localVersion > 0 && ['credit_apply', 'credit_reversal', 'outside_payment', 'refund',
          'payment_reversal', 'tax_source_change'].includes(lastMutation ?? ''));
      const superseded = localVersion > 0 && localVersion < latestVersion;
      if (superseded) {
        if (ctx.command.attempt_count > 0 && delegation.remote_request_id) {
          const canonical = await ctx.client.getPaymentRequest(delegation.remote_request_id);
          return {
            outcome: 'cancelled',
            errorCode: 'superseded_local_withdrawal',
            delegationPatch: buildDelegationPatchFromRemoteRequest(
              delegation, canonical, ctx.clock().toISOString(),
            ),
          };
        }
        return { outcome: 'cancelled', errorCode: 'superseded_local_withdrawal' };
      }
      if (balanceWithdrawal) {
        if (!invoice || !Number.isSafeInteger(invoice.balance_due)) {
          return { outcome: 'defer', errorCode: 'withdrawal_balance_unverified', delayMs: DEFER_DELAY_MS };
        }
        if (invoice.balance_due > 0 && !['cancelled', 'void'].includes(invoice.status ?? '')) {
          return { outcome: 'cancelled', errorCode: 'superseded_local_withdrawal' };
        }
      }

      if (delegation.state === 'withdrawn') {
        return { outcome: 'succeeded' };
      }

      if (!delegation.remote_request_id) {
        return {
          outcome: 'defer',
          errorCode: 'awaiting_remote_publish',
          delayMs: DEFER_DELAY_MS,
        };
      }

      if (activeReservations.length > 0) {
        return {
          outcome: 'defer',
          errorCode: 'active_attempt_reservation',
          delayMs: DEFER_DELAY_MS,
        };
      }

      // A queued repayment refund closes the request itself and tolerates the
      // payer finishing first; this command would park and flag that outcome.
      if (payload.reason === REPAYMENT_HOLD_REASON) {
        if (await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => tx.knexTx
            ? hasLiveRepaymentClose(tx.knexTx, ctx.tenant, ctx.connectionId, delegation.delegation_id)
            : false)) {
          return { outcome: 'defer', errorCode: REPAYMENT_REFUND_OWNS_CLOSE, delayMs: DEFER_DELAY_MS };
        }
        // The refund may have finished the job while this command waited. Local
        // state follows the invoice balance after posting, so ask AlgaPay.
        if (ctx.command.last_error_code === REPAYMENT_REFUND_OWNS_CLOSE) {
          const remote = await ctx.client.getPaymentRequest(delegation.remote_request_id);
          if (remote.request_id === delegation.remote_request_id &&
              (remote.state === 'paid' || remote.state === 'withdrawn')) {
            return {
              outcome: 'succeeded',
              delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, remote, ctx.clock().toISOString(), {
                writerGeneration: ctx.route.writerGeneration,
              }),
            };
          }
        }
      }

      const body: WithdrawPaymentRequestRequest = WithdrawPaymentRequestRequestSchema.parse({
        reason: payload.reason,
        ...(payload.initiator_reference
          ? { initiator_reference: payload.initiator_reference }
          : {}),
      });

      const withdrawn = await ctx.client.withdrawPaymentRequest(
        delegation.remote_request_id,
        body,
        {
          ifMatch: payload.if_match_revision,
          idempotencyKey: ctx.command.idempotency_key,
        },
      );

      const latestDelegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegation.delegation_id)) ?? delegation;
      return {
        outcome: 'succeeded',
        delegationPatch: buildDelegationPatchFromRemoteRequest(
          latestDelegation,
          withdrawn,
          ctx.clock().toISOString(),
          {
            writerGeneration: ctx.route.writerGeneration,
            clearWithdrawPending: true,
          },
        ),
      };
    },
    onConflict: async (ctx, error, currentState) => {
      const nowIso = ctx.clock().toISOString();
      const parsedPayload = PaymentRequestWithdrawCommandPayloadSchema.safeParse(ctx.command.payload);
      const parsedCanonical = PaymentRequestSchema.safeParse(currentState);
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      const delegation = delegationId
        ? await ctx.store.findDelegationById(ctx.tenant, delegationId)
        : (ctx.route.delegation ?? null);

      const canonical = parsedCanonical.success ? parsedCanonical.data : null;

      // 1. Active collection attempt: keep pending withdrawal and retry until the attempt finishes.
      if (
        error.code === 'active_collection_attempt' ||
        (canonical && canonical.active_attempt_id !== null)
      ) {
        return {
          outcome: 'retry',
          errorCode: 'active_collection_attempt',
          ...(canonical
            ? {
                delegationPatch: buildDelegationPatchFromRemoteRequest(
                  delegation,
                  canonical,
                  nowIso,
                  {
                    writerGeneration: ctx.route.writerGeneration,
                    blockedReasonOverride: 'active_collection_attempt',
                  },
                ),
              }
            : {}),
        };
      }

      // 2. Remote already withdrawn -> reconcile locally and mark command succeeded.
      if (canonical && canonical.state === 'withdrawn') {
        return {
          outcome: 'succeeded',
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
            clearWithdrawPending: true,
          }),
        };
      }

      // 3. Remote already paid -> park and flag reconciliation discrepancy!
      if (canonical && canonical.state === 'paid') {
        return {
          outcome: 'park',
          errorCode: 'remote_already_settled',
          detail:
            'Withdrawal conflicted because the payment request was already settled in AlgaPay.',
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
            markReconciliationRequired: true,
            blockedReasonOverride: 'remote_already_settled',
          }),
        };
      }

      // 4. Stale `If-Match` revision on non-terminal request -> reconcile revision and retry.
      if (error.code === 'revision_conflict' && canonical && parsedPayload.success) {
        return {
          outcome: 'retry',
          delayMs: 0,
          errorCode: 'revision_conflict',
          payload: {
            ...parsedPayload.data,
            if_match_revision: canonical.revision,
          },
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          }),
        };
      }

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'withdraw_conflict'),
        detail:
          'Payment request withdrawal conflicted with remote state and requires reconciliation.',
        ...(canonical
          ? {
              delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
                writerGeneration: ctx.route.writerGeneration,
                markReconciliationRequired: true,
                blockedReasonOverride: sanitizeSyncErrorCode(error.code || 'withdraw_conflict'),
              }),
            }
          : {}),
      };
    },
  };
}

/**
 * `payment_request.renew` — executes `POST /v1/payment-requests/{id}/renew` with
 * `If-Match` and `Idempotency-Key` ONLY AFTER local changes, outside-settlement discrepancies,
 * active reservations, and incoming events/snapshot reconcile.
 */
export function createAlgaPayPaymentRequestRenewHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
    category: 'renewal',
    requiredGrant: 'payment_requests:write',
    requiresSyncedState: true,
    requiresUsableAuthority: false,
    getRemoteRequestId: (_cmd, route) => route.delegation?.remote_request_id ?? null,
    execute: async (ctx) => {
      const parsed = PaymentRequestRenewCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request renew outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      if (!delegationId) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request renew command is missing delegation_id.',
        });
      }

      const delegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegationId)) ?? ctx.route.delegation;
      if (!delegation) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay delegation not found for renew command.',
        });
      }

      const replacementRevision = delegation.coordination_state?.repayment_manual_request_revision;
      if (replacementRevision && payload.if_match_revision < replacementRevision) {
        return { outcome: 'cancelled', errorCode: 'superseded_repayment_request' };
      }

      const held = await deferWhileExternalRefundHeld(ctx, delegation.invoice_id);
      if (held) return held;

      const [activeReservations, openCommands] = await Promise.all([
        ctx.store
          .listActiveAttemptReservationsByTenant(ctx.tenant)
          .then((rows) =>
            rows.filter(
              (r) =>
                r.connection_id === ctx.connectionId &&
                r.delegation_id === delegation.delegation_id,
            ),
          ),
        ctx.store
          .listCommandsByConnection(ctx.tenant, ctx.connectionId, {
            statuses: ['pending', 'in_flight'],
          })
          .then((rows) => rows.filter((c) => c.delegation_id === delegation.delegation_id)),
      ]);

      const gate = evaluateRenewalPreconditions({
        delegation,
        activeReservations,
        openCommands,
        ignoreCommandId: ctx.command.command_id,
      });
      if (!gate.allowed) {
        if (gate.code === 'repayment_collection_held') {
          return { outcome: 'cancelled', errorCode: gate.code };
        }
        if (gate.code === 'renewal_terminal_state') {
          return {
            outcome: 'park',
            errorCode: gate.code,
            detail: gate.message,
          };
        }
        return {
          outcome: 'defer',
          errorCode: gate.code ?? 'renewal_blocked_unreconciled_changes',
          delayMs: RENEWAL_BLOCKED_DELAY_MS,
        };
      }

      const renewBody: RenewPaymentRequestRequest = RenewPaymentRequestRequestSchema.parse({
        ...(payload.authority_until ? { authority_until: payload.authority_until } : {}),
        ...(payload.reason ? { reason: sanitizeSyncDetail(payload.reason, 500) } : {}),
      });

      const renewed = await ctx.client.renewPaymentRequest(
        delegation.remote_request_id!,
        renewBody,
        {
          ifMatch: payload.if_match_revision,
          idempotencyKey: ctx.command.idempotency_key,
        },
      );

      const latestDelegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegation.delegation_id)) ?? delegation;
      return {
        outcome: 'succeeded',
        delegationPatch: buildDelegationPatchFromRemoteRequest(
          latestDelegation,
          renewed,
          ctx.clock().toISOString(),
          {
            writerGeneration: ctx.route.writerGeneration,
            fromRenew: true,
          },
        ),
      };
    },
    onConflict: async (ctx, error, currentState) => {
      const nowIso = ctx.clock().toISOString();
      const parsedPayload = PaymentRequestRenewCommandPayloadSchema.safeParse(ctx.command.payload);
      const parsedCanonical = PaymentRequestSchema.safeParse(currentState);
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      const delegation = delegationId
        ? await ctx.store.findDelegationById(ctx.tenant, delegationId)
        : (ctx.route.delegation ?? null);

      const canonical = parsedCanonical.success ? parsedCanonical.data : null;

      if (
        error.code === 'active_collection_attempt' ||
        (canonical && canonical.active_attempt_id !== null)
      ) {
        return {
          outcome: 'retry',
          errorCode: 'active_collection_attempt',
          ...(canonical
            ? {
                delegationPatch: buildDelegationPatchFromRemoteRequest(
                  delegation,
                  canonical,
                  nowIso,
                  {
                    writerGeneration: ctx.route.writerGeneration,
                    blockedReasonOverride: 'active_collection_attempt',
                  },
                ),
              }
            : {}),
        };
      }

      if (canonical && (canonical.state === 'paid' || canonical.state === 'withdrawn')) {
        return {
          outcome: 'park',
          errorCode:
            canonical.state === 'paid' ? 'remote_already_settled' : 'remote_already_withdrawn',
          detail: `Cannot renew authority for a payment request in terminal state "${canonical.state}".`,
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          }),
        };
      }

      if (error.code === 'revision_conflict' && canonical && parsedPayload.success) {
        const localEffective = parseMinorAmount(delegation?.effective_amount_minor);
        const amountChangedRemotely =
          localEffective !== null && canonical.amount_remaining !== localEffective;

        if (amountChangedRemotely) {
          return {
            outcome: 'park',
            errorCode: 'renewal_blocked_reconciliation_required',
            detail:
              'Remote balance changed while renewing authority; reconcile the balance before renewing again.',
            delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
              writerGeneration: ctx.route.writerGeneration,
              markReconciliationRequired: true,
              blockedReasonOverride: 'renewal_remote_balance_changed',
            }),
          };
        }

        return {
          outcome: 'retry',
          delayMs: 0,
          errorCode: 'revision_conflict',
          payload: {
            ...parsedPayload.data,
            if_match_revision: canonical.revision,
          },
          delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
            writerGeneration: ctx.route.writerGeneration,
          }),
        };
      }

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'renew_conflict'),
        detail: 'Authority renewal conflicted with remote state and requires reconciliation.',
        ...(canonical
          ? {
              delegationPatch: buildDelegationPatchFromRemoteRequest(delegation, canonical, nowIso, {
                writerGeneration: ctx.route.writerGeneration,
                markReconciliationRequired: true,
                blockedReasonOverride: sanitizeSyncErrorCode(error.code || 'renew_conflict'),
              }),
            }
          : {}),
      };
    },
  };
}

/**
 * `payment_request.read_status` — executes `GET /v1/payment-requests/{id}` to reconcile
 * revision, state, authority expiry, and effective balance. Allowed even when authority is
 * expired or the connection is `restricted` (`category: 'read_reconcile'`).
 */
export function createAlgaPayPaymentRequestReadStatusHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
    category: 'read_reconcile',
    requiredGrant: 'payment_requests:read',
    requiresUsableAuthority: false,
    getRemoteRequestId: (_cmd, route) => route.delegation?.remote_request_id ?? null,
    execute: async (ctx) => {
      const parsed = PaymentRequestReadStatusCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request read_status outbox payload failed schema validation.',
        });
      }
      const delegationId = ctx.command.delegation_id ?? ctx.route.delegation?.delegation_id;
      if (!delegationId) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request read_status command is missing delegation_id.',
        });
      }

      const delegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegationId)) ?? ctx.route.delegation;
      if (!delegation) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay delegation not found for read_status command.',
        });
      }
      if (!delegation.remote_request_id) {
        return {
          outcome: 'defer',
          errorCode: 'awaiting_remote_publish',
          delayMs: DEFER_DELAY_MS,
        };
      }

      const remote = await ctx.client.getPaymentRequest(delegation.remote_request_id);
      const latestDelegation =
        (await ctx.store.findDelegationById(ctx.tenant, delegation.delegation_id)) ?? delegation;

      if (latestDelegation.coordination_state?.repayment_hold_adjustment_id &&
          remote.request_id === latestDelegation.remote_request_id &&
          remote.revision >= latestDelegation.revision &&
          !['paid', 'withdrawn'].includes(remote.state)) {
        // Revoke the old request (including a partly paid one). The existing
        // withdrawal handler preserves active-attempt conflicts for reconciliation.
        const localVersion = latestDelegation.coordination_state.pending_local_change_version ?? 1;
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
          // While a repayment refund is queued, it owns closing this request.
          if (tx.knexTx && await hasLiveRepaymentClose(
              tx.knexTx, ctx.tenant, ctx.connectionId, latestDelegation.delegation_id)) return;
          await tx.insertCommand(ctx.tenant, {
            connectionId: ctx.connectionId,
            delegationId: latestDelegation.delegation_id,
            operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
            idempotencyKey: buildAlgaPayWithdrawIdempotencyKey(latestDelegation.delegation_id, remote.revision, localVersion),
            payload: {
              version: 1,
              invoice_id: latestDelegation.invoice_id,
              if_match_revision: remote.revision,
              requires_zero_balance: false,
              reason: REPAYMENT_HOLD_REASON,
            },
            nextAttemptAt: ctx.clock(),
          });
        });
      }

      return {
        outcome: 'succeeded',
        delegationPatch: buildDelegationPatchFromRemoteRequest(
          latestDelegation,
          remote,
          ctx.clock().toISOString(),
          {
            writerGeneration: ctx.route.writerGeneration,
          },
        ),
      };
    },
  };
}

/**
 * Registers the S9 amend, withdraw, renew, and read_status command handlers on an S5
 * `AlgaPaySyncHandlerRegistry`.
 */
export function registerAlgaPayDelegationMutationHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  options: RegisterHandlerOptions = {},
): AlgaPaySyncHandlerRegistry {
  registry.registerCommandHandler(createAlgaPayPaymentRequestAmendHandler(), options);
  registry.registerCommandHandler(createAlgaPayPaymentRequestWithdrawHandler(), options);
  registry.registerCommandHandler(createAlgaPayPaymentRequestRenewHandler(), options);
  registry.registerCommandHandler(createAlgaPayPaymentRequestReadStatusHandler(), options);
  registry.registerCommandHandler(createAlgaPayRepaymentReleaseHandler(), options);
  registry.registerCommandHandler(createAlgaPayRetiredRepaymentWithdrawalHandler(), options);
  registry.registerCommandHandler(createAlgaPayExternalRefundResumeHandler(), options);
  return registry;
}
