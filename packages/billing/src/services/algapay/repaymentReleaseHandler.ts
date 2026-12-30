import { z } from 'zod';
import { CreatePaymentRequestRequestSchema } from '@alga-psa/shared/lib/algapay';
import { hasUnresolvedDirectCollection } from '../directCollectionState';
import { readOutstandingRepaymentAmount } from './adjustmentQuoteLedger';
import { hasUnresolvedOutsideSettlementMismatch } from './delegationMutationGuard';
import { ALGAPAY_DEFAULT_AUTHORITY_HOURS, isAlgaPayCollectibleInvoice, isValidAlgaPayHostedUrl } from './publishPolicy';
import type { AlgaPayCommandHandler, AlgaPayCommandHandlerContext } from './syncRegistryCore';
import type { AlgaPaySyncTx } from './syncStore';
import { hasOpenAlgaPayCollectionMutation } from './hostedLinkResolver';

export const ALGAPAY_REPAYMENT_RELEASE = 'payment_request.release_repayment';
export const ALGAPAY_WITHDRAW_RETIRED_REPAYMENT = 'payment_request.withdraw_retired_repayment';
export const repaymentReleaseKey = (adjustmentId: string) => `repayment-release:${adjustmentId}`;

const payloadSchema = z.object({
  adjustment_id: z.string().uuid(),
  invoice_id: z.string().uuid(),
  actor_user_id: z.string().uuid(),
  request_id: z.string().min(1),
  revision: z.number().int().positive(),
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  state: z.enum(['paid', 'withdrawn']),
  amount_paid: z.number().int().nonnegative(),
  body: CreatePaymentRequestRequestSchema.optional(),
  withdrawal: z.object({ request_id: z.string(), revision: z.number().int().positive() }).optional(),
});

async function withdrawUnattachedReplacement(
  ctx: AlgaPayCommandHandlerContext, withdrawal: { request_id: string; revision: number },
) {
  const remote = await ctx.client.getPaymentRequest(withdrawal.request_id);
  if (remote.request_id === withdrawal.request_id && remote.revision === withdrawal.revision &&
      remote.state === 'open' && !remote.active_attempt_id) {
    await ctx.client.withdrawPaymentRequest(withdrawal.request_id, { reason: 'repayment_release_superseded' }, {
      ifMatch: withdrawal.revision,
      idempotencyKey: `${ctx.command.idempotency_key}:withdraw`,
      writerGeneration: ctx.route.writerGeneration,
    });
  }
  return { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' } as const;
}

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
      if (!parsed.success || !delegationId || ctx.command.idempotency_key !== repaymentReleaseKey(parsed.data.adjustment_id)) {
        return { outcome: 'park', errorCode: 'invalid_repayment_release' };
      }
      const payload = parsed.data;
      if (payload.withdrawal) return withdrawUnattachedReplacement(ctx, payload.withdrawal);
      const latest = await ctx.store.findDelegationById(ctx.tenant, delegationId);
      if (latest?.coordination_state?.repayment_release_command_id === ctx.command.command_id &&
          !latest.coordination_state.repayment_hold_adjustment_id) return { outcome: 'succeeded' };

      const readLocked = async (tx: AlgaPaySyncTx) => {
        const invoice = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
        const delegation = await tx.findDelegationById(ctx.tenant, delegationId);
        const coord = delegation?.coordination_state;
        if (!invoice || !isAlgaPayCollectibleInvoice(invoice) || invoice.balance_due !== payload.amount ||
            invoice.currency_code !== payload.currency || !tx.knexTx ||
            !delegation || delegation.connection_id !== ctx.connectionId || delegation.invoice_id !== invoice.invoice_id ||
            delegation.remote_request_id !== payload.request_id || delegation.revision !== payload.revision ||
            coord?.repayment_hold_adjustment_id !== payload.adjustment_id ||
            coord.pending_payment || coord.active_dispute || coord.reconciliation_required ||
            hasUnresolvedOutsideSettlementMismatch(coord) ||
            (await tx.listActiveAttemptReservationsByDelegation(ctx.tenant, ctx.connectionId, delegationId)).length ||
            await hasOpenAlgaPayCollectionMutation(tx.knexTx, ctx.tenant, delegation) ||
            await hasUnresolvedDirectCollection(tx.knexTx, ctx.tenant, invoice.invoice_id, { includeReplaced: true })) return null;
        return { delegation, coord, trx: tx.knexTx };
      };

      const eligible = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, readLocked);
      if (!eligible) return { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' };

      // The old request must be permanently terminal and idle. A network error
      // here leaves the hold intact and no replacement is requested.
      const old = await ctx.client.getPaymentRequest(payload.request_id);
      if (old.request_id !== payload.request_id || old.revision !== payload.revision ||
          old.state !== payload.state || old.amount_paid !== payload.amount_paid ||
          old.currency !== payload.currency || old.amount_remaining !== 0 || old.active_attempt_id) {
        return { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' };
      }
      if (!old.allowed_methods.length) return { outcome: 'park', errorCode: 'repayment_replacement_unsupported' };

      const body = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
        if (!await readLocked(tx)) return null;
        // Recover the first prepared body before any replay. The authority
        // timestamp and every other POST field stay frozen under this key.
        const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
        if (command?.status !== 'in_flight') return null;
        const saved = payloadSchema.parse(command.payload);
        if (saved.body) return saved.body;
        const request = CreatePaymentRequestRequestSchema.parse({
          external_reference: old.external_reference,
          customer_reference: old.customer_reference,
          display_reference: old.display_reference,
          revision: old.revision + 1,
          amount: payload.amount,
          currency: payload.currency,
          due_date: old.due_date,
          time_zone: old.time_zone,
          allowed_methods: old.allowed_methods,
          collection: {
            mode: 'manual',
            authority_until: new Date(ctx.clock().getTime() + ALGAPAY_DEFAULT_AUTHORITY_HOURS * 3600000).toISOString(),
          },
          delivery: { original: 'psa', reminders: 'psa', receipts: 'psa' },
        });
        await tx.updateCommand(ctx.tenant, ctx.connectionId, ctx.command.command_id, { payload: { ...saved, body: request } });
        return request;
      });
      if (!body) return { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' };

      const fresh = await ctx.client.createPaymentRequest(body, {
        idempotencyKey: ctx.command.idempotency_key, writerGeneration: ctx.route.writerGeneration,
      });
      if (fresh.request_id === old.request_id || fresh.external_reference !== body.external_reference ||
          fresh.customer_reference !== body.customer_reference || fresh.revision !== body.revision ||
          fresh.currency !== body.currency || fresh.amount !== body.amount || fresh.amount_paid !== 0 ||
          fresh.amount_remaining !== body.amount || fresh.state !== 'open' || fresh.active_attempt_id ||
          fresh.collection.mode !== 'manual' || fresh.authorization_reference || fresh.collection.scheduled_for ||
          fresh.delivery.original !== 'psa' || fresh.delivery.reminders !== 'psa' ||
          Date.parse(fresh.collection.authority_until) <= ctx.clock().getTime() ||
          fresh.hosted_url === old.hosted_url || !isValidAlgaPayHostedUrl(fresh.hosted_url)) {
        return { outcome: 'park', errorCode: 'repayment_replacement_unsupported' };
      }

      const activated = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
        const locked = await readLocked(tx);
        if (!locked || locked.coord.repayment_retired_request_ids?.includes(fresh.request_id)) {
          const current = await tx.findDelegationById(ctx.tenant, delegationId);
          if (current?.remote_request_id === fresh.request_id &&
              current.coordination_state?.repayment_release_command_id === ctx.command.command_id) return true;
          if (current?.coordination_state?.repayment_retired_request_ids?.includes(fresh.request_id)) return null;
          // A local balance change can win while POST is in flight. Save the
          // new identity before attempting to revoke its unused authority.
          await tx.updateCommand(ctx.tenant, ctx.connectionId, ctx.command.command_id, {
            payload: { ...payload, body, withdrawal: { request_id: fresh.request_id, revision: fresh.revision } },
          });
          return false;
        }
        const principal = await readOutstandingRepaymentAmount(locked.trx, ctx.tenant, payload.invoice_id);
        await tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegationId, {
          repaymentReplacement: {
            adjustmentId: payload.adjustment_id, previousRequestId: old.request_id, commandId: ctx.command.command_id,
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
            repayment_retired_request_ids: [...(locked.coord.repayment_retired_request_ids ?? []), old.request_id],
            repayment_manual_request_revision: fresh.revision,
            pending_local_change_version: (locked.coord.pending_local_change_version ?? 0) + 1,
            pending_action: null,
            blocked_reason: null,
            remote_amount_paid_minor: 0,
            remote_amount_remaining_minor: fresh.amount_remaining,
          },
        });
        return true;
      });
      if (activated) return { outcome: 'succeeded' };
      if (activated === null) return { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' };
      return withdrawUnattachedReplacement(ctx, { request_id: fresh.request_id, revision: fresh.revision });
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
