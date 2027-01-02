'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { featureFlags } from '@alga-psa/core/server';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  auditLog,
  createTenantKnex,
  tenantDb,
  withTransaction,
  type AlgapayAttemptReservationRow,
  type AlgapayCommandOutboxRow,
  type AlgapayConnectionRow,
  type AlgapayDelegationCoordinationStateJson,
  type AlgapayDelegationPendingAction,
  type AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { computeBalanceDue } from '../lib/balanceDue';
import { hasAlgaPayExternalRefundHold } from '../services/algapay/externalRefundHold';
import {
  queueExternalRefundResumeInTx,
  readExternalRefundResumeEligibility,
} from '../services/algapay/externalRefundResume';
import { ALGAPAY_FEATURE_FLAG, isAlgaPayConfigured } from '../services/algapay/connectionConfig';
import { ALGAPAY_DEFAULT_AUTHORITY_HOURS, isAlgaPayCollectibleInvoice } from '../services/algapay/publishPolicy';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  buildAlgaPayAmendIdempotencyKey,
  buildAlgaPayReadStatusIdempotencyKey,
  buildAlgaPayRenewIdempotencyKey,
  buildAlgaPayWithdrawIdempotencyKey,
  deriveAlgaPayInitiatorRef,
  evaluateRenewalPreconditions,
  hasUnresolvedOutsideSettlementMismatch,
  isDelegationAuthorityExpired,
  normalizeCoordinationState,
  parseMinorAmount,
  readPostedAlgaPayAmount,
} from '../services/algapay/delegationMutationGuard';
import { createServerAlgaPayOutboundSyncEngine } from '../services/algapay/outboundServerFactory';
import { pickRepaymentWait, readRepaymentWaits, type AlgaPayRepaymentWait } from '../services/algapay/repaymentWait';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from '../services/algapay/syncPolicy';
import { createKnexAlgaPaySyncTx } from '../services/algapay/syncStore';
import { isAlgaPayConnectionUsable } from '../services/algapay/types';

/**
 * Staff server actions for inspecting and coordinating AlgaPay-delegated invoices
 * (plan pl-9b55ce36, slice S9, feature F007).
 *
 * Every action enforces in order:
 *  1. `alga-pay` feature flag enabled
 *  2. Non-client MSP actor
 *  3. RBAC permission check (`algapay:withdraw` for withdraw, `invoice:read`/`billing:read`
 *     for status reads, `invoice:update`/`billing:update`/`algapay:withdraw` for renew/reconcile)
 *  4. Tenant-scoped DB access with `invoices` (`FOR UPDATE`) -> `algapay_invoice_delegations` (`FOR UPDATE`) lock ordering
 *
 * Zero secrets, zero payer PII, and zero raw UUIDs are exposed in operator-facing messages.
 */

export type AlgaPayDelegationActionError = ActionMessageError | ActionPermissionError;

export interface AlgaPayInvoiceDelegationSummary {
  state: string;
  revision: number;
  currencyCode: string;
  /** Last balance AlgaPay was told/confirmed (minor units), null before publish confirms. */
  effectiveBalanceMinor: number | null;
  /** Local balance due awaiting remote sync (minor units), null when aligned. */
  pendingBalanceMinor: number | null;
  /** Current local balance due on the invoice (minor units). */
  localBalanceDueMinor: number;
  /** True when pending/local balance differs from the effective AlgaPay balance. */
  balancesDiverged: boolean;
  authorityExpiresAt: string | null;
  authorityExpired: boolean;
  hasActiveReservation: boolean;
  pendingAction: AlgapayDelegationPendingAction | null;
  blockedReason: string | null;
  reconciliationRequired: boolean;
  unresolvedMismatchCount: number;
  unresolvedMismatchReasons: string[];
  lastReconciledAt: string | null;
  /** Capability & precondition booleans for UI controls. */
  canWithdrawPermission: boolean;
  canWithdraw: boolean;
  withdrawBlockedReason: string | null;
  canRenewPermission: boolean;
  canRenew: boolean;
  renewalBlockedReason: string | null;
  canReconcilePermission: boolean;
  /** A repayment refund that has not been sent or has failed; null otherwise. */
  repaymentWait: AlgaPayRepaymentWait | null;
}

const KEY_PREFIX = 'msp/invoicing:algapay.delegation';

// The renewal check reuses one code for several refusals, so its keys follow the message.
const RENEWAL_REFUSAL_KEYS: Record<string, string> = {
  'Cannot renew AlgaPay collection authority when the payment request is already paid.': 'renewalPaid',
  'Cannot renew AlgaPay collection authority when the payment request is already withdrawn.': 'renewalWithdrawn',
  'Cannot renew AlgaPay collection authority before initial publication completes.': 'renewalAwaitingPublish',
  'Cannot renew AlgaPay collection authority while an active collection attempt reservation is in progress.': 'renewalActiveAttempt',
  'Cannot renew AlgaPay collection authority until the outside payment discrepancy has been reconciled.': 'renewalOutsidePayment',
  'Cannot renew AlgaPay collection authority until local and remote balances are reconciled.': 'renewalBalancesUnreconciled',
  'Cannot renew AlgaPay collection authority while local invoice changes are still pending sync.': 'renewalChangesPending',
  'Cannot renew AlgaPay collection authority while pending balance differs from the effective AlgaPay balance.': 'renewalBalanceDiffers',
};

const invoiceIdSchema = z.string().uuid();
const withdrawInputSchema = z
  .object({
    invoiceId: z.string().uuid(),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
const renewInputSchema = z
  .object({
    invoiceId: z.string().uuid(),
    /** Standard guest payment authority lasts up to 24 hours from successful sync (CONTRACT.md). */
    authorityHours: z.number().int().min(1).max(ALGAPAY_DEFAULT_AUTHORITY_HOURS).optional(),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();
const reconcileInputSchema = z
  .object({
    invoiceId: z.string().uuid(),
    resolutionNote: z.string().trim().min(1).max(200),
  })
  .strict();

async function gateFlagAndActor(
  user: { user_id: string; user_type?: string },
  tenant: string,
): Promise<AlgaPayDelegationActionError | null> {
  if (
    !(await featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, {
      userId: user.user_id,
      tenantId: tenant,
    }))
  ) {
    return actionError('AlgaPay is not enabled for this account.', `${KEY_PREFIX}.notEnabled`);
  }
  if (user.user_type === 'client') {
    return permissionError(
      'Permission denied: operation not available in client portal',
      'msp/billing:errors.permissions.clientPortalUnavailable',
    );
  }
  return null;
}

async function hasReadAccess(user: Parameters<typeof hasPermission>[0]): Promise<boolean> {
  return (
    (await hasPermission(user, 'invoice', 'read')) ||
    (await hasPermission(user, 'billing', 'read'))
  );
}

async function hasManageAccess(user: Parameters<typeof hasPermission>[0]): Promise<boolean> {
  return (
    (await hasPermission(user, 'algapay', 'withdraw')) ||
    (await hasPermission(user, 'invoice', 'update')) ||
    (await hasPermission(user, 'billing', 'update'))
  );
}

async function loadDelegationSummary(
  conn: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
  invoiceId: string,
  user: Parameters<typeof hasPermission>[0],
  now: Date = new Date(),
): Promise<AlgaPayInvoiceDelegationSummary | null> {
  const delegation = await tenantDb(conn, tenant)
    .table<AlgapayInvoiceDelegationRow>('algapay_invoice_delegations')
    .where({ invoice_id: invoiceId })
    .first();

  if (!delegation) {
    return null;
  }

  const [invoice, paymentRow, activeReservations, openCommands, connection, canWithdrawPerm, canManagePerm] =
    await Promise.all([
      tenantDb(conn, tenant)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .first<{
          total_amount: number | string | null;
          credit_applied: number | string | null;
          currency_code: string | null;
          client_id: string;
        }>('total_amount', 'credit_applied', 'currency_code', 'client_id'),
      tenantDb(conn, tenant)
        .table('invoice_payments')
        .where({ invoice_id: invoiceId })
        .sum('amount as total')
        .first(),
      tenantDb(conn, tenant)
        .table<AlgapayAttemptReservationRow>('algapay_attempt_reservations')
        .where({
          connection_id: delegation.connection_id,
          delegation_id: delegation.delegation_id,
        })
        .whereIn('status', ['reserved', 'confirmed'])
        .select('reservation_id', 'status'),
      tenantDb(conn, tenant)
        .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
        .where({
          connection_id: delegation.connection_id,
          delegation_id: delegation.delegation_id,
        })
        .whereIn('status', ['pending', 'in_flight'])
        .select('command_id', 'operation', 'status'),
      tenantDb(conn, tenant)
        .table<AlgapayConnectionRow>('algapay_connections')
        .where({ connection_id: delegation.connection_id })
        .first(),
      hasPermission(user, 'algapay', 'withdraw'),
      hasManageAccess(user),
    ]);

  const totalAmount = Number(invoice?.total_amount ?? 0);
  const creditApplied = Number(invoice?.credit_applied ?? 0);
  const totalPaid = parseInt(String(paymentRow?.total ?? '0'), 10) || 0;
  const localBalanceDueMinor = computeBalanceDue({ totalAmount, creditApplied, totalPaid });
  const currencyCode = String(invoice?.currency_code || 'USD').toUpperCase();

  const coord = normalizeCoordinationState(delegation.coordination_state);
  const effectiveBalanceMinor = parseMinorAmount(delegation.effective_amount_minor);
  const pendingBalanceMinor = parseMinorAmount(delegation.pending_amount_minor);
  const authorityExpired = isDelegationAuthorityExpired(delegation, now);
  const hasActiveReservation = activeReservations.length > 0;
  const normalizedState = String(delegation.state ?? '').trim().toLowerCase();
  const isTerminal = normalizedState === 'paid' || normalizedState === 'withdrawn';

  const unresolvedMismatches = (coord.outside_settlement_mismatches ?? []).filter(
    (m) => !m.reconciled_at,
  );
  const reconciliationRequired =
    coord.reconciliation_required === true || unresolvedMismatches.length > 0;

  const balancesDiverged =
    (pendingBalanceMinor !== null &&
      (effectiveBalanceMinor === null || pendingBalanceMinor !== effectiveBalanceMinor)) ||
    (!isTerminal &&
      effectiveBalanceMinor !== null &&
      effectiveBalanceMinor !== Math.max(0, localBalanceDueMinor));

  let withdrawBlockedReason: string | null = null;
  if (isTerminal) {
    withdrawBlockedReason =
      normalizedState === 'paid'
        ? 'This payment request is already paid in AlgaPay.'
        : 'This payment request is already withdrawn.';
  } else if (hasActiveReservation) {
    withdrawBlockedReason =
      'An active AlgaPay collection attempt is in progress. Wait for it to finish before withdrawing.';
  } else if (coord.pending_action === 'withdraw_pending') {
    withdrawBlockedReason = 'A withdrawal request is already queued for AlgaPay.';
  }

  let renewalBlockedReason: string | null = null;
  const renewalCheck = evaluateRenewalPreconditions({
    delegation,
    activeReservations,
    openCommands,
  });
  if (!renewalCheck.allowed) {
    renewalBlockedReason =
      renewalCheck.message ?? 'AlgaPay collection authority cannot be renewed right now.';
  } else if (!connection || !isAlgaPayConnectionUsable(connection)) {
    renewalBlockedReason =
      'The AlgaPay connection is unavailable or offline. Restore the connection before renewing authority.';
  } else if (connection.capabilities?.sync?.repair_required || !connection.last_sync_at) {
    renewalBlockedReason =
      'AlgaPay connection state must finish syncing and reconciling before renewing authority.';
  }

  const repaymentWait = invoice
    ? pickRepaymentWait(await readRepaymentWaits(conn, tenant, delegation, invoice.client_id))
    : null;

  return {
    repaymentWait,
    state: delegation.state,
    revision: Number(delegation.revision ?? 0),
    currencyCode,
    effectiveBalanceMinor,
    pendingBalanceMinor,
    localBalanceDueMinor,
    balancesDiverged,
    authorityExpiresAt: delegation.authority_expires_at
      ? new Date(delegation.authority_expires_at).toISOString()
      : null,
    authorityExpired,
    hasActiveReservation,
    pendingAction: coord.pending_action ?? null,
    blockedReason: coord.blocked_reason ?? null,
    reconciliationRequired,
    unresolvedMismatchCount: unresolvedMismatches.length,
    unresolvedMismatchReasons: [...new Set(unresolvedMismatches.map((m) => m.code))],
    lastReconciledAt: coord.last_reconciled_at ?? null,
    canWithdrawPermission: canWithdrawPerm,
    canWithdraw: canWithdrawPerm && withdrawBlockedReason === null,
    withdrawBlockedReason,
    canRenewPermission: canManagePerm,
    canRenew: canManagePerm && renewalBlockedReason === null,
    renewalBlockedReason,
    canReconcilePermission: canManagePerm,
  };
}

async function bestEffortDispatch(tenant: string, connectionId: string): Promise<void> {
  if (!isAlgaPayConfigured()) return;
  try {
    const engine = await createServerAlgaPayOutboundSyncEngine({ tenant });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 5 });
  } catch {
    // Outbox remains durably queued for the background worker; never fail the action.
  }
}

export const getAlgaPayInvoiceDelegationStatusAction = withAuth(
  async (
    user,
    { tenant },
    invoiceId: string,
  ): Promise<AlgaPayInvoiceDelegationSummary | null | AlgaPayDelegationActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    if (!(await hasReadAccess(user))) {
      return permissionError(
        'Permission denied: invoice read access is required.',
        `${KEY_PREFIX}.permissionDenied`,
      );
    }

    const parsedId = invoiceIdSchema.safeParse(invoiceId);
    if (!parsedId.success) {
      return actionError('Invalid invoice identifier.', `${KEY_PREFIX}.invalidInvoice`);
    }

    const { knex } = await createTenantKnex();
    const invoice = await tenantDb(knex, tenant)
      .table('invoices')
      .where({ invoice_id: parsedId.data })
      .first<{ invoice_id: string; client_id: string }>('invoice_id', 'client_id');
    if (!invoice) {
      return null;
    }
    const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
    if (!(await clientScope.permits('client', invoice.client_id))) {
      return permissionError(
        'Permission denied: you do not have access to this client.',
        `${KEY_PREFIX}.clientScopeDenied`,
      );
    }
    return loadDelegationSummary(knex, tenant, parsedId.data, user);
  },
);

export const withdrawAlgaPayInvoiceDelegationAction = withAuth(
  async (
    user,
    { tenant },
    input: { invoiceId: string; reason: string },
  ): Promise<{ summary: AlgaPayInvoiceDelegationSummary } | AlgaPayDelegationActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    if (!(await hasPermission(user, 'algapay', 'withdraw'))) {
      return permissionError(
        'Permission denied: algapay:withdraw is required to withdraw collection from AlgaPay.',
        `${KEY_PREFIX}.withdrawPermissionDenied`,
      );
    }

    const parsed = withdrawInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError('Provide a reason to withdraw this invoice from AlgaPay.', `${KEY_PREFIX}.withdrawReasonRequired`);
    }

    const { invoiceId, reason } = parsed.data;
    const { knex } = await createTenantKnex();
    const now = new Date();
    const nowIso = now.toISOString();

    let connectionIdToDispatch: string | null = null;
    let errorResult: AlgaPayDelegationActionError | null = null;

    await withTransaction(knex, async (trx) => {
      const invoice = await tenantDb(trx, tenant)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first<{ invoice_id: string; client_id: string; invoice_number: string | null }>(
          'invoice_id',
          'client_id',
          'invoice_number',
        );
      if (!invoice) {
        errorResult = actionError('Invoice not found.', `${KEY_PREFIX}.notFound`);
        return;
      }

      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (!(await clientScope.permits('client', invoice.client_id))) {
        errorResult = permissionError(
          'Permission denied: you do not have access to this client.',
          `${KEY_PREFIX}.clientScopeDenied`,
        );
        return;
      }

      const delegation = await tenantDb(trx, tenant)
        .table<AlgapayInvoiceDelegationRow>('algapay_invoice_delegations')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first();
      if (!delegation) {
        errorResult = actionError(
          'This invoice is not delegated to AlgaPay.',
          `${KEY_PREFIX}.notDelegated`,
        );
        return;
      }

      const normalizedState = String(delegation.state ?? '').trim().toLowerCase();
      if (normalizedState === 'withdrawn') {
        errorResult = actionError(
          'This invoice has already been withdrawn from AlgaPay.',
          `${KEY_PREFIX}.alreadyWithdrawn`,
        );
        return;
      }
      if (normalizedState === 'paid') {
        errorResult = actionError(
          'This invoice has already been settled in AlgaPay and cannot be withdrawn.',
          `${KEY_PREFIX}.alreadyPaid`,
        );
        return;
      }

      const activeReservation = await tenantDb(trx, tenant)
        .table<AlgapayAttemptReservationRow>('algapay_attempt_reservations')
        .where({
          connection_id: delegation.connection_id,
          delegation_id: delegation.delegation_id,
        })
        .whereIn('status', ['reserved', 'confirmed'])
        .forUpdate()
        .first('reservation_id');
      if (activeReservation) {
        errorResult = actionError(
          'An active AlgaPay collection attempt is in progress. Wait for the attempt to finish and reconcile before withdrawing.',
          `${KEY_PREFIX}.activeAttemptReservation`,
        );
        return;
      }

      const openCommands = await tenantDb(trx, tenant)
        .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
        .where({
          connection_id: delegation.connection_id,
          delegation_id: delegation.delegation_id,
        })
        .whereIn('status', ['pending', 'in_flight', 'held_for_credit'])
        .orderBy('created_at', 'asc');

      const prevCoord = normalizeCoordinationState(delegation.coordination_state);
      const nextChangeVersion = (Number(prevCoord.pending_local_change_version ?? 0) || 0) + 1;
      const sanitizedReason = sanitizeSyncDetail(reason, 200);
      const initiatorRef = deriveAlgaPayInitiatorRef(user.user_id);
      const syncTx = createKnexAlgaPaySyncTx(trx, () => now);

      const publishCommands = openCommands.filter((c) => c.operation === 'payment_request.publish');
      const unsentPublish = publishCommands.find(
        (c) => (c.status === 'pending' || c.status === 'held_for_credit') && c.attempt_count === 0,
      );
      const sentOrInFlightPublish = publishCommands.some(
        (c) => c.status === 'in_flight' || c.attempt_count > 0,
      );

      // Cancel any unsent amend commands that withdrawal supersedes.
      const unsentAmendIds = openCommands
        .filter(
          (c) =>
            c.operation === 'payment_request.amend' &&
            c.status === 'pending' &&
            c.attempt_count === 0,
        )
        .map((c) => c.command_id);
      if (unsentAmendIds.length > 0) {
        await tenantDb(trx, tenant)
          .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
          .where({ connection_id: delegation.connection_id })
          .whereIn('command_id', unsentAmendIds)
          .update({
            status: 'cancelled',
            last_error_code: 'superseded_by_withdraw',
            completed_at: now,
            updated_at: now,
          } as never);
      }

      if (delegation.remote_request_id === null && unsentPublish && !sentOrInFlightPublish) {
        // Withdrawal stops publication. Keep accepted credit work recoverable.
        if (unsentPublish.status !== 'held_for_credit') {
          await syncTx.updateCommand(tenant, delegation.connection_id, unsentPublish.command_id, {
            status: 'cancelled',
            last_error_code: 'withdrawn_before_publish',
            completed_at: now,
          });
        }

        const nextCoord: AlgapayDelegationCoordinationStateJson = {
          ...prevCoord,
          pending_action: null,
          pending_local_change_version: nextChangeVersion,
          blocked_reason: null,
          last_local_mutation_kind: 'staff_withdraw',
          last_local_mutation_at: nowIso,
          last_reconciled_at: nowIso,
        };
        await syncTx.updateDelegationReconciliation(
          tenant,
          delegation.connection_id,
          delegation.delegation_id,
          {
            state: 'withdrawn',
            effective_amount_minor: 0,
            pending_amount_minor: null,
            hosted_url: null,
            coordination_state: nextCoord,
          },
        );
      } else {
        const idempotencyKey = buildAlgaPayWithdrawIdempotencyKey(
          delegation.delegation_id,
          Number(delegation.revision ?? 0),
          nextChangeVersion,
        );
        await syncTx.insertCommand(tenant, {
          connectionId: delegation.connection_id,
          delegationId: delegation.delegation_id,
          operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
          idempotencyKey,
          payload: {
            version: 1,
            invoice_id: invoiceId,
            if_match_revision: Number(delegation.revision ?? 0),
            reason: sanitizedReason,
            requires_zero_balance: false,
            initiator_reference: initiatorRef,
          },
          nextAttemptAt: now,
        });

        const nextCoord: AlgapayDelegationCoordinationStateJson = {
          ...prevCoord,
          pending_action: 'withdraw_pending',
          pending_local_change_version: nextChangeVersion,
          last_local_mutation_kind: 'staff_withdraw',
          last_local_mutation_at: nowIso,
        };
        await syncTx.updateDelegationReconciliation(
          tenant,
          delegation.connection_id,
          delegation.delegation_id,
          {
            pending_amount_minor: 0,
            hosted_url: null,
            coordination_state: nextCoord,
          },
        );
        connectionIdToDispatch = delegation.connection_id;
      }

      await auditLog(trx, {
        tenant,
        userId: user.user_id,
        operation: 'UPDATE',
        tableName: 'algapay_invoice_delegations',
        recordId: delegation.delegation_id,
        changedData: {
          state: connectionIdToDispatch ? delegation.state : 'withdrawn',
          pending_action: connectionIdToDispatch ? 'withdraw_pending' : null,
        },
        details: {
          action: 'algapay.delegation_withdraw_requested',
          invoice_id: invoiceId,
          invoice_number: invoice.invoice_number ?? null,
          before_state: delegation.state,
          before_revision: delegation.revision,
          reason: sanitizedReason,
          initiator_reference: initiatorRef ?? null,
        },
      });
    });

    if (errorResult) return errorResult;

    if (connectionIdToDispatch) {
      await bestEffortDispatch(tenant, connectionIdToDispatch);
    }

    const summary = await loadDelegationSummary(knex, tenant, invoiceId, user);
    if (!summary) {
      return actionError('AlgaPay delegation could not be loaded.', `${KEY_PREFIX}.loadFailed`);
    }
    return { summary };
  },
);

export const renewAlgaPayInvoiceDelegationAction = withAuth(
  async (
    user,
    { tenant },
    input: { invoiceId: string; authorityHours?: number; reason?: string },
  ): Promise<{ summary: AlgaPayInvoiceDelegationSummary } | AlgaPayDelegationActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    if (!(await hasManageAccess(user))) {
      return permissionError(
        'Permission denied: invoice update or algapay:withdraw permission is required to renew authority.',
        `${KEY_PREFIX}.renewPermissionDenied`,
      );
    }

    const parsed = renewInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError(
        `Invalid renewal request. Standard collection authority may be renewed for 1 to ${ALGAPAY_DEFAULT_AUTHORITY_HOURS} hours.`,
        `${KEY_PREFIX}.renewalHoursInvalid`,
        { hours: ALGAPAY_DEFAULT_AUTHORITY_HOURS },
      );
    }

    const { invoiceId, authorityHours, reason } = parsed.data;
    const { knex } = await createTenantKnex();
    const now = new Date();
    // Omit `authority_until` when not explicitly requested so AlgaPay grants the
    // standard 24h window from its own clock (avoids clock-skew rejections).
    const authorityUntil =
      authorityHours !== undefined
        ? new Date(now.getTime() + authorityHours * 60 * 60 * 1000).toISOString()
        : undefined;

    let connectionIdToDispatch: string | null = null;
    let errorResult: AlgaPayDelegationActionError | null = null;

    await withTransaction(knex, async (trx) => {
      const invoice = await tenantDb(trx, tenant)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first<{ invoice_id: string; client_id: string; invoice_number: string | null }>(
          'invoice_id',
          'client_id',
          'invoice_number',
        );
      if (!invoice) {
        errorResult = actionError('Invoice not found.', `${KEY_PREFIX}.notFound`);
        return;
      }

      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (!(await clientScope.permits('client', invoice.client_id))) {
        errorResult = permissionError(
          'Permission denied: you do not have access to this client.',
          `${KEY_PREFIX}.clientScopeDenied`,
        );
        return;
      }

      const delegation = await tenantDb(trx, tenant)
        .table<AlgapayInvoiceDelegationRow>('algapay_invoice_delegations')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first();
      if (!delegation) {
        errorResult = actionError(
          'This invoice is not delegated to AlgaPay.',
          `${KEY_PREFIX}.notDelegated`,
        );
        return;
      }

      const [activeReservations, openCommands, connection] = await Promise.all([
        tenantDb(trx, tenant)
          .table<AlgapayAttemptReservationRow>('algapay_attempt_reservations')
          .where({
            connection_id: delegation.connection_id,
            delegation_id: delegation.delegation_id,
          })
          .whereIn('status', ['reserved', 'confirmed'])
          .forUpdate(),
        tenantDb(trx, tenant)
          .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
          .where({
            connection_id: delegation.connection_id,
            delegation_id: delegation.delegation_id,
          })
          .whereIn('status', ['pending', 'in_flight']),
        tenantDb(trx, tenant)
          .table<AlgapayConnectionRow>('algapay_connections')
          .where({ connection_id: delegation.connection_id })
          .first(),
      ]);

      const check = evaluateRenewalPreconditions({
        delegation,
        activeReservations,
        openCommands,
      });
      if (!check.allowed) {
        const renewalKey = check.message ? RENEWAL_REFUSAL_KEYS[check.message] : 'renewalBlocked';
        errorResult = actionError(
          check.message ?? 'AlgaPay collection authority cannot be renewed right now.',
          renewalKey && `${KEY_PREFIX}.${renewalKey}`,
        );
        return;
      }

      if (!connection || !isAlgaPayConnectionUsable(connection)) {
        errorResult = actionError(
          'The AlgaPay connection is unavailable or offline. Restore the connection before renewing authority.',
          `${KEY_PREFIX}.connectionUnavailable`,
        );
        return;
      }
      if (connection.capabilities?.sync?.repair_required || !connection.last_sync_at) {
        errorResult = actionError(
          'AlgaPay connection state must finish syncing and reconciling before renewing authority.',
          `${KEY_PREFIX}.syncRequired`,
        );
        return;
      }

      const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
      const idempotencyKey = buildAlgaPayRenewIdempotencyKey(
        delegation.delegation_id,
        Number(delegation.revision ?? 0),
        randomUUID(),
      );
      await syncTx.insertCommand(tenant, {
        connectionId: delegation.connection_id,
        delegationId: delegation.delegation_id,
        operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
        idempotencyKey,
        payload: {
          version: 1,
          invoice_id: invoiceId,
          if_match_revision: Number(delegation.revision ?? 0),
          ...(authorityUntil ? { authority_until: authorityUntil } : {}),
          ...(reason ? { reason: sanitizeSyncDetail(reason, 200) } : {}),
        },
        nextAttemptAt: now,
      });

      connectionIdToDispatch = delegation.connection_id;

      await auditLog(trx, {
        tenant,
        userId: user.user_id,
        operation: 'UPDATE',
        tableName: 'algapay_invoice_delegations',
        recordId: delegation.delegation_id,
        changedData: {
          requested_authority_until: authorityUntil ?? 'default_24h',
        },
        details: {
          action: 'algapay.delegation_renew_requested',
          invoice_id: invoiceId,
          invoice_number: invoice.invoice_number ?? null,
          before_state: delegation.state,
          before_revision: delegation.revision,
        },
      });
    });

    if (errorResult) return errorResult;

    if (connectionIdToDispatch) {
      await bestEffortDispatch(tenant, connectionIdToDispatch);
    }

    const summary = await loadDelegationSummary(knex, tenant, invoiceId, user);
    if (!summary) {
      return actionError('AlgaPay delegation could not be loaded.', `${KEY_PREFIX}.loadFailed`);
    }
    return { summary };
  },
);

export const refreshAlgaPayInvoiceDelegationStatusAction = withAuth(
  async (
    user,
    { tenant },
    invoiceId: string,
  ): Promise<{ summary: AlgaPayInvoiceDelegationSummary } | AlgaPayDelegationActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    if (!(await hasReadAccess(user))) {
      return permissionError(
        'Permission denied: invoice read access is required.',
        `${KEY_PREFIX}.permissionDenied`,
      );
    }

    const parsedId = invoiceIdSchema.safeParse(invoiceId);
    if (!parsedId.success) {
      return actionError('Invalid invoice identifier.', `${KEY_PREFIX}.invalidInvoice`);
    }

    const { knex } = await createTenantKnex();
    const now = new Date();
    let connectionIdToDispatch: string | null = null;
    let errorResult: AlgaPayDelegationActionError | null = null;

    await withTransaction(knex, async (trx) => {
      const invoice = await tenantDb(trx, tenant)
        .table('invoices')
        .where({ invoice_id: parsedId.data })
        .forUpdate()
        .first<{ invoice_id: string; client_id: string }>('invoice_id', 'client_id');
      if (!invoice) {
        errorResult = actionError('Invoice not found.', `${KEY_PREFIX}.notFound`);
        return;
      }

      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (!(await clientScope.permits('client', invoice.client_id))) {
        errorResult = permissionError(
          'Permission denied: you do not have access to this client.',
          `${KEY_PREFIX}.clientScopeDenied`,
        );
        return;
      }

      const delegation = await tenantDb(trx, tenant)
        .table<AlgapayInvoiceDelegationRow>('algapay_invoice_delegations')
        .where({ invoice_id: parsedId.data })
        .forUpdate()
        .first();
      if (!delegation) {
        errorResult = actionError(
          'This invoice is not delegated to AlgaPay.',
          `${KEY_PREFIX}.notDelegated`,
        );
        return;
      }
      if (!delegation.remote_request_id) {
        connectionIdToDispatch = delegation.connection_id;
        return;
      }

      const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
      await syncTx.insertCommand(tenant, {
        connectionId: delegation.connection_id,
        delegationId: delegation.delegation_id,
        operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
        idempotencyKey: buildAlgaPayReadStatusIdempotencyKey(
          delegation.delegation_id,
          randomUUID(),
        ),
        payload: {
          version: 1,
          invoice_id: parsedId.data,
        },
        nextAttemptAt: now,
      });
      connectionIdToDispatch = delegation.connection_id;
    });

    if (errorResult) return errorResult;

    if (connectionIdToDispatch) {
      await bestEffortDispatch(tenant, connectionIdToDispatch);
    }

    const summary = await loadDelegationSummary(knex, tenant, parsedId.data, user);
    if (!summary) {
      return actionError('AlgaPay delegation could not be loaded.', `${KEY_PREFIX}.loadFailed`);
    }
    return { summary };
  },
);

export const acknowledgeAlgaPayDelegationReconciliationAction = withAuth(
  async (
    user,
    { tenant },
    input: { invoiceId: string; resolutionNote: string },
  ): Promise<{ summary: AlgaPayInvoiceDelegationSummary } | AlgaPayDelegationActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    if (!(await hasManageAccess(user))) {
      return permissionError(
        'Permission denied: invoice update or algapay:withdraw permission is required to mark discrepancies reconciled.',
        `${KEY_PREFIX}.reconcilePermissionDenied`,
      );
    }

    const parsed = reconcileInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError(
        'Provide a brief resolution note before marking this discrepancy reconciled.',
        `${KEY_PREFIX}.resolutionNoteRequired`,
      );
    }

    const { invoiceId, resolutionNote } = parsed.data;
    const { knex } = await createTenantKnex();
    const now = new Date();
    const nowIso = now.toISOString();
    let connectionIdToDispatch: string | null = null;
    let errorResult: AlgaPayDelegationActionError | null = null;

    await withTransaction(knex, async (trx) => {
      const invoice = await tenantDb(trx, tenant)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first<{
          invoice_id: string;
          client_id: string;
          invoice_number: string | null;
          total_amount: number | string | null;
          credit_applied: number | string | null;
          status: string | null;
          finalized_at: Date | string | null;
          invoice_type: string | null;
          payment_method: string | null;
        }>(
          'invoice_id',
          'client_id',
          'invoice_number',
          'total_amount',
          'credit_applied',
          'status',
          'finalized_at',
          'invoice_type',
          'payment_method',
        );
      if (!invoice) {
        errorResult = actionError('Invoice not found.', `${KEY_PREFIX}.notFound`);
        return;
      }

      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (!(await clientScope.permits('client', invoice.client_id))) {
        errorResult = permissionError(
          'Permission denied: you do not have access to this client.',
          `${KEY_PREFIX}.clientScopeDenied`,
        );
        return;
      }

      const delegation = await tenantDb(trx, tenant)
        .table<AlgapayInvoiceDelegationRow>('algapay_invoice_delegations')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first();
      if (!delegation) {
        errorResult = actionError(
          'This invoice is not delegated to AlgaPay.',
          `${KEY_PREFIX}.notDelegated`,
        );
        return;
      }

      // Acknowledging here would amend the request up to the restored balance.
      if (await hasAlgaPayExternalRefundHold(trx, tenant, invoiceId)) {
        errorResult = actionError(
          'Resolve the refund made outside Alga in the AlgaPay review queue before reconciling this invoice.',
          `${KEY_PREFIX}.externalRefundReviewRequired`,
        );
        return;
      }

      const [paymentRow, activeReservations, openCommands, connection] = await Promise.all([
        tenantDb(trx, tenant)
          .table('invoice_payments')
          .where({ invoice_id: invoiceId })
          .sum('amount as total')
          .first(),
        tenantDb(trx, tenant)
          .table<AlgapayAttemptReservationRow>('algapay_attempt_reservations')
          .where({
            connection_id: delegation.connection_id,
            delegation_id: delegation.delegation_id,
          })
          .whereIn('status', ['reserved', 'confirmed'])
          .forUpdate(),
        tenantDb(trx, tenant)
          .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
          .where({
            connection_id: delegation.connection_id,
            delegation_id: delegation.delegation_id,
          })
          .whereIn('status', ['pending', 'in_flight'])
          .orderBy('created_at', 'asc'),
        tenantDb(trx, tenant)
          .table<AlgapayConnectionRow>('algapay_connections')
          .where({ connection_id: delegation.connection_id })
          .first(),
      ]);

      const totalPaid = parseInt(String(paymentRow?.total ?? '0'), 10) || 0;
      const localBalanceDue = computeBalanceDue({
        totalAmount: Number(invoice.total_amount ?? 0),
        creditApplied: Number(invoice.credit_applied ?? 0),
        totalPaid,
      });

      const prevCoord = normalizeCoordinationState(delegation.coordination_state);
      const actorRef = deriveAlgaPayInitiatorRef(user.user_id);
      const sanitizedNote = sanitizeSyncDetail(resolutionNote, 200);
      const reconciledMismatches = (prevCoord.outside_settlement_mismatches ?? []).map((entry) =>
        entry.reconciled_at
          ? entry
          : {
              ...entry,
              reconciled_at: nowIso,
              reconciled_by: actorRef,
              resolution_note: sanitizedNote,
            },
      );

      const normalizedState = String(delegation.state ?? '').trim().toLowerCase();
      const isTerminal = normalizedState === 'paid' || normalizedState === 'withdrawn';
      const effectiveAmount = parseMinorAmount(delegation.effective_amount_minor);
      const hasActiveReservation = activeReservations.length > 0;
      const authorityExpired = isDelegationAuthorityExpired(delegation, now);
      const connectionUsable = Boolean(
        connection &&
          isAlgaPayConnectionUsable(connection) &&
          !connection.capabilities?.sync?.repair_required,
      );
      const nextChangeVersion = (Number(prevCoord.pending_local_change_version ?? 0) || 0) + 1;
      const syncTx = createKnexAlgaPaySyncTx(trx, () => now);

      const hasOpenWithdraw = openCommands.some(
        (c) => c.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      );
      const hasOpenAmend = openCommands.some(
        (c) => c.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      );
      const publishCommands = openCommands.filter((c) => c.operation === 'payment_request.publish');
      const unsentPublish = publishCommands.find(
        (c) => c.status === 'pending' && c.attempt_count === 0,
      );
      const sentOrInFlightPublish = publishCommands.some(
        (c) => c.status === 'in_flight' || c.attempt_count > 0,
      );
      const isUnsentPrePublish =
        delegation.remote_request_id === null && Boolean(unsentPublish) && !sentOrInFlightPublish;

      let nextPendingAction: AlgapayDelegationPendingAction | null = null;
      let nextPendingAmount: number | null = null;
      let nextBlockedReason: string | null = null;
      let nextStatePatch: Partial<Pick<AlgapayInvoiceDelegationRow, 'state' | 'effective_amount_minor'>> =
        {};
      let followUpAction: string = 'none';

      const resumeEligibility = await readExternalRefundResumeEligibility(trx, tenant, delegation);
      const shouldResumeExternalRefund =
        resumeEligibility.needsResume &&
        !resumeEligibility.staffWithdrawn &&
        !prevCoord.repayment_hold_adjustment_id &&
        !hasActiveReservation &&
        localBalanceDue > 0 &&
        isAlgaPayCollectibleInvoice(invoice);

      if (normalizedState === 'withdrawn' && localBalanceDue > 0 && !resumeEligibility.ownClosing) {
        errorResult = actionError(
          'Verify the withdrawal and payment history in AlgaPay. Collect the remaining balance offline, record the payment on this invoice, then mark the discrepancy reconciled.',
          `${KEY_PREFIX}.withdrawnBalanceRequiresOfflinePayment`,
        );
        return;
      }

      if (shouldResumeExternalRefund) {
        nextPendingAction = 'amend_pending';
        nextPendingAmount = localBalanceDue;
        nextBlockedReason = null;
        followUpAction = 'enqueued_external_refund_resume';
      } else if (isTerminal) {
        nextPendingAction = null;
        nextPendingAmount = null;
      } else if (hasActiveReservation) {
        nextPendingAction =
          localBalanceDue <= 0
            ? 'withdraw_pending'
            : effectiveAmount !== null && localBalanceDue !== effectiveAmount
              ? 'amend_pending'
              : null;
        nextPendingAmount =
          effectiveAmount === null || localBalanceDue !== effectiveAmount ? localBalanceDue : null;
        nextBlockedReason = 'active_attempt_reservation';
      } else if (localBalanceDue <= 0) {
        // Settled locally: reconcile remote by cancelling unsent publish or queuing /withdraw.
        if (isUnsentPrePublish && unsentPublish) {
          await tenantDb(trx, tenant)
            .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
            .where({ connection_id: delegation.connection_id, command_id: unsentPublish.command_id })
            .update({
              status: 'cancelled',
              last_error_code: 'reconciled_settled_outside_algapay',
              completed_at: now,
              updated_at: now,
            } as never);
          nextStatePatch = { state: 'withdrawn', effective_amount_minor: 0 };
          nextPendingAction = null;
          nextPendingAmount = null;
          followUpAction = 'withdrawn_pre_publish';
        } else {
          if (!hasOpenWithdraw) {
            const unsentSupersededIds = openCommands
              .filter(
                (c) =>
                  (c.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND ||
                    c.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW) &&
                  c.status === 'pending' &&
                  c.attempt_count === 0,
              )
              .map((c) => c.command_id);
            if (unsentSupersededIds.length > 0) {
              await tenantDb(trx, tenant)
                .table<AlgapayCommandOutboxRow>('algapay_command_outbox')
                .where({ connection_id: delegation.connection_id })
                .whereIn('command_id', unsentSupersededIds)
                .update({
                  status: 'cancelled',
                  last_error_code: 'superseded_by_reconciliation_withdraw',
                  completed_at: now,
                  updated_at: now,
                } as never);
            }
            await syncTx.insertCommand(tenant, {
              connectionId: delegation.connection_id,
              delegationId: delegation.delegation_id,
              operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
              idempotencyKey: buildAlgaPayWithdrawIdempotencyKey(
                delegation.delegation_id,
                Number(delegation.revision ?? 0),
                nextChangeVersion,
              ),
              payload: {
                version: 1,
                invoice_id: invoiceId,
                if_match_revision: Number(delegation.revision ?? 0),
                reason: 'reconciled_settled_outside_algapay',
                requires_zero_balance: true,
                local_change_version: nextChangeVersion,
                ...(actorRef ? { initiator_reference: actorRef } : {}),
              },
              nextAttemptAt: now,
            });
          }
          nextPendingAction = 'withdraw_pending';
          nextPendingAmount = 0;
          connectionIdToDispatch = delegation.connection_id;
          followUpAction = 'enqueued_withdraw';
        }
      } else if (effectiveAmount !== null && localBalanceDue !== effectiveAmount) {
        // Positive local balance still diverges from remote effective balance.
        if (isUnsentPrePublish && unsentPublish) {
          await syncTx.updateCommand(tenant, delegation.connection_id, unsentPublish.command_id, {
            payload: { ...(unsentPublish.payload ?? {}), amount: localBalanceDue },
          });
          nextPendingAction = null;
          nextPendingAmount = localBalanceDue;
          connectionIdToDispatch = delegation.connection_id;
          followUpAction = 'amended_pre_publish';
        } else if (!authorityExpired && connectionUsable) {
          if (!hasOpenAmend && !hasOpenWithdraw) {
            await syncTx.insertCommand(tenant, {
              connectionId: delegation.connection_id,
              delegationId: delegation.delegation_id,
              operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
              idempotencyKey: buildAlgaPayAmendIdempotencyKey(
                delegation.delegation_id,
                nextChangeVersion,
                localBalanceDue,
                null,
              ),
              payload: {
                version: 1,
                invoice_id: invoiceId,
                if_match_revision: Number(delegation.revision ?? 0),
                local_change_version: nextChangeVersion,
                amount: localBalanceDue,
                expected_amount_paid: await readPostedAlgaPayAmount(trx, tenant, invoiceId),
                reason: 'reconciled_balance_adjustment',
              },
              nextAttemptAt: now,
            });
          }
          nextPendingAction = hasOpenWithdraw ? 'withdraw_pending' : 'amend_pending';
          nextPendingAmount = localBalanceDue;
          connectionIdToDispatch = delegation.connection_id;
          followUpAction = 'enqueued_amend';
        } else {
          // Authority expired or connection unavailable: retain explicit authority_update_pending
          // so staff clearly see the balance divergence instead of an invisible renewal block.
          nextPendingAction = 'authority_update_pending';
          nextPendingAmount = localBalanceDue;
          nextBlockedReason = authorityExpired ? 'authority_expired' : 'connection_unavailable';
          followUpAction = 'authority_update_pending';
        }
      } else {
        nextPendingAction = hasOpenWithdraw
          ? 'withdraw_pending'
          : hasOpenAmend
            ? 'amend_pending'
            : null;
        nextPendingAmount = null;
      }

      const nextCoord: AlgapayDelegationCoordinationStateJson = {
        ...prevCoord,
        reconciliation_required: false,
        blocked_reason: nextBlockedReason,
        pending_action: nextPendingAction,
        pending_local_change_version: nextChangeVersion,
        outside_settlement_mismatches: reconciledMismatches,
        last_reconciled_at: nowIso,
        last_local_mutation_kind: sanitizeSyncErrorCode('reconciliation_acknowledged'),
        last_local_mutation_at: nowIso,
      };

      const staleHostedLink =
        nextPendingAction !== null ||
        nextStatePatch.state === 'withdrawn' ||
        (effectiveAmount !== null && localBalanceDue !== effectiveAmount);
      await syncTx.updateDelegationReconciliation(
        tenant,
        delegation.connection_id,
        delegation.delegation_id,
        {
          ...nextStatePatch,
          ...(staleHostedLink ? { hosted_url: null } : {}),
          pending_amount_minor: nextPendingAmount,
          coordination_state: nextCoord,
        },
      );

      if (shouldResumeExternalRefund) {
        const resume = await queueExternalRefundResumeInTx(
          trx,
          tenant,
          invoiceId,
          user.user_id,
          now,
          { fromAcknowledgement: true },
        );
        if (resume.queued && resume.connectionId) {
          connectionIdToDispatch = resume.connectionId;
        }
      }

      await auditLog(trx, {
        tenant,
        userId: user.user_id,
        operation: 'UPDATE',
        tableName: 'algapay_invoice_delegations',
        recordId: delegation.delegation_id,
        changedData: {
          reconciliation_required: false,
          pending_action: nextPendingAction,
          pending_amount_minor: nextPendingAmount,
        },
        details: {
          action: 'algapay.delegation_reconciled',
          invoice_id: invoiceId,
          invoice_number: invoice.invoice_number ?? null,
          had_reconciliation_required: prevCoord.reconciliation_required ?? false,
          had_unresolved_mismatches: hasUnresolvedOutsideSettlementMismatch(prevCoord),
          follow_up_action: followUpAction,
          resolution_note: sanitizedNote,
        },
      });
    });

    if (errorResult) return errorResult;

    if (connectionIdToDispatch) {
      await bestEffortDispatch(tenant, connectionIdToDispatch);
    }

    const summary = await loadDelegationSummary(knex, tenant, invoiceId, user);
    if (!summary) {
      return actionError('AlgaPay delegation could not be loaded.', `${KEY_PREFIX}.loadFailed`);
    }
    return { summary };
  },
);
