import { z } from 'zod';
import {
  CreatePaymentRequestRequestSchema, type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { algapayAdjustmentTables, algapayTables } from '@alga-psa/db';
import { hasUnresolvedDirectCollection } from '../directCollectionState';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';
import { readOutstandingRepaymentAmount } from './adjustmentQuoteLedger';
import { hasUnresolvedOutsideSettlementMismatch } from './delegationMutationGuard';
import {
  deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef, isAlgaPayCollectibleInvoice,
} from './publishPolicy';
import {
  buildManualReplacementRequestBody, executePaymentRequestReplacement, linkFingerprint,
  matchesReplacementReferences, replacementWithdrawalSchema,
} from './requestReplacementCore';
import type { AlgaPayCommandHandler } from './syncRegistryCore';
import type { AlgaPaySyncTx } from './syncStore';
import { hasOpenAlgaPayCollectionMutation } from './hostedLinkResolver';
import { ALGAPAY_REPAYMENT_RELEASE, hasUnresolvedRepaymentRefund } from './repaymentRefundState';

export { ALGAPAY_REPAYMENT_RELEASE };

export const ALGAPAY_WITHDRAW_RETIRED_REPAYMENT = 'payment_request.withdraw_retired_repayment';
export const repaymentReleaseKey = (adjustmentId: string, previousCommandId?: string) =>
  previousCommandId ? `repayment-release:${adjustmentId}:${previousCommandId}` : `repayment-release:${adjustmentId}`;

const payloadSchema = z.object({
  adjustment_id: z.string().uuid(),
  invoice_id: z.string().uuid(),
  actor_user_id: z.string().uuid(),
  previous_command_id: z.string().uuid().optional(),
  reconciled_at: z.string().nullable().optional(),
  request_id: z.string().min(1),
  revision: z.number().int().positive(),
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  state: z.enum(['paid', 'withdrawn']),
  amount_paid: z.number().int().nonnegative(),
  body: CreatePaymentRequestRequestSchema.optional(),
  previous_link_fingerprint: z.string().optional(),
  issuance_resolution: z.enum(['rejected', 'withdrawn']).optional(),
  withdrawal: replacementWithdrawalSchema.optional(),
});

const reconciliationRequired = { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' } as const;
const unsupported = { outcome: 'park', errorCode: 'repayment_replacement_unsupported' } as const;
const REPAYMENT_ERROR_CODES = {
  reconciliationRequired: 'repayment_release_reconciliation_required',
  activeAttempt: 'unattached_repayment_active_attempt',
  withdrawalReason: 'repayment_release_superseded',
  rejected: 'repayment_replacement_unsupported',
} as const;

export function createAlgaPayRepaymentReleaseHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_REPAYMENT_RELEASE,
    category: 'mutation',
    requiredGrant: ['payment_requests:read', 'payment_requests:write'],
    requiresUsableAuthority: false,
    requiresSyncedState: true,
    execute: async ctx => {
      const parsed = payloadSchema.safeParse(ctx.command.payload);
      const delegationId = ctx.command.delegation_id;
      if (!parsed.success || !delegationId || ctx.command.idempotency_key !== repaymentReleaseKey(parsed.data.adjustment_id, parsed.data.previous_command_id)) {
        return { outcome: 'park', errorCode: 'invalid_repayment_release' };
      }
      const payload = parsed.data;
      if (payload.issuance_resolution === 'rejected') return unsupported;
      if (payload.issuance_resolution === 'withdrawn') return reconciliationRequired;
      const latest = await ctx.store.findDelegationById(ctx.tenant, delegationId);
      if (latest?.coordination_state?.repayment_release_command_id === ctx.command.command_id &&
          !latest.coordination_state.repayment_hold_adjustment_id) return { outcome: 'succeeded' };

      // Derive the scope from the original local adjustment, including on
      // recovery when the live balance or profile may already have changed.
      const references = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
        if (!tx.knexTx || !ctx.referenceConfig) return null;
        const adjustment = await algapayAdjustmentTables(tx.knexTx, ctx.tenant).adjustments().findOne({
          adjustment_id: payload.adjustment_id, connection_id: ctx.connectionId,
        });
        if (adjustment?.mode !== 'repayment' || adjustment.source_invoice_id !== payload.invoice_id ||
            latest?.invoice_id !== payload.invoice_id || latest.connection_id !== ctx.connectionId) return null;
        return {
          clientId: adjustment.client_id, billingProfileId: adjustment.billing_profile_id,
          external_reference: deriveAlgaPayInvoiceExternalRef(ctx.referenceConfig, ctx.tenant, adjustment.source_invoice_id),
          customer_reference: deriveAlgaPayCustomerRef(ctx.referenceConfig, ctx.tenant, {
            billingProfileId: adjustment.billing_profile_id, clientId: adjustment.client_id,
          }),
        };
      });
      if (!references) return reconciliationRequired;

      const oldRequestMatches = (old: PaymentRequest) => old.request_id === payload.request_id &&
        old.revision === payload.revision && old.state === payload.state && old.amount_paid === payload.amount_paid &&
        old.currency === payload.currency && old.amount_remaining === 0 && !old.active_attempt_id &&
        matchesReplacementReferences(old, references);

      const readLocked = async (tx: AlgaPaySyncTx) => {
        const invoice = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
        const delegation = await tx.findDelegationById(ctx.tenant, delegationId);
        const coord = delegation?.coordination_state;
        if (!invoice || !isAlgaPayCollectibleInvoice(invoice) || invoice.balance_due !== payload.amount ||
            invoice.client_id !== references.clientId || invoice.billing_profile_id !== references.billingProfileId ||
            invoice.currency_code !== payload.currency || !tx.knexTx ||
            !delegation || delegation.connection_id !== ctx.connectionId || delegation.invoice_id !== invoice.invoice_id ||
            delegation.remote_request_id !== payload.request_id || delegation.revision !== payload.revision ||
            coord?.repayment_hold_adjustment_id !== payload.adjustment_id ||
            coord.pending_payment || coord.active_dispute || coord.reconciliation_required ||
            hasUnresolvedOutsideSettlementMismatch(coord) ||
            (await tx.listActiveAttemptReservationsByDelegation(ctx.tenant, ctx.connectionId, delegationId)).length ||
            await hasOpenAlgaPayCollectionMutation(tx.knexTx, ctx.tenant, delegation) ||
            // A refund accepted after this release was queued owns the request.
            await hasUnresolvedRepaymentRefund(tx.knexTx, ctx.tenant, invoice.invoice_id) ||
            await hasUnresolvedDirectCollection(tx.knexTx, ctx.tenant, invoice.invoice_id, { includeReplaced: true })) return null;
        const tables = algapayTables(tx.knexTx, ctx.tenant);
        const key = { connection_id: ctx.connectionId, delegation_id: delegationId };
        if (await tables.reconciliationDiscrepancies().where({ ...key, status: 'open' }).first('discrepancy_id') ||
            await tables.transactionIdentities().where({ ...key, transaction_kind: 'payment_processing' }).first('transaction_id')) {
          return null;
        }
        return { delegation, coord, trx: tx.knexTx };
      };

      let prepared = payload;
      let firstPost = false;
      if (prepared.body) {
        if (!matchesReplacementReferences(prepared.body, references)) return reconciliationRequired;
      } else {
        if (!await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, readLocked)) return reconciliationRequired;
        const old = await ctx.client.getPaymentRequest(payload.request_id);
        if (!oldRequestMatches(old)) return reconciliationRequired;

        const saved = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
          if (!await readLocked(tx)) return null;
          const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
          if (command?.status !== 'in_flight') return null;
          const current = payloadSchema.parse(command.payload);
          if (current.body) return { prepared: current, firstPost: false };
          const request = buildManualReplacementRequestBody({
            old,
            references,
            amount: payload.amount,
            currency: payload.currency,
            now: ctx.clock(),
          });
          const next = { ...current, body: request, previous_link_fingerprint: linkFingerprint(old.hosted_url) };
          await tx.updateCommand(ctx.tenant, ctx.connectionId, command.command_id, { payload: next });
          return { prepared: next, firstPost: true };
        });
        if (!saved) return reconciliationRequired;
        prepared = saved.prepared;
        firstPost = saved.firstPost;
      }

      return executePaymentRequestReplacement(ctx, {
        delegationId,
        oldRequestId: payload.request_id,
        expectedRevision: payload.revision + 1,
        expectedCurrency: payload.currency,
        expectedAmount: payload.amount,
        references,
        prepared,
        firstPost,
        oldRequestMatches,
        errorCodes: REPAYMENT_ERROR_CODES,
        isAlreadyActivated: (current, freshRequestId) =>
          current.remote_request_id === freshRequestId &&
          current.coordination_state?.repayment_release_command_id === ctx.command.command_id,
        activateInTx: async (tx, { fresh }) => {
          const locked = await readLocked(tx);
          const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
          if (!locked || command?.status !== 'in_flight' || command.payload?.withdrawal ||
              locked.coord.repayment_retired_request_ids?.includes(fresh.request_id)) {
            return { status: 'withdraw' };
          }
          const principal = await readOutstandingRepaymentAmount(locked.trx, ctx.tenant, payload.invoice_id);
          await tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegationId, {
            repaymentReplacement: {
              adjustmentId: payload.adjustment_id, previousRequestId: payload.request_id, commandId: ctx.command.command_id,
            },
            remote_request_id: fresh.request_id,
            revision: fresh.revision,
            hosted_url: fresh.hosted_url,
            state: fresh.state,
            writer_generation: ctx.route.writerGeneration,
            authority_expires_at: new Date(fresh.collection.authority_until),
            effective_amount_minor: fresh.amount_remaining,
            pending_amount_minor: null,
            coordination_state: {
              ...locked.coord,
              repayment_hold_adjustment_id: undefined,
              repayment_remote_status: null,
              repayment_outstanding_minor: principal,
              repayment_release_command_id: ctx.command.command_id,
              repayment_retired_request_ids: [...(locked.coord.repayment_retired_request_ids ?? []), payload.request_id],
              repayment_manual_request_revision: fresh.revision,
              pending_local_change_version: (locked.coord.pending_local_change_version ?? 0) + 1,
              pending_action: null,
              blocked_reason: null,
              remote_amount_paid_minor: 0,
              remote_amount_remaining_minor: fresh.amount_remaining,
            },
          });
          await recordAdjustmentNotices(locked.trx, ctx.tenant, [{
            adjustmentId: payload.adjustment_id, kind: 'repayment_requested',
            subjectId: ctx.command.command_id, amountMinor: fresh.amount_remaining,
          }]);
          return { status: 'activated' };
        },
      });
    },
  };
}

/** Provider returns can reopen an old request. Revoke that request without
 * using its status or revision to update the active delegation. */
export function createAlgaPayRetiredRepaymentWithdrawalHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_WITHDRAW_RETIRED_REPAYMENT,
    category: 'mutation',
    requiredGrant: ['payment_requests:read', 'payment_requests:write'],
    requiresUsableAuthority: false,
    execute: async ctx => {
      const id = ctx.command.delegation_id;
      const requestId = ctx.command.payload?.request_id;
      const delegation = id ? await ctx.store.findDelegationById(ctx.tenant, id) : null;
      if (typeof requestId !== 'string' || delegation?.connection_id !== ctx.connectionId ||
          !delegation.coordination_state?.repayment_retired_request_ids?.includes(requestId)) {
        return { outcome: 'park', errorCode: 'retired_request_identity_mismatch' };
      }
      const remote = await ctx.client.getPaymentRequest(requestId);
      if (remote.request_id !== requestId) return { outcome: 'park', errorCode: 'retired_request_identity_mismatch' };
      if (remote.state === 'paid' || remote.state === 'withdrawn') return { outcome: 'succeeded' };
      if (remote.active_attempt_id || remote.state === 'collection_pending') {
        return { outcome: 'defer', errorCode: 'retired_request_active_attempt', delayMs: 60000 };
      }
      await ctx.client.withdrawPaymentRequest(requestId, { reason: 'retired_repayment_request' }, {
        ifMatch: remote.revision,
        idempotencyKey: `${ctx.command.idempotency_key}:${remote.revision}`,
        writerGeneration: ctx.route.writerGeneration,
      });
      return { outcome: 'succeeded' };
    },
  };
}
