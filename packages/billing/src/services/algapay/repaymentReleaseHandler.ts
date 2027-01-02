import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AlgaPayConflictError, AlgaPayError, AlgaPayNotFoundError, AlgaPayValidationError, CreatePaymentRequestRequestSchema,
  PaymentRequestSchema, type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { algapayAdjustmentTables, algapayTables } from '@alga-psa/db';
import { hasUnresolvedDirectCollection } from '../directCollectionState';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';
import { readOutstandingRepaymentAmount } from './adjustmentQuoteLedger';
import { hasUnresolvedOutsideSettlementMismatch } from './delegationMutationGuard';
import {
  ALGAPAY_DEFAULT_AUTHORITY_HOURS, deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef,
  isAlgaPayCollectibleInvoice, isValidAlgaPayHostedUrl,
} from './publishPolicy';
import type { AlgaPayCommandHandler, AlgaPayCommandHandlerContext } from './syncRegistryCore';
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
  withdrawal: z.object({
    request_id: z.string(), revision: z.number().int().positive(),
    recheck_post: z.boolean().optional(),
  }).optional(),
});

type ReleasePayload = z.infer<typeof payloadSchema>;

const reconciliationRequired = { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' } as const;
const unsupported = { outcome: 'park', errorCode: 'repayment_replacement_unsupported' } as const;

function linkFingerprint(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

function matchesIssuedRequest(remote: PaymentRequest, payload: ReleasePayload): boolean {
  return Boolean(payload.body && remote.request_id !== payload.request_id &&
    remote.external_reference === payload.body.external_reference &&
    remote.customer_reference === payload.body.customer_reference &&
    remote.revision === payload.body.revision);
}

async function updateIssuance(
  ctx: AlgaPayCommandHandlerContext, fields: Partial<Pick<ReleasePayload, 'issuance_resolution' | 'withdrawal'>>,
) {
  await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
    if (command?.status === 'in_flight') {
      if (fields.issuance_resolution === 'withdrawn' && ctx.command.delegation_id) {
        const delegation = await tx.findDelegationById(ctx.tenant, ctx.command.delegation_id);
        const retiredId = payloadSchema.parse(command.payload).withdrawal?.request_id;
        if (delegation?.connection_id === ctx.connectionId && retiredId && delegation.remote_request_id !== retiredId) {
          const retired = new Set(delegation.coordination_state?.repayment_retired_request_ids);
          retired.add(retiredId);
          await tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
            coordination_state: { ...delegation.coordination_state, repayment_retired_request_ids: [...retired] },
          });
        }
      }
      await tx.updateCommand(ctx.tenant, ctx.connectionId, command.command_id, {
        payload: { ...command.payload, ...fields },
      });
    }
  });
}

async function withdrawUnattachedReplacement(ctx: AlgaPayCommandHandlerContext, payload: ReleasePayload) {
  const candidate = payload.withdrawal;
  if (!candidate) return reconciliationRequired;
  if (candidate.request_id === payload.request_id) {
    await updateIssuance(ctx, { withdrawal: { ...candidate, recheck_post: true } });
    return reconciliationRequired;
  }

  // A response ID alone is not proof that this request belongs to the release.
  const remote = await ctx.client.getPaymentRequest(candidate.request_id).catch(error => {
    if (error instanceof AlgaPayNotFoundError) return null;
    throw error;
  });
  if (!remote || remote.request_id !== candidate.request_id || !payload.body ||
      remote.external_reference !== payload.body.external_reference ||
      remote.customer_reference !== payload.body.customer_reference) {
    // Retain the suspect identity. A subsequent recovery can re-read the
    // original POST result without allowing a second issuance key.
    await updateIssuance(ctx, { withdrawal: { ...candidate, recheck_post: true } });
    return reconciliationRequired;
  }

  const safeToWithdraw = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    const delegations = await tx.listDelegationsByConnection(ctx.tenant, ctx.connectionId);
    return !delegations.some(row => row.remote_request_id === candidate.request_id ||
      row.coordination_state?.repayment_retired_request_ids?.includes(candidate.request_id));
  });
  if (!safeToWithdraw) {
    await updateIssuance(ctx, { withdrawal: { ...candidate, recheck_post: true } });
    return reconciliationRequired;
  }
  if (remote.amount_paid !== 0 || remote.state === 'paid') return reconciliationRequired;
  if (remote.active_attempt_id || remote.state === 'collection_pending') {
    return { outcome: 'defer', errorCode: 'unattached_repayment_active_attempt', delayMs: 60000 } as const;
  }
  const withdrawn = remote.state === 'withdrawn' ? remote : await ctx.client.withdrawPaymentRequest(
    remote.request_id, { reason: 'repayment_release_superseded' }, {
      ifMatch: remote.revision,
      idempotencyKey: `${ctx.command.idempotency_key}:withdraw:${remote.revision}`,
      writerGeneration: ctx.route.writerGeneration,
    },
  );
  if (withdrawn.request_id === candidate.request_id && withdrawn.external_reference === remote.external_reference &&
      withdrawn.customer_reference === remote.customer_reference && withdrawn.state === 'withdrawn' &&
      withdrawn.amount_remaining === 0 && withdrawn.amount_paid === 0 && !withdrawn.active_attempt_id) {
    await updateIssuance(ctx, { issuance_resolution: 'withdrawn', withdrawal: {
      request_id: withdrawn.request_id, revision: withdrawn.revision,
    } });
  }
  return reconciliationRequired;
}

function isDefinitiveProviderRejection(error: unknown, oldRequestId: string): boolean {
  return error instanceof AlgaPayValidationError || error instanceof AlgaPayNotFoundError ||
    (error instanceof AlgaPayError && error.status === 405) ||
    (error instanceof AlgaPayError && error.code === 'capability_disabled' && error.status === 403) ||
    (error instanceof AlgaPayConflictError && error.code === 'conflict' &&
      error.currentState?.request_id === oldRequestId);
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
      const matchesReferences = (value: { external_reference: string; customer_reference: string }) =>
        value.external_reference === references.external_reference && value.customer_reference === references.customer_reference;

      const oldRequestMatches = (old: PaymentRequest) => old.request_id === payload.request_id &&
        old.revision === payload.revision && old.state === payload.state && old.amount_paid === payload.amount_paid &&
        old.currency === payload.currency && old.amount_remaining === 0 && !old.active_attempt_id && matchesReferences(old);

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
        if (!matchesReferences(prepared.body)) return reconciliationRequired;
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
          const request = CreatePaymentRequestRequestSchema.parse({
            external_reference: references.external_reference,
            customer_reference: references.customer_reference,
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
          const next = { ...current, body: request, previous_link_fingerprint: linkFingerprint(old.hosted_url) };
          await tx.updateCommand(ctx.tenant, ctx.connectionId, command.command_id, { payload: next });
          return { prepared: next, firstPost: true };
        });
        if (!saved) return reconciliationRequired;
        prepared = saved.prepared;
        firstPost = saved.firstPost;
      }

      const body = prepared.body;
      if (!body || !matchesReferences(body)) return reconciliationRequired;
      if (prepared.withdrawal && !prepared.withdrawal.recheck_post) return withdrawUnattachedReplacement(ctx, prepared);
      if (body.amount !== payload.amount || body.currency !== payload.currency || body.revision !== payload.revision + 1 ||
          body.collection.mode !== 'manual' || body.collection.scheduled_for || body.authorization_reference ||
          body.delivery.original !== 'psa' || body.delivery.reminders !== 'psa') return reconciliationRequired;

      // A saved body means dispatch may already have succeeded. Replay this
      // exact POST even if the original request or local balance has changed.
      let issued: PaymentRequest;
      try {
        issued = await ctx.client.createPaymentRequest(body, {
          idempotencyKey: ctx.command.idempotency_key, writerGeneration: ctx.route.writerGeneration,
        });
      } catch (error) {
        if (firstPost && isDefinitiveProviderRejection(error, payload.request_id)) {
          await updateIssuance(ctx, { issuance_resolution: 'rejected' });
          return unsupported;
        }
        if (error instanceof AlgaPayConflictError) {
          const candidate = PaymentRequestSchema.safeParse(error.currentState);
          if (candidate.success && matchesIssuedRequest(candidate.data, prepared)) {
            const withdrawal = { request_id: candidate.data.request_id, revision: candidate.data.revision };
            await updateIssuance(ctx, { withdrawal });
            return withdrawUnattachedReplacement(ctx, { ...prepared, withdrawal });
          }
        }
        throw error;
      }

      const withdrawal = { request_id: issued.request_id, revision: issued.revision };
      const revokeUnattached = async () => {
        await updateIssuance(ctx, { withdrawal });
        return withdrawUnattachedReplacement(ctx, { ...prepared, withdrawal });
      };
      const isReady = (request: PaymentRequest) =>
        matchesIssuedRequest(request, prepared) && request.currency === body.currency &&
        request.amount === body.amount && request.amount_paid === 0 && request.amount_remaining === body.amount &&
        request.state === 'open' && !request.active_attempt_id && request.collection.mode === 'manual' &&
        !request.authorization_reference && !request.collection.scheduled_for &&
        request.delivery.original === 'psa' && request.delivery.reminders === 'psa' &&
        Date.parse(request.collection.authority_until) > ctx.clock().getTime() &&
        linkFingerprint(request.hosted_url) !== prepared.previous_link_fingerprint &&
        isValidAlgaPayHostedUrl(request.hosted_url);
      if (prepared.withdrawal || !isReady(issued)) return revokeUnattached();

      // Idempotent POST replays the original creation snapshot. Recheck both
      // requests outside the transaction before exposing any checkout link.
      const original = await ctx.client.getPaymentRequest(payload.request_id);
      if (!oldRequestMatches(original)) return revokeUnattached();
      const fresh = await ctx.client.getPaymentRequest(issued.request_id);
      if (fresh.request_id !== issued.request_id || !isReady(fresh) ||
          fresh.hosted_url !== issued.hosted_url || fresh.hosted_url === original.hosted_url) {
        return revokeUnattached();
      }

      const activated = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
        const locked = await readLocked(tx);
        const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
        if (!locked || command?.status !== 'in_flight' || command.payload?.withdrawal ||
            locked.coord.repayment_retired_request_ids?.includes(fresh.request_id)) {
          const current = await tx.findDelegationById(ctx.tenant, delegationId);
          if (current?.remote_request_id === fresh.request_id &&
              current.coordination_state?.repayment_release_command_id === ctx.command.command_id) return true;
          if (command?.status !== 'in_flight' ||
              current?.coordination_state?.repayment_retired_request_ids?.includes(fresh.request_id)) return null;
          // A local balance change can win while POST is in flight. Save the
          // new identity before attempting to revoke its unused authority.
          await tx.updateCommand(ctx.tenant, ctx.connectionId, ctx.command.command_id, {
            payload: { ...prepared, withdrawal },
          });
          return false;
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
        return true;
      });
      if (activated) return { outcome: 'succeeded' };
      if (activated === null) return { outcome: 'park', errorCode: 'repayment_release_reconciliation_required' };
      return withdrawUnattachedReplacement(ctx, { ...prepared, withdrawal });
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
