import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Knex } from 'knex';
import {
  algapayAdjustmentTables, algapayTables,
  type AlgapayAdjustmentAttemptRow,
  type AlgapayCommandOutboxRow,
  type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import {
  AlgaPayValidationError,
  CreateRefundRequestSchema,
  CurrencyCodeSchema,
  OpaqueReferenceSchema,
  PositiveMinorUnitAmountSchema,
  type CreateRefundRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  hasContradictoryRefund, hasContradictoryRefundMovement, hasUnresolvedRefundIdentity, REFUND_ENTITLEMENT_ALREADY_PAID,
} from './adjustmentRefundConflict';
import { deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef } from './publishPolicy';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import type {
  AlgaPayCommandHandler,
  AlgaPayCommandHandlerContext,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistryCore';

/**
 * Outbox command handler for Slice S14 permissioned staff refunds
 * (plan pl-9b55ce36, feature F013):
 *  - `refund.create` -> `POST /v1/refunds` (`Idempotency-Key`, `X-Writer-Generation`)
 *
 * Only events and snapshot reversals attest financial outcomes. Command responses
 * supply remote identities for correlating that evidence, including evidence that
 * arrived before the response was recorded.
 *
 * Shared CE + EE code with zero `ee/` imports.
 */

export const ALGAPAY_OPERATION_REFUND_CREATE = 'refund.create';
export const REFUND_ACK_IDENTITY_CONFLICT = 'refund_ack_identity_conflict';

export const RefundCreateCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    payment_id: OpaqueReferenceSchema,
    original_transaction_id: OpaqueReferenceSchema,
    amount: PositiveMinorUnitAmountSchema,
    currency: CurrencyCodeSchema,
    reason: z.string().trim().min(1).max(500),
    initiator_reference: OpaqueReferenceSchema.optional(),
    remote_refund_id: OpaqueReferenceSchema.optional(),
    remote_transaction_id: OpaqueReferenceSchema.optional(),
    remote_allocation_id: OpaqueReferenceSchema.optional(),
    remote_external_reference: OpaqueReferenceSchema.optional(),
    remote_request_id: OpaqueReferenceSchema.optional(),
  })
  .strict();

export type RefundCreateCommandPayload = z.infer<typeof RefundCreateCommandPayloadSchema>;

/** The first command predates successor attempt keys. */
export function adjustmentRefundCommandKey(
  attempt: Pick<AlgapayAdjustmentAttemptRow, 'attempt_number' | 'leg_id' | 'attempt_id'>,
): string {
  return attempt.attempt_number === 1 ? attempt.leg_id : attempt.attempt_id;
}

export interface ReconciledRefundIndex {
  transactionIds: Set<string>;
  refundIds: Set<string>;
}

/**
 * Indexes all refund outcomes already ingested into `algapay_transaction_identities`
 * (applied `'refund'` rows and `'refund_failed'` rows) so succeeded `refund.create`
 * outbox commands are neither dropped before `pollEvents()` nor double-counted afterward.
 */
export function buildReconciledRefundIndex(
  transactions: ReadonlyArray<Pick<AlgapayTransactionIdentityRow, 'transaction_id' | 'transaction_kind' | 'applied_at' | 'metadata'>>,
): ReconciledRefundIndex {
  const transactionIds = new Set<string>();
  const refundIds = new Set<string>();

  for (const txn of transactions) {
    const isReconciledRefund =
      (txn.transaction_kind === 'refund' && Boolean(txn.applied_at)) ||
      txn.transaction_kind === 'refund_failed';
    if (!isReconciledRefund) continue;

    transactionIds.add(txn.transaction_id);
    if (txn.metadata && typeof txn.metadata === 'object' && !Array.isArray(txn.metadata)) {
      const meta = txn.metadata as Record<string, unknown>;
      for (const key of ['refund_id', 'algapay_refund_id'] as const) {
        const val = meta[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          refundIds.add(val.trim());
        }
      }
    }
  }

  return { transactionIds, refundIds };
}

/**
 * Returns true if a `refund.create` outbox command is still reserving refundable balance:
 *  - Always true for `'pending'` and `'in_flight'` commands.
 *  - True for `'succeeded'` commands whose `remote_transaction_id` / `remote_refund_id`
 *    has not yet been ingested into `algapay_transaction_identities` as an applied `'refund'`
 *    or a `'refund_failed'` row.
 */
export function isRefundCommandAwaitingIngestion(
  cmd: Pick<AlgapayCommandOutboxRow, 'operation' | 'status' | 'payload'>,
  reconciled: ReconciledRefundIndex,
): boolean {
  if (cmd.operation !== ALGAPAY_OPERATION_REFUND_CREATE) return false;
  if (cmd.status === 'pending' || cmd.status === 'in_flight') return true;
  if (cmd.status !== 'succeeded') return false;

  const payload =
    cmd.payload && typeof cmd.payload === 'object' && !Array.isArray(cmd.payload)
      ? (cmd.payload as Record<string, unknown>)
      : {};
  const remoteTxnId =
    typeof payload.remote_transaction_id === 'string' && payload.remote_transaction_id.trim().length > 0
      ? payload.remote_transaction_id.trim()
      : null;
  const remoteRefundId =
    typeof payload.remote_refund_id === 'string' && payload.remote_refund_id.trim().length > 0
      ? payload.remote_refund_id.trim()
      : null;

  if (!remoteTxnId && !remoteRefundId) {
    return false;
  }
  if (remoteTxnId && reconciled.transactionIds.has(remoteTxnId)) {
    return false;
  }
  if (remoteRefundId && reconciled.refundIds.has(remoteRefundId)) {
    return false;
  }
  return true;
}

const REFUND_ACKNOWLEDGMENT_FIELDS = [
  'remote_refund_id', 'remote_transaction_id', 'remote_allocation_id', 'remote_request_id', 'remote_external_reference',
] as const;

function hasRefundAcknowledgmentFields(payload: RefundCreateCommandPayload) {
  return REFUND_ACKNOWLEDGMENT_FIELDS.some(field => payload[field] !== undefined);
}

/** An adjustment acknowledgment authorizes local replay of independently received evidence. */
export async function readRefundAcknowledgment(
  trx: Knex.Transaction, tenant: string, command: AlgapayCommandOutboxRow,
  attempt: AlgapayAdjustmentAttemptRow,
) {
  const parsed = RefundCreateCommandPayloadSchema.safeParse(command.payload);
  if (!parsed.success || !REFUND_ACKNOWLEDGMENT_FIELDS.every(field => parsed.data[field]) ||
    parsed.data.remote_transaction_id === parsed.data.original_transaction_id ||
    command.operation !== ALGAPAY_OPERATION_REFUND_CREATE || !command.delegation_id ||
    command.connection_id !== attempt.connection_id || command.command_id !== attempt.command_id ||
    command.idempotency_key !== adjustmentRefundCommandKey(attempt) ||
    parsed.data.initiator_reference !== command.idempotency_key ||
    (attempt.remote_ref && parsed.data.remote_refund_id !== attempt.remote_ref)) return;
  const payload = parsed.data;
  const ledger = algapayAdjustmentTables(trx, tenant);
  const pay = algapayTables(trx, tenant);
  const [adjustment, leg, delegation, settlement] = await Promise.all([
    ledger.adjustments().findOne({ adjustment_id: attempt.adjustment_id, connection_id: command.connection_id }),
    ledger.legs().findOne({ adjustment_id: attempt.adjustment_id, leg_id: attempt.leg_id, connection_id: command.connection_id, kind: 'cash' }),
    pay.invoiceDelegations().where({ connection_id: command.connection_id, delegation_id: command.delegation_id }).first(),
    pay.transactionIdentities().where({
      connection_id: command.connection_id, transaction_id: payload.original_transaction_id, transaction_kind: 'payment',
    }).whereNotNull('applied_at').first(),
  ]);
  if (!adjustment || !leg || !delegation || !settlement ||
    adjustment.source_invoice_id !== payload.invoice_id || delegation.invoice_id !== payload.invoice_id ||
    (delegation.remote_request_id && delegation.remote_request_id !== payload.remote_request_id &&
      !delegation.coordination_state?.repayment_retired_request_ids?.includes(payload.remote_request_id!)) ||
    settlement.delegation_id !== delegation.delegation_id ||
    adjustment.source_transaction_id !== payload.original_transaction_id ||
    settlement.metadata?.payment_id !== payload.payment_id ||
    settlement.metadata?.alga_payment_id !== adjustment.source_payment_id ||
    adjustment.source_allocation_id === payload.remote_allocation_id ||
    Number(leg.reserved_minor) !== payload.amount || adjustment.currency_code !== payload.currency) return;
  return payload;
}

export function hasUnacknowledgedRefundDispatch(
  attempt: AlgapayAdjustmentAttemptRow,
  command: AlgapayCommandOutboxRow,
  payload: RefundCreateCommandPayload,
) {
  // The worker commits 'unknown' before transport, including on its first lease.
  return attempt.state === 'unknown' && !attempt.remote_ref && !attempt.outcome_evidence &&
    command.idempotency_key === adjustmentRefundCommandKey(attempt) &&
    payload.initiator_reference === command.idempotency_key &&
    !hasRefundAcknowledgmentFields(payload);
}

/**
 * Builds a bounded opaque `Idempotency-Key` for a staff-initiated refund request.
 */
export function buildAlgaPayRefundIdempotencyKey(
  delegationId: string,
  paymentId: string,
  nonce: string,
): string {
  const digest = createHash('sha256')
    .update(`${delegationId}:${paymentId}:${nonce}`)
    .digest('hex')
    .slice(0, 32);
  return `ap_refund_${digest}`;
}

/**
 * Guest checkout uses provider authority. A queued withdrawal or a local hold
 * cannot protect links already issued to the payer.
 */
async function needsRepaymentProtection(
  ctx: AlgaPayCommandHandlerContext, payload: RefundCreateCommandPayload,
): Promise<boolean> {
  const adjustment = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    if (!tx.knexTx) return;
    const attempt = await algapayAdjustmentTables(tx.knexTx, ctx.tenant).attempts().findOne({
      connection_id: ctx.connectionId, command_id: ctx.command.command_id,
    });
    if (!attempt || adjustmentRefundCommandKey(attempt) !== ctx.command.idempotency_key ||
        payload.initiator_reference !== ctx.command.idempotency_key) return;
    // A saved acknowledgment only replays local evidence and sends nothing.
    const current = await algapayTables(tx.knexTx, ctx.tenant).commandOutbox().where({
      connection_id: ctx.connectionId, command_id: ctx.command.command_id,
    }).first();
    if (current?.payload.remote_transaction_id && current.payload.remote_refund_id) return;
    return algapayAdjustmentTables(tx.knexTx, ctx.tenant).adjustments().findOne({
      connection_id: ctx.connectionId, adjustment_id: attempt.adjustment_id,
    });
  });
  if (adjustment?.mode !== 'repayment') return false;
  const delegation = ctx.route.delegation;
  const config = ctx.referenceConfig;
  const requestId = delegation?.remote_request_id;
  if (!requestId || !config || delegation.invoice_id !== adjustment.source_invoice_id ||
      payload.invoice_id !== adjustment.source_invoice_id) return true;
  const remote = await ctx.client.getPaymentRequest(requestId);
  return remote.request_id !== requestId || remote.revision < delegation.revision ||
    remote.currency !== adjustment.currency_code ||
    remote.external_reference !== deriveAlgaPayInvoiceExternalRef(config, ctx.tenant, adjustment.source_invoice_id) ||
    remote.customer_reference !== deriveAlgaPayCustomerRef(config, ctx.tenant, {
      billingProfileId: adjustment.billing_profile_id, clientId: adjustment.client_id,
    }) ||
    !['paid', 'withdrawn'].includes(remote.state) || remote.amount_remaining !== 0 || Boolean(remote.active_attempt_id);
}

/**
 * `refund.create` — executes `POST /v1/refunds` with `Idempotency-Key` and `X-Writer-Generation`.
 * Does NOT require active collection authority (`requiresUsableAuthority: false`) because refunds
 * target already-settled payments whose delegation may be in terminal `paid` or expired state.
 */
export function createAlgaPayRefundCreateHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_REFUND_CREATE,
    category: 'mutation',
    requiredGrant: 'refunds:write',
    requiredCapability: 'refunds',
    requiresUsableAuthority: false,
    getRemoteRequestId: (_cmd, route) => route.delegation?.remote_request_id ?? null,
    execute: async (ctx) => {
      const parsed = RefundCreateCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay refund outbox payload failed schema validation.',
        });
      }
      const claimedPayload = parsed.data;
      // Runs before preparation commits 'unknown', so a withheld refund is not
      // mistaken for a dispatch whose acknowledgment was lost.
      if (await needsRepaymentProtection(ctx, claimedPayload)) {
        return { outcome: 'defer', errorCode: 'repayment_provider_withdrawal_required', delayMs: 60_000 };
      }
      // There is no refund lookup or echoed correlation key in v1. An
      // unacknowledged refund can recover by replaying its exact POST identity
      // or by a snapshot whose financial identity can be independently bound.
      const preparation = await ctx.store.connectionTransaction(
        ctx.tenant, ctx.connectionId, async tx => {
          if (!tx.knexTx) return null;
          const ledger = algapayAdjustmentTables(tx.knexTx, ctx.tenant);
          const attempt = await ledger.attempts().findOne({
            connection_id: ctx.connectionId, command_id: ctx.command.command_id,
          });
          if (!attempt) return null;
          if (adjustmentRefundCommandKey(attempt) !== ctx.command.idempotency_key ||
              claimedPayload.initiator_reference !== ctx.command.idempotency_key) return 'identity_conflict' as const;

          // Another lease holder may already have saved the acknowledgment.
          const current = await algapayTables(tx.knexTx, ctx.tenant).commandOutbox().where({
            connection_id: ctx.connectionId, command_id: ctx.command.command_id,
          }).first();
          const pinned = RefundCreateCommandPayloadSchema.safeParse(current?.payload);
          if (!current || !pinned.success) return 'identity_conflict' as const;
          if (hasRefundAcknowledgmentFields(pinned.data)) {
            const acknowledgment = await readRefundAcknowledgment(tx.knexTx, ctx.tenant, current, attempt);
            return acknowledgment ? { kind: 'replay' as const, payload: acknowledgment } : 'blocked' as const;
          }
          if (pinned.data.initiator_reference !== current.idempotency_key) return 'identity_conflict' as const;

          const adjustment = await ledger.adjustments().findOne({
            adjustment_id: attempt.adjustment_id, connection_id: ctx.connectionId,
          });
          const latest = await ledger.attempts().latest(attempt.adjustment_id, attempt.leg_id);
          if (!adjustment || latest?.attempt_id !== attempt.attempt_id ||
              !['reserved', 'processing', 'unknown'].includes(attempt.state)) return 'obsolete' as const;
          if (await hasContradictoryRefund(tx.knexTx, ctx.tenant, adjustment)) return 'blocked' as const;
          if (await hasContradictoryRefundMovement(tx.knexTx, ctx.tenant, attempt.adjustment_id, attempt.leg_id)) {
            return 'already_paid' as const;
          }
          if (await hasUnresolvedRefundIdentity(
            tx.knexTx, ctx.tenant, adjustment.connection_id, adjustment.source_transaction_id,
            hasUnacknowledgedRefundDispatch(attempt, current, pinned.data) ? current.command_id : undefined,
          )) return 'blocked' as const;

          // Commit before the network call so a crash at any point during
          // dispatch leaves the original attempt and entitlement unresolved.
          const ids = { adjustment_id: attempt.adjustment_id, leg_id: attempt.leg_id };
          const unknown = { state: 'unknown' as const, updated_at: ctx.clock() };
          await ledger.legs().update(ids, unknown);
          await ledger.attempts().update({ ...ids, attempt_id: attempt.attempt_id }, unknown);
          return { kind: 'dispatch' as const, payload: pinned.data };
        },
      );
      if (preparation === 'identity_conflict') {
        return { outcome: 'park', errorCode: REFUND_ACK_IDENTITY_CONFLICT };
      }
      if (preparation === 'obsolete') return { outcome: 'cancelled', errorCode: 'refund_attempt_resolved' };
      if (preparation === 'already_paid') return { outcome: 'park', errorCode: REFUND_ENTITLEMENT_ALREADY_PAID };
      if (preparation === 'blocked') return { outcome: 'defer', errorCode: 'refund_reconciliation_required' };
      const adjustmentCommand = Boolean(preparation);
      const payload = preparation?.payload ?? claimedPayload;
      if (preparation?.kind !== 'replay') {
        const requestBody: CreateRefundRequest = CreateRefundRequestSchema.parse({
          payment_id: payload.payment_id,
          amount: payload.amount,
          currency: payload.currency.toUpperCase(),
          reason: sanitizeSyncDetail(payload.reason, 500),
          ...(payload.initiator_reference ? { initiator_reference: payload.initiator_reference } : {}),
        });

        const refund = await ctx.client.createRefund(requestBody, {
          idempotencyKey: ctx.command.idempotency_key,
          writerGeneration: ctx.route.writerGeneration,
        });

        const pinnedRequestId = ctx.route.delegation?.remote_request_id;
        if (adjustmentCommand && (
          refund.original_transaction_id !== payload.original_transaction_id ||
          refund.transaction_id === payload.original_transaction_id ||
          refund.payment_id !== payload.payment_id || refund.amount !== payload.amount ||
          refund.currency !== payload.currency || (pinnedRequestId && refund.request_id !== pinnedRequestId &&
            !ctx.route.delegation?.coordination_state?.repayment_retired_request_ids?.includes(refund.request_id))
        )) {
          return { outcome: 'park', errorCode: REFUND_ACK_IDENTITY_CONFLICT };
        }

        const recorded = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          if (adjustmentCommand && tx.knexTx) {
            const current = await algapayTables(tx.knexTx, ctx.tenant).commandOutbox().where({
              connection_id: ctx.connectionId, command_id: ctx.command.command_id,
            }).first();
            if (current?.payload.remote_refund_id) {
              return current.payload.remote_refund_id === refund.refund_id &&
                current.payload.remote_transaction_id === refund.transaction_id &&
                current.payload.remote_allocation_id === refund.allocation_id &&
                current.payload.remote_external_reference === refund.external_reference &&
                current.payload.remote_request_id === refund.request_id;
            }
          }
          await tx.updateCommand(ctx.tenant, ctx.connectionId, ctx.command.command_id, {
            payload: {
              ...payload,
              remote_refund_id: refund.refund_id,
              remote_transaction_id: refund.transaction_id,
              ...(adjustmentCommand ? {
                remote_allocation_id: refund.allocation_id,
                remote_external_reference: refund.external_reference,
                remote_request_id: refund.request_id,
              } : {}),
            },
          });
          return true;
        });
        if (!recorded) return { outcome: 'park', errorCode: REFUND_ACK_IDENTITY_CONFLICT };
      }

      if (adjustmentCommand) {
        const { replayDeferredRefund } = await import('./moneyPostingHandlers');
        // A retry after local posting failure reads the persisted acknowledgment
        // above and replays only local evidence, without another POST.
        await replayDeferredRefund(ctx);
      }

      return { outcome: 'succeeded' };
    },
    onConflict: async (_ctx, error) => {
      const code = sanitizeSyncErrorCode(error.code || 'refund_conflict');
      return {
        outcome: 'park',
        errorCode: code,
        detail: sanitizeSyncDetail(
          error.message || `Refund request rejected by AlgaPay (${code}).`,
          500,
        ),
      };
    },
  };
}

export function registerAlgaPayRefundHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  options?: RegisterHandlerOptions,
): AlgaPaySyncHandlerRegistry {
  registry.registerCommandHandler(createAlgaPayRefundCreateHandler(), options);
  return registry;
}
