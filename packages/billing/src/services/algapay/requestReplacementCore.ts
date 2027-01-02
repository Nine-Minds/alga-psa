import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AlgaPayConflictError, AlgaPayError, AlgaPayNotFoundError, AlgaPayValidationError,
  CreatePaymentRequestRequestSchema, PaymentRequestSchema,
  type CreatePaymentRequestRequest, type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import type { AlgapayCommandOutboxRow, AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import { ALGAPAY_DEFAULT_AUTHORITY_HOURS, isValidAlgaPayHostedUrl } from './publishPolicy';
import type { AlgaPayCommandExecutionResult, AlgaPayCommandHandlerContext } from './syncRegistryCore';
import type { AlgaPaySyncTx } from './syncStore';

export const replacementWithdrawalSchema = z.object({
  request_id: z.string(),
  revision: z.number().int().positive(),
  recheck_post: z.boolean().optional(),
  queue_successor: z.boolean().optional(),
});

export type ReplacementWithdrawal = z.infer<typeof replacementWithdrawalSchema>;

export interface ReplacementReferences {
  external_reference: string;
  customer_reference: string;
}

export interface ReplacementPayloadState extends Record<string, unknown> {
  body?: CreatePaymentRequestRequest;
  previous_link_fingerprint?: string;
  issuance_resolution?: 'rejected' | 'withdrawn';
  withdrawal?: ReplacementWithdrawal;
}

export interface ReplacementErrorCodes {
  reconciliationRequired: string;
  activeAttempt: string;
  withdrawalReason: string;
  rejected: string;
}

export type ReplacementActivationResult =
  | { status: 'activated' }
  | { status: 'withdraw'; queueSuccessor?: boolean }
  | { status: 'park'; errorCode?: string; detail?: string };

export function linkFingerprint(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

export function matchesReplacementReferences(
  value: { external_reference: string; customer_reference: string },
  references: ReplacementReferences,
): boolean {
  return value.external_reference === references.external_reference &&
    value.customer_reference === references.customer_reference;
}

export function matchesIssuedRequest(
  remote: PaymentRequest,
  oldRequestId: string,
  body: CreatePaymentRequestRequest | undefined,
): boolean {
  return Boolean(
    body &&
    remote.request_id !== oldRequestId &&
    remote.external_reference === body.external_reference &&
    remote.customer_reference === body.customer_reference &&
    remote.revision === body.revision,
  );
}

export function isDefinitiveProviderRejection(error: unknown, oldRequestId: string): boolean {
  return error instanceof AlgaPayValidationError || error instanceof AlgaPayNotFoundError ||
    (error instanceof AlgaPayError && error.status === 405) ||
    (error instanceof AlgaPayError && error.code === 'capability_disabled' && error.status === 403) ||
    (error instanceof AlgaPayConflictError && error.code === 'conflict' &&
      error.currentState?.request_id === oldRequestId);
}

export function buildManualReplacementRequestBody(input: {
  old: PaymentRequest;
  references: ReplacementReferences;
  amount: number;
  currency: string;
  now: Date;
  revision?: number;
}): CreatePaymentRequestRequest {
  return CreatePaymentRequestRequestSchema.parse({
    external_reference: input.references.external_reference,
    customer_reference: input.references.customer_reference,
    display_reference: input.old.display_reference,
    revision: input.revision ?? input.old.revision + 1,
    amount: input.amount,
    currency: input.currency,
    due_date: input.old.due_date,
    time_zone: input.old.time_zone,
    allowed_methods: input.old.allowed_methods,
    collection: {
      mode: 'manual',
      authority_until: new Date(input.now.getTime() + ALGAPAY_DEFAULT_AUTHORITY_HOURS * 3600000).toISOString(),
    },
    delivery: { original: 'psa', reminders: 'psa', receipts: 'psa' },
  });
}

export async function updateReplacementIssuance<T = void>(
  ctx: AlgaPayCommandHandlerContext,
  fields: Partial<Pick<ReplacementPayloadState, 'issuance_resolution' | 'withdrawal'>>,
  options?: {
    onUpdatedInTx?: (tx: AlgaPaySyncTx, command: AlgapayCommandOutboxRow) => Promise<T>;
  },
): Promise<T | undefined> {
  return ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
    if (command?.status === 'in_flight') {
      if (fields.issuance_resolution === 'withdrawn' && ctx.command.delegation_id) {
        const delegation = await tx.findDelegationById(ctx.tenant, ctx.command.delegation_id);
        const existingWithdrawal = replacementWithdrawalSchema.safeParse(command.payload?.withdrawal);
        const retiredId = existingWithdrawal.success ? existingWithdrawal.data.request_id : fields.withdrawal?.request_id;
        if (delegation?.connection_id === ctx.connectionId && retiredId && delegation.remote_request_id !== retiredId) {
          const retired = new Set(delegation.coordination_state?.repayment_retired_request_ids);
          retired.add(retiredId);
          await tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
            coordination_state: { ...delegation.coordination_state, repayment_retired_request_ids: [...retired] },
          });
        }
      }
      const updated = await tx.updateCommand(ctx.tenant, ctx.connectionId, command.command_id, {
        payload: { ...command.payload, ...fields },
      });
      if (options?.onUpdatedInTx) {
        return options.onUpdatedInTx(tx, updated);
      }
    }
    return undefined;
  });
}

export async function withdrawUnattachedReplacement(
  ctx: AlgaPayCommandHandlerContext,
  params: {
    oldRequestId: string;
    body: CreatePaymentRequestRequest | undefined;
    withdrawal: ReplacementWithdrawal | undefined;
    errorCodes: Pick<ReplacementErrorCodes, 'reconciliationRequired' | 'activeAttempt' | 'withdrawalReason'>;
    onWithdrawnInTx?: (
      tx: AlgaPaySyncTx,
      withdrawn: PaymentRequest,
      command: AlgapayCommandOutboxRow,
    ) => Promise<AlgaPayCommandExecutionResult>;
  },
): Promise<AlgaPayCommandExecutionResult> {
  const { oldRequestId, body, withdrawal: candidate, errorCodes, onWithdrawnInTx } = params;
  const reconciliationRequired = { outcome: 'park', errorCode: errorCodes.reconciliationRequired } as const;
  if (!candidate) return reconciliationRequired;
  if (candidate.request_id === oldRequestId) {
    await updateReplacementIssuance(ctx, { withdrawal: { ...candidate, recheck_post: true } });
    return reconciliationRequired;
  }

  // A response ID alone is not proof that this request belongs to this replacement.
  const remote = await ctx.client.getPaymentRequest(candidate.request_id).catch(error => {
    if (error instanceof AlgaPayNotFoundError) return null;
    throw error;
  });
  if (!remote || remote.request_id !== candidate.request_id || !body ||
      remote.external_reference !== body.external_reference ||
      remote.customer_reference !== body.customer_reference) {
    // Retain the suspect identity. A subsequent recovery can re-read the
    // original POST result without allowing a second issuance key.
    await updateReplacementIssuance(ctx, { withdrawal: { ...candidate, recheck_post: true } });
    return reconciliationRequired;
  }

  const safeToWithdraw = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    const delegations = await tx.listDelegationsByConnection(ctx.tenant, ctx.connectionId);
    return !delegations.some(row => row.remote_request_id === candidate.request_id ||
      row.coordination_state?.repayment_retired_request_ids?.includes(candidate.request_id));
  });
  if (!safeToWithdraw) {
    await updateReplacementIssuance(ctx, { withdrawal: { ...candidate, recheck_post: true } });
    return reconciliationRequired;
  }
  if (remote.amount_paid !== 0 || remote.state === 'paid') return reconciliationRequired;
  if (remote.active_attempt_id || remote.state === 'collection_pending') {
    return { outcome: 'defer', errorCode: errorCodes.activeAttempt, delayMs: 60000 };
  }
  const withdrawn = remote.state === 'withdrawn' ? remote : await ctx.client.withdrawPaymentRequest(
    remote.request_id, { reason: errorCodes.withdrawalReason }, {
      ifMatch: remote.revision,
      idempotencyKey: `${ctx.command.idempotency_key}:withdraw:${remote.revision}`,
      writerGeneration: ctx.route.writerGeneration,
    },
  );
  if (withdrawn.request_id === candidate.request_id && withdrawn.external_reference === remote.external_reference &&
      withdrawn.customer_reference === remote.customer_reference && withdrawn.state === 'withdrawn' &&
      withdrawn.amount_remaining === 0 && withdrawn.amount_paid === 0 && !withdrawn.active_attempt_id) {
    const nextWithdrawal: ReplacementWithdrawal = {
      request_id: withdrawn.request_id,
      revision: withdrawn.revision,
      ...(candidate.queue_successor ? { queue_successor: true } : {}),
    };
    const outcome = await updateReplacementIssuance(
      ctx,
      { issuance_resolution: 'withdrawn', withdrawal: nextWithdrawal },
      onWithdrawnInTx ? { onUpdatedInTx: (tx, cmd) => onWithdrawnInTx(tx, withdrawn, cmd) } : undefined,
    );
    if (outcome) return outcome;
  }
  return reconciliationRequired;
}

export async function executePaymentRequestReplacement(
  ctx: AlgaPayCommandHandlerContext,
  params: {
    delegationId: string;
    oldRequestId: string;
    expectedRevision: number;
    expectedCurrency: string;
    expectedAmount?: number;
    references: ReplacementReferences;
    prepared: ReplacementPayloadState;
    firstPost: boolean;
    oldRequestMatches: (old: PaymentRequest) => boolean;
    errorCodes: ReplacementErrorCodes;
    onDefinitiveRejection?: (error: unknown) => Promise<AlgaPayCommandExecutionResult> | AlgaPayCommandExecutionResult;
    isAlreadyActivated: (delegation: AlgapayInvoiceDelegationRow, freshRequestId: string) => boolean;
    activateInTx: (
      tx: AlgaPaySyncTx,
      args: { fresh: PaymentRequest; original: PaymentRequest },
    ) => Promise<ReplacementActivationResult>;
    onUnattachedWithdrawnInTx?: (
      tx: AlgaPaySyncTx,
      withdrawn: PaymentRequest,
      command: AlgapayCommandOutboxRow,
    ) => Promise<AlgaPayCommandExecutionResult>;
  },
): Promise<AlgaPayCommandExecutionResult> {
  const {
    delegationId,
    oldRequestId,
    expectedRevision,
    expectedCurrency,
    expectedAmount,
    references,
    prepared,
    firstPost,
    oldRequestMatches,
    errorCodes,
    onDefinitiveRejection,
    isAlreadyActivated,
    activateInTx,
    onUnattachedWithdrawnInTx,
  } = params;

  const reconciliationRequired = { outcome: 'park', errorCode: errorCodes.reconciliationRequired } as const;
  const body = prepared.body;
  if (!body || !matchesReplacementReferences(body, references)) return reconciliationRequired;
  if (prepared.withdrawal && !prepared.withdrawal.recheck_post) {
    return withdrawUnattachedReplacement(ctx, {
      oldRequestId,
      body,
      withdrawal: prepared.withdrawal,
      errorCodes,
      onWithdrawnInTx: onUnattachedWithdrawnInTx,
    });
  }
  if ((expectedAmount !== undefined && body.amount !== expectedAmount) ||
      body.currency !== expectedCurrency || body.revision !== expectedRevision ||
      body.collection.mode !== 'manual' || body.collection.scheduled_for || body.authorization_reference ||
      body.delivery.original !== 'psa' || body.delivery.reminders !== 'psa') {
    return reconciliationRequired;
  }

  // A saved body means dispatch may already have succeeded. Replay this
  // exact POST even if the original request or local balance has changed.
  let issued: PaymentRequest;
  try {
    issued = await ctx.client.createPaymentRequest(body, {
      idempotencyKey: ctx.command.idempotency_key,
      writerGeneration: ctx.route.writerGeneration,
    });
  } catch (error) {
    if (firstPost && isDefinitiveProviderRejection(error, oldRequestId)) {
      await updateReplacementIssuance(ctx, { issuance_resolution: 'rejected' });
      return onDefinitiveRejection
        ? onDefinitiveRejection(error)
        : { outcome: 'park', errorCode: errorCodes.rejected };
    }
    if (error instanceof AlgaPayConflictError) {
      const candidate = PaymentRequestSchema.safeParse(error.currentState);
      if (candidate.success && matchesIssuedRequest(candidate.data, oldRequestId, body)) {
        const withdrawal: ReplacementWithdrawal = {
          request_id: candidate.data.request_id,
          revision: candidate.data.revision,
        };
        await updateReplacementIssuance(ctx, { withdrawal });
        return withdrawUnattachedReplacement(ctx, {
          oldRequestId,
          body,
          withdrawal,
          errorCodes,
          onWithdrawnInTx: onUnattachedWithdrawnInTx,
        });
      }
    }
    throw error;
  }

  const withdrawal: ReplacementWithdrawal = { request_id: issued.request_id, revision: issued.revision };
  const revokeUnattached = async () => {
    await updateReplacementIssuance(ctx, { withdrawal });
    return withdrawUnattachedReplacement(ctx, {
      oldRequestId,
      body,
      withdrawal,
      errorCodes,
      onWithdrawnInTx: onUnattachedWithdrawnInTx,
    });
  };
  const isReady = (request: PaymentRequest) =>
    matchesIssuedRequest(request, oldRequestId, body) &&
    request.currency === body.currency &&
    request.amount === body.amount &&
    request.amount_paid === 0 &&
    request.amount_remaining === body.amount &&
    request.state === 'open' &&
    !request.active_attempt_id &&
    request.collection.mode === 'manual' &&
    !request.authorization_reference &&
    !request.collection.scheduled_for &&
    request.delivery.original === 'psa' &&
    request.delivery.reminders === 'psa' &&
    Date.parse(request.collection.authority_until) > ctx.clock().getTime() &&
    linkFingerprint(request.hosted_url) !== prepared.previous_link_fingerprint &&
    isValidAlgaPayHostedUrl(request.hosted_url);
  if (prepared.withdrawal || !isReady(issued)) return revokeUnattached();

  // Idempotent POST replays the original creation snapshot. Recheck both
  // requests outside the transaction before exposing any checkout link.
  const original = await ctx.client.getPaymentRequest(oldRequestId);
  if (!oldRequestMatches(original)) return revokeUnattached();
  const fresh = await ctx.client.getPaymentRequest(issued.request_id);
  if (fresh.request_id !== issued.request_id || !isReady(fresh) ||
      fresh.hosted_url !== issued.hosted_url || fresh.hosted_url === original.hosted_url) {
    return revokeUnattached();
  }

  const outcome = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    const result = await activateInTx(tx, { fresh, original });
    if (result.status === 'activated') return { status: 'activated' as const };
    if (result.status === 'park') return result;

    const current = await tx.findDelegationById(ctx.tenant, delegationId);
    if (current && isAlreadyActivated(current, fresh.request_id)) {
      return { status: 'activated' as const };
    }
    const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
    if (command?.status !== 'in_flight' ||
        current?.coordination_state?.repayment_retired_request_ids?.includes(fresh.request_id)) {
      return { status: 'park' as const };
    }
    const nextWithdrawal: ReplacementWithdrawal = {
      ...withdrawal,
      ...(result.queueSuccessor ? { queue_successor: true } : {}),
    };
    // A local balance change can win while POST is in flight. Save the
    // new identity before attempting to revoke its unused authority.
    await tx.updateCommand(ctx.tenant, ctx.connectionId, ctx.command.command_id, {
      payload: { ...prepared, withdrawal: nextWithdrawal },
    });
    return { status: 'withdraw' as const, withdrawal: nextWithdrawal };
  });

  if (outcome.status === 'activated') return { outcome: 'succeeded' };
  if (outcome.status === 'park') {
    return {
      outcome: 'park',
      errorCode: outcome.errorCode ?? errorCodes.reconciliationRequired,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    };
  }
  return withdrawUnattachedReplacement(ctx, {
    oldRequestId,
    body,
    withdrawal: outcome.withdrawal,
    errorCodes,
    onWithdrawnInTx: onUnattachedWithdrawnInTx,
  });
}
