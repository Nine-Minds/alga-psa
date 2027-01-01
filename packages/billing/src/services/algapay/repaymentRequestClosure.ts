import { algapayTables, type AlgapayAdjustmentRow, type AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import {
  AlgaPayAuthError, AlgaPayConflictError, AlgaPayError, AlgaPayNotFoundError, AlgaPayValidationError,
  PaymentRequestSchema, type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { buildDelegationPatchFromRemoteRequest, normalizeCoordinationState } from './delegationMutationGuard';
import { deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef } from './publishPolicy';
import { readRepaymentReleaseBlock } from './repaymentRefundState';
import type { AlgaPayCommandExecutionResult, AlgaPayCommandHandlerContext } from './syncRegistryCore';
import type { AlgaPaySyncTx } from './syncStore';

/**
 * Closes the open payment request before a repayment refund is sent, so that the
 * payer cannot pay the old balance while the money is being returned. Runs
 * inside `refund.create`; no remote call is made inside a database transaction.
 */

export const REPAYMENT_CLOSING_REQUEST = 'repayment_closing_request';
export const REPAYMENT_WAITING_ACTIVE_PAYMENT = 'repayment_waiting_active_payment';
export const REPAYMENT_REQUEST_MISMATCH = 'repayment_request_mismatch';
export const REPAYMENT_CLOSE_NOT_PERMITTED = 'repayment_close_not_permitted';
export const REPAYMENT_RELEASE_UNRESOLVED = 'repayment_release_unresolved';
/** Still stored on commands deferred before Alga closed requests itself. */
export const REPAYMENT_LEGACY_WITHDRAWAL_REQUIRED = 'repayment_provider_withdrawal_required';

export const REPAYMENT_CLOSE_GRANTS = ['payment_requests:read', 'payment_requests:write'] as const;

const RETRY_DELAY_MS = 60_000;
const defer = (errorCode: string, delayMs = RETRY_DELAY_MS) => ({ outcome: 'defer', errorCode, delayMs } as const);

/** AlgaPay refused the call for a reason that repeating it cannot change. */
function isRefusal(error: unknown): boolean {
  return error instanceof AlgaPayValidationError ||
    (error instanceof AlgaPayAuthError && (error.code === 'missing_grant' || error.code === 'capability_disabled')) ||
    (error instanceof AlgaPayError && error.status === 405);
}

const isClosed = (request: PaymentRequest) => (request.state === 'paid' || request.state === 'withdrawn') &&
  request.amount_remaining === 0 && !request.active_attempt_id;

/** Returns null once the request is verified closed; otherwise the defer for the refund command. */
export async function closeRepaymentRequest(
  ctx: AlgaPayCommandHandlerContext,
  adjustment: AlgapayAdjustmentRow,
  invoiceId: string,
): Promise<AlgaPayCommandExecutionResult | null> {
  const { tenant, connectionId } = ctx;
  const granted = ctx.route.connection.grants?.granted ?? [];
  if (!REPAYMENT_CLOSE_GRANTS.every(grant => granted.includes(grant))) return defer(REPAYMENT_CLOSE_NOT_PERMITTED);

  const delegation = ctx.route.delegation;
  const config = ctx.referenceConfig;
  const requestId = delegation?.remote_request_id;
  if (!delegation || !requestId || !config || delegation.invoice_id !== adjustment.source_invoice_id ||
      invoiceId !== adjustment.source_invoice_id) {
    return defer(REPAYMENT_REQUEST_MISMATCH);
  }
  const externalReference = deriveAlgaPayInvoiceExternalRef(config, tenant, adjustment.source_invoice_id);
  const customerReference = deriveAlgaPayCustomerRef(config, tenant, {
    billingProfileId: adjustment.billing_profile_id, clientId: adjustment.client_id,
  });
  const matches = (request: PaymentRequest, revision: number) => request.request_id === requestId &&
    request.revision >= revision && request.currency === adjustment.currency_code &&
    request.external_reference === externalReference && request.customer_reference === customerReference;

  let remote: PaymentRequest;
  try {
    remote = await ctx.client.getPaymentRequest(requestId);
  } catch (error) {
    if (error instanceof AlgaPayNotFoundError) return defer(REPAYMENT_REQUEST_MISMATCH);
    if (isRefusal(error)) return defer(REPAYMENT_CLOSE_NOT_PERMITTED);
    throw error;
  }
  if (!matches(remote, delegation.revision)) return defer(REPAYMENT_REQUEST_MISMATCH);

  // Take the repayment hold before touching the request: it stops links,
  // reminders, renewals, amendments and debits, and keeps the withdrawal from
  // being read as a withdrawn invoice that still has a balance.
  const held = await withCurrentDelegation(ctx, requestId, async (tx, current) => {
    const release = await readRepaymentReleaseBlock(tx.knexTx!, tenant, connectionId, current.delegation_id);
    if (release) return release === 'pending' ? defer(REPAYMENT_CLOSING_REQUEST) : defer(REPAYMENT_RELEASE_UNRESOLVED);
    const coord = normalizeCoordinationState(current.coordination_state);
    // An unreleased earlier repayment already holds this invoice.
    if (!coord.repayment_hold_adjustment_id) {
      await tx.updateDelegationReconciliation(tenant, connectionId, current.delegation_id, {
        hosted_url: null,
        coordination_state: {
          ...coord,
          repayment_hold_adjustment_id: adjustment.adjustment_id,
          repayment_remote_status: null,
          pending_local_change_version: (coord.pending_local_change_version ?? 0) + 1,
        },
      });
    }
    return null;
  });
  if (held) return held;

  /** Re-reads the delegation under lock, so the patch carries the hold and its version. */
  const saveRemote = (request: PaymentRequest) => withCurrentDelegation(ctx, requestId, async (tx, current) => {
    // Events may have overtaken this read; an older revision proves nothing.
    if (request.revision < current.revision) return defer(REPAYMENT_CLOSING_REQUEST, 0);
    await tx.updateDelegationReconciliation(tenant, connectionId, current.delegation_id,
      buildDelegationPatchFromRemoteRequest(current, request, ctx.clock().toISOString(), {
        writerGeneration: ctx.route.writerGeneration,
      }));
    return null;
  });

  if (isClosed(remote)) return saveRemote(remote);

  const reservations = await ctx.store.connectionTransaction(tenant, connectionId, tx =>
    tx.listActiveAttemptReservationsByDelegation(tenant, connectionId, delegation.delegation_id));
  // Never cancel a payment in progress.
  if (remote.active_attempt_id || remote.state === 'collection_pending' || reservations.length) {
    return await saveRemote(remote) ?? defer(REPAYMENT_WAITING_ACTIVE_PAYMENT);
  }
  if (remote.state === 'paid' || remote.state === 'withdrawn') {
    // Terminal with an amount remaining contradicts itself. Send nothing.
    return defer(REPAYMENT_REQUEST_MISMATCH);
  }

  let closed: PaymentRequest;
  try {
    closed = await ctx.client.withdrawPaymentRequest(requestId, { reason: 'repayment_collection_hold' }, {
      ifMatch: remote.revision,
      idempotencyKey: `${ctx.command.idempotency_key}:close:${remote.revision}`,
      writerGeneration: ctx.route.writerGeneration,
    });
  } catch (error) {
    // The refund's own conflict handling parks the command, which is wrong for a close conflict.
    if (error instanceof AlgaPayConflictError) {
      const current = PaymentRequestSchema.safeParse(error.currentState);
      if (error.code === 'active_collection_attempt' || (current.success && current.data.active_attempt_id)) {
        return defer(REPAYMENT_WAITING_ACTIVE_PAYMENT);
      }
      const changed = error.code === 'revision_conflict' || (current.success && isClosed(current.data));
      return defer(REPAYMENT_CLOSING_REQUEST, changed ? 0 : RETRY_DELAY_MS);
    }
    if (isRefusal(error) || error instanceof AlgaPayNotFoundError) return defer(REPAYMENT_CLOSE_NOT_PERMITTED);
    throw error;
  }
  if (!matches(closed, remote.revision)) return defer(REPAYMENT_REQUEST_MISMATCH);
  if (!isClosed(closed)) return defer(REPAYMENT_CLOSING_REQUEST);
  return saveRemote(closed);
}

/**
 * Lock order: connection sync, invoice, delegation. Writes only while this
 * command still owns its claim and the delegation still names the same request.
 */
async function withCurrentDelegation(
  ctx: AlgaPayCommandHandlerContext,
  requestId: string,
  write: (tx: AlgaPaySyncTx, delegation: AlgapayInvoiceDelegationRow) => Promise<AlgaPayCommandExecutionResult | null>,
): Promise<AlgaPayCommandExecutionResult | null> {
  const { tenant, connectionId } = ctx;
  const { delegation_id, invoice_id } = ctx.route.delegation!;
  return ctx.store.connectionTransaction(tenant, connectionId, async tx => {
    await tx.getLiveInvoiceState(tenant, invoice_id);
    const current = await algapayTables(tx.knexTx!, tenant).invoiceDelegations()
      .where({ connection_id: connectionId, delegation_id }).forUpdate().first();
    const command = await tx.findCommandById(tenant, connectionId, ctx.command.command_id);
    if (!current || current.remote_request_id !== requestId || command?.status !== 'in_flight') {
      return defer(REPAYMENT_CLOSING_REQUEST);
    }
    return write(tx, current);
  });
}
