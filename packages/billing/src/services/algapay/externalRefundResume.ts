import type { Knex } from 'knex';
import { z } from 'zod';
import {
  AlgaPayConflictError, CreatePaymentRequestRequestSchema, PaymentRequestSchema,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  algapayTables,
  type AlgapayCommandOutboxRow,
  type AlgapayDelegationCoordinationStateJson,
  type AlgapayInvoiceDelegationRow,
  type AlgapayReconciliationDiscrepancyRow,
} from '@alga-psa/db';
import { hasDirectCheckoutExposure, hasUnresolvedDirectCollection } from '../directCollectionState';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  buildAlgaPayWithdrawIdempotencyKey,
  deriveAlgaPayInitiatorRef,
  hasUnresolvedOutsideSettlementMismatch,
  normalizeCoordinationState,
} from './delegationMutationGuard';
import {
  EXTERNAL_REFUND_CONFLICT_KIND,
  hasAlgaPayExternalRefundHold,
  isExternalRefundDedupeKey,
} from './externalRefundHold';
import {
  hasOpenAlgaPayCollectionMutation,
  isAlgaPayPaymentPending,
} from './hostedLinkResolver';
import {
  deriveAlgaPayCustomerRef,
  deriveAlgaPayInvoiceExternalRef,
  isAlgaPayCollectibleInvoice,
  isAlgaPaySettlementEligibleInvoice,
  isValidAlgaPayHostedUrl,
} from './publishPolicy';
import { hasUnresolvedRepaymentRefund, readRepaymentReleaseBlock } from './repaymentRefundState';
import {
  buildManualReplacementRequestBody,
  executePaymentRequestReplacement,
  linkFingerprint,
  matchesReplacementReferences,
  replacementWithdrawalSchema,
  type ReplacementReferences,
} from './requestReplacementCore';
import { sanitizeSyncDetail } from './syncPolicy';
import type { AlgaPayCommandExecutionResult, AlgaPayCommandHandler } from './syncRegistryCore';
import { createKnexAlgaPaySyncTx, type AlgaPayLiveInvoiceState, type AlgaPaySyncTx } from './syncStore';

export const ALGAPAY_EXTERNAL_REFUND_RESUME = 'payment_request.resume_after_external_refund';

const DEFER_DELAY_MS = 60_000;
const REVISION_CONFLICT_DELAY_MS = 5_000;

export const EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED = 'external_refund_resume_reconciliation_required';
export const EXTERNAL_REFUND_REPLACEMENT_REJECTED = 'external_refund_replacement_rejected';

const EXTERNAL_REFUND_RESUME_ERROR_CODES = {
  reconciliationRequired: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED,
  activeAttempt: 'unattached_external_refund_active_attempt',
  withdrawalReason: 'external_refund_resume_superseded',
  rejected: EXTERNAL_REFUND_REPLACEMENT_REJECTED,
} as const;

export function externalRefundResumeKey(
  delegationId: string,
  lastResolvedDiscrepancyId: string,
  previousCommandId?: string,
): string {
  return previousCommandId
    ? `external-refund-resume:${delegationId}:after:${previousCommandId}`
    : `external-refund-resume:${delegationId}:${lastResolvedDiscrepancyId}`;
}

const externalRefundResumePayloadSchema = z.object({
  invoice_id: z.string().uuid(),
  actor_user_id: z.string().uuid(),
  last_resolved_discrepancy_id: z.string().uuid(),
  covered_discrepancy_ids: z.array(z.string().uuid()).min(1),
  previous_command_id: z.string().uuid().optional(),
  closing_previous_request_id: z.string().min(1).optional(),
  min_next_revision: z.number().int().positive().optional(),
  previous_request_id: z.string().min(1).optional(),
  previous_request_revision: z.number().int().positive().optional(),
  previous_amount_paid: z.number().int().nonnegative().optional(),
  body: CreatePaymentRequestRequestSchema.optional(),
  previous_link_fingerprint: z.string().optional(),
  issuance_resolution: z.enum(['rejected', 'withdrawn']).optional(),
  withdrawal: replacementWithdrawalSchema.optional(),
});

type ExternalRefundResumePayload = z.infer<typeof externalRefundResumePayloadSchema>;

export interface PostedRequestAmounts {
  grossPaidMinor: number;
  netOfRefundsMinor: number;
}

/**
 * Verifies AlgaPay's reported `amount_paid` against locally posted AlgaPay
 * transactions for that payment request — accepting either gross payments
 * (emulator behavior where refunds leave `amount_paid` unchanged) or payments
 * net of refunds.
 */
export function matchesPostedRequestAmountPaid(
  remoteAmountPaid: number,
  posted: PostedRequestAmounts,
): boolean {
  return remoteAmountPaid === posted.grossPaidMinor || remoteAmountPaid === posted.netOfRefundsMinor;
}

export async function readPostedAlgaPayRequestAmounts(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  delegationId: string,
  requestId: string,
  hasRetiredRequests = false,
): Promise<PostedRequestAmounts> {
  const rows = await algapayTables(conn, tenant)
    .transactionIdentities()
    .where({ connection_id: connectionId, delegation_id: delegationId })
    .whereNotNull('applied_at')
    .whereIn('transaction_kind', ['payment', 'refund']);

  const payments = rows.filter(row => {
    if (row.transaction_kind !== 'payment') return false;
    const rowRequestId = typeof row.metadata?.request_id === 'string' ? row.metadata.request_id : null;
    if (rowRequestId) return rowRequestId === requestId;
    return !hasRetiredRequests;
  });
  const paymentTxnIds = new Set(payments.map(row => row.transaction_id));
  const grossPaidMinor = payments.reduce((sum, row) => sum + Number(row.amount_minor ?? 0), 0);

  const refundedMinor = rows.reduce((sum, row) => {
    if (row.transaction_kind !== 'refund') return sum;
    const rowRequestId = typeof row.metadata?.request_id === 'string' ? row.metadata.request_id : null;
    const matchesRequest = rowRequestId
      ? rowRequestId === requestId
      : Boolean(row.original_transaction_id && paymentTxnIds.has(row.original_transaction_id));
    return matchesRequest ? sum + Number(row.amount_minor ?? 0) : sum;
  }, 0);

  return {
    grossPaidMinor,
    netOfRefundsMinor: Math.max(0, grossPaidMinor - refundedMinor),
  };
}

export function isStaffResolvedExternalRefund(
  row: Pick<AlgapayReconciliationDiscrepancyRow, 'status' | 'resolved_by' | 'history'>,
): boolean {
  if (row.status !== 'resolved') return false;
  const history = Array.isArray(row.history) ? row.history : [];
  if (history.some(entry => entry && typeof entry === 'object' &&
      (entry as { action?: unknown }).action === 'matched_refund_command')) {
    return false;
  }
  return Boolean(row.resolved_by) ||
    history.some(entry => entry && typeof entry === 'object' &&
      (entry as { action?: unknown }).action === 'staff_resolved');
}

function readCoveredDiscrepancyIdsFromCommand(row: AlgapayCommandOutboxRow): string[] {
  const raw = row.payload?.covered_discrepancy_ids;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === 'string');
}

async function isDelegationStaffWithdrawn(
  trx: Knex | Knex.Transaction,
  tenant: string,
  delegation: Pick<AlgapayInvoiceDelegationRow, 'connection_id' | 'delegation_id' | 'remote_request_id' | 'state' | 'coordination_state'>,
  ownClosing: boolean,
): Promise<boolean> {
  const coord = normalizeCoordinationState(delegation.coordination_state);
  if (coord.last_local_mutation_kind === 'staff_withdraw') return true;
  if (String(delegation.state ?? '').trim().toLowerCase() === 'withdrawn' && !ownClosing) return true;
  const minRev = coord.repayment_manual_request_revision ?? 0;
  const withdrawals = await algapayTables(trx, tenant)
    .commandOutbox()
    .where({
      connection_id: delegation.connection_id,
      delegation_id: delegation.delegation_id,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      status: 'succeeded',
    });
  return withdrawals.some(cmd =>
    cmd.payload?.requires_zero_balance === false &&
    cmd.payload?.reason !== 'repayment_collection_hold' &&
    Number(cmd.payload?.if_match_revision ?? 0) >= minRev,
  );
}

async function listExternalRefundDiscrepancies(
  trx: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<AlgapayReconciliationDiscrepancyRow[]> {
  return algapayTables(trx, tenant)
    .reconciliationDiscrepancies()
    .where({ invoice_id: invoiceId, conflict_kind: EXTERNAL_REFUND_CONFLICT_KIND })
    .where('dedupe_key', 'like', 'external_refund:%')
    .orderBy('resolved_at', 'asc')
    .orderBy('discrepancy_id', 'asc');
}

async function listResumeCommands(
  trx: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  delegationId: string,
): Promise<AlgapayCommandOutboxRow[]> {
  return algapayTables(trx, tenant)
    .commandOutbox()
    .where({
      connection_id: connectionId,
      delegation_id: delegationId,
      operation: ALGAPAY_EXTERNAL_REFUND_RESUME,
    })
    .orderBy('created_at', 'asc')
    .orderBy('command_id', 'asc');
}

function collectResumedDiscrepancyIds(
  commands: readonly AlgapayCommandOutboxRow[],
  delegation: Pick<AlgapayInvoiceDelegationRow, 'coordination_state'>,
): Set<string> {
  const resumed = new Set<string>();
  const activeCommandId = delegation.coordination_state?.external_refund_resume_command_id;
  for (const cmd of commands) {
    if (cmd.status === 'succeeded' || (activeCommandId && cmd.command_id === activeCommandId)) {
      for (const id of readCoveredDiscrepancyIdsFromCommand(cmd)) {
        resumed.add(id);
      }
    }
  }
  return resumed;
}

/**
 * Inspects whether a delegation has a staff-released external refund that has
 * not yet been resumed (including parked resume commands and invoices released
 * prior to automatic resume), and whether the request was deliberately withdrawn
 * by staff. Used by `acknowledgeAlgaPayDelegationReconciliationAction`.
 */
export async function readExternalRefundResumeEligibility(
  trx: Knex | Knex.Transaction,
  tenant: string,
  delegation: Pick<
    AlgapayInvoiceDelegationRow,
    'connection_id' | 'delegation_id' | 'invoice_id' | 'remote_request_id' | 'state' | 'coordination_state'
  >,
): Promise<{ needsResume: boolean; staffWithdrawn: boolean; ownClosing: boolean }> {
  const [discrepancies, commands] = await Promise.all([
    listExternalRefundDiscrepancies(trx, tenant, delegation.invoice_id),
    listResumeCommands(trx, tenant, delegation.connection_id, delegation.delegation_id),
  ]);
  const ownClosing = Boolean(
    delegation.remote_request_id &&
    commands.some(cmd => cmd.payload?.closing_previous_request_id === delegation.remote_request_id),
  );
  const staffWithdrawn = await isDelegationStaffWithdrawn(trx, tenant, delegation, ownClosing);
  if (discrepancies.some(row => row.status !== 'resolved')) {
    return { needsResume: false, staffWithdrawn, ownClosing };
  }
  const staffResolved = discrepancies.filter(isStaffResolvedExternalRefund);
  if (staffResolved.length === 0) {
    return { needsResume: false, staffWithdrawn, ownClosing };
  }
  const resumedIds = collectResumedDiscrepancyIds(commands, delegation);
  const hasUncovered = staffResolved.some(row => !resumedIds.has(row.discrepancy_id));
  const hasActiveOrUnresolvedBody = commands.some(cmd =>
    cmd.status === 'pending' ||
    cmd.status === 'in_flight' ||
    ((cmd.status === 'failed' || cmd.status === 'cancelled') && Boolean(cmd.payload?.body) && !cmd.payload?.issuance_resolution),
  );
  return {
    needsResume: (hasUncovered || hasActiveOrUnresolvedBody) && !staffWithdrawn,
    staffWithdrawn,
    ownClosing,
  };
}

export interface QueueExternalRefundResumeOptions {
  /** Allow recovering a parked command or an invoice released before this feature shipped. */
  fromAcknowledgement?: boolean;
  /** Discrepancy ID just resolved by finance. */
  lastResolvedDiscrepancyId?: string;
  /** Previous command ID when queueing a successor after a mid-POST balance change or recovery. */
  previousCommandId?: string;
  /** Explicit covered discrepancy IDs carried forward to a successor command. */
  coveredDiscrepancyIds?: readonly string[];
  /** Carry forward closing intent when a predecessor already withdrew the previous request. */
  closingPreviousRequestId?: string;
  /** Carry forward a minimum next revision when an unattached request was withdrawn. */
  minNextRevision?: number;
}

export interface QueueExternalRefundResumeResult {
  queued: boolean;
  commandId?: string;
  connectionId?: string;
  reason?: string;
}

function isLiveNonTerminalDelegation(
  delegation: Pick<AlgapayInvoiceDelegationRow, 'remote_request_id' | 'state'>,
): boolean {
  if (!delegation.remote_request_id) return false;
  const normalizedState = String(delegation.state ?? '').trim().toLowerCase();
  return normalizedState !== 'paid' && normalizedState !== 'withdrawn';
}

async function enqueueZeroBalanceWithdrawInTx(
  trx: Knex.Transaction,
  tx: AlgaPaySyncTx,
  tenant: string,
  invoiceId: string,
  delegation: AlgapayInvoiceDelegationRow,
  actorId: string,
  now: Date,
  reason = 'external_refund_credited_to_zero',
): Promise<QueueExternalRefundResumeResult> {
  const openCommands = await algapayTables(trx, tenant)
    .commandOutbox()
    .where({
      connection_id: delegation.connection_id,
      delegation_id: delegation.delegation_id,
    })
    .whereIn('status', ['pending', 'in_flight'])
    .orderBy('created_at', 'asc');

  const existingWithdraw = openCommands.find(
    cmd => cmd.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  );
  if (existingWithdraw) {
    return {
      queued: true,
      commandId: existingWithdraw.command_id,
      connectionId: delegation.connection_id,
    };
  }

  await tx.invalidateInvoiceCapApprovals?.(
    tenant,
    delegation.connection_id,
    delegation.delegation_id,
    'invoice_external_refund_zero_balance',
  );

  const unsentSupersededIds = openCommands
    .filter(
      cmd =>
        (cmd.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND ||
          cmd.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW) &&
        cmd.status === 'pending' &&
        cmd.attempt_count === 0,
    )
    .map(cmd => cmd.command_id);
  if (unsentSupersededIds.length > 0) {
    await algapayTables(trx, tenant)
      .commandOutbox()
      .where({ connection_id: delegation.connection_id })
      .whereIn('command_id', unsentSupersededIds)
      .update({
        status: 'cancelled',
        last_error_code: 'superseded_by_withdrawal',
        completed_at: now,
        updated_at: now,
      } as never);
  }

  const prevCoord = normalizeCoordinationState(delegation.coordination_state);
  const nextChangeVersion = (Number(prevCoord.pending_local_change_version ?? 0) || 0) + 1;
  const revision = Number(delegation.revision ?? 0);
  const initiatorRef = deriveAlgaPayInitiatorRef(actorId);
  const idempotencyKey = buildAlgaPayWithdrawIdempotencyKey(
    delegation.delegation_id,
    revision,
    nextChangeVersion,
  );

  const { command } = await tx.insertCommand(tenant, {
    connectionId: delegation.connection_id,
    delegationId: delegation.delegation_id,
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
    idempotencyKey,
    payload: {
      version: 1,
      invoice_id: invoiceId,
      if_match_revision: revision,
      local_change_version: nextChangeVersion,
      requires_zero_balance: true,
      reason: sanitizeSyncDetail(reason, 500) || 'external_refund_credited_to_zero',
      ...(initiatorRef ? { initiator_reference: initiatorRef } : {}),
    },
    nextAttemptAt: now,
  });

  const queued = command.status === 'pending' || command.status === 'in_flight';
  if (queued) {
    await tx.updateDelegationReconciliation(tenant, delegation.connection_id, delegation.delegation_id, {
      pending_amount_minor: 0,
      hosted_url: null,
      coordination_state: {
        ...prevCoord,
        pending_action: 'withdraw_pending',
        pending_local_change_version: nextChangeVersion,
        blocked_reason: null,
      },
    });
  }

  return {
    queued,
    commandId: command.command_id,
    connectionId: delegation.connection_id,
  };
}

/**
 * Durably queues `payment_request.resume_after_external_refund` inside the
 * caller's transaction when the last open `external_refund:*` hold has been
 * released and the invoice still has a collectible balance due, or queues
 * `payment_request.withdraw` when the invoice was credited to zero while a
 * live (non-terminal) remote payment request remains open.
 *
 * Never freezes a positive balance at enqueue time; the handler reads live
 * `balance_due` under lock and freezes it only when persisting `body`.
 */
export async function queueExternalRefundResumeInTx(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  actorId: string,
  now: Date = new Date(),
  options: QueueExternalRefundResumeOptions = {},
): Promise<QueueExternalRefundResumeResult> {
  const tx = createKnexAlgaPaySyncTx(trx, () => now);
  const invoice = await tx.getLiveInvoiceState(tenant, invoiceId);
  if (!invoice) return { queued: false, reason: 'invoice_not_found' };
  if (!isAlgaPaySettlementEligibleInvoice(invoice)) {
    return { queued: false, reason: 'invoice_not_collectible' };
  }
  if (!Number.isSafeInteger(invoice.balance_due)) {
    return { queued: false, reason: 'nothing_due' };
  }
  const zeroBalance = invoice.balance_due <= 0;
  if (!zeroBalance && !isAlgaPayCollectibleInvoice(invoice)) {
    return { queued: false, reason: 'invoice_not_collectible' };
  }
  if (invoice.external_refund_hold || await hasAlgaPayExternalRefundHold(trx, tenant, invoiceId)) {
    return { queued: false, reason: 'external_refund_hold_open' };
  }

  const delegation = await tx.findDelegationByInvoiceId(tenant, invoiceId);
  if (!delegation) return { queued: false, reason: zeroBalance ? 'nothing_due' : 'no_delegation' };
  if (!delegation.remote_request_id) {
    return { queued: false, reason: zeroBalance ? 'nothing_due' : 'no_remote_request' };
  }

  const coord = normalizeCoordinationState(delegation.coordination_state);
  if (coord.repayment_hold_adjustment_id) {
    return { queued: false, reason: 'repayment_hold_active' };
  }
  if (await hasUnresolvedRepaymentRefund(trx, tenant, invoiceId) ||
      await readRepaymentReleaseBlock(trx, tenant, delegation.connection_id, delegation.delegation_id)) {
    return { queued: false, reason: 'repayment_in_progress' };
  }

  const [discrepancies, existingCommands] = await Promise.all([
    listExternalRefundDiscrepancies(trx, tenant, invoiceId),
    listResumeCommands(trx, tenant, delegation.connection_id, delegation.delegation_id),
  ]);

  if (discrepancies.some(row => row.status !== 'resolved')) {
    return { queued: false, reason: 'external_refund_hold_open' };
  }

  if (zeroBalance) {
    if (!isLiveNonTerminalDelegation(delegation)) {
      return { queued: false, reason: 'nothing_due' };
    }
    const resumedIds = collectResumedDiscrepancyIds(existingCommands, delegation);
    const staffResolved = discrepancies.filter(isStaffResolvedExternalRefund);
    const uncovered = staffResolved.filter(row => !resumedIds.has(row.discrepancy_id));
    const coveredIds = options.coveredDiscrepancyIds?.length
      ? [...new Set(options.coveredDiscrepancyIds)]
      : uncovered.map(row => row.discrepancy_id);
    const lastResolvedDiscrepancyId = options.lastResolvedDiscrepancyId ??
      (uncovered.length > 0 ? uncovered[uncovered.length - 1].discrepancy_id : undefined);
    if (!lastResolvedDiscrepancyId || coveredIds.length === 0) {
      return { queued: false, reason: 'no_unresumed_external_refund' };
    }
    return enqueueZeroBalanceWithdrawInTx(
      trx,
      tx,
      tenant,
      invoiceId,
      delegation,
      actorId,
      now,
    );
  }

  const activeCommand = existingCommands.find(cmd =>
    (cmd.status === 'pending' || cmd.status === 'in_flight') &&
    cmd.command_id !== options.previousCommandId,
  );
  if (activeCommand) {
    return { queued: true, commandId: activeCommand.command_id, connectionId: delegation.connection_id };
  }

  const unresolvedBodyCommand = existingCommands.find(cmd =>
    cmd.command_id !== options.previousCommandId &&
    (cmd.status === 'failed' || cmd.status === 'cancelled') &&
    Boolean(cmd.payload?.body) &&
    !cmd.payload?.issuance_resolution,
  );
  if (unresolvedBodyCommand) {
    if (options.fromAcknowledgement) {
      // Resume under the original idempotency key and saved body so a possible
      // prior POST can never be duplicated under a second key.
      const resumed = await tx.updateCommand(tenant, delegation.connection_id, unresolvedBodyCommand.command_id, {
        status: 'pending',
        next_attempt_at: now,
        last_error_code: null,
        completed_at: null,
      });
      return resumed.status === 'pending'
        ? { queued: true, commandId: resumed.command_id, connectionId: delegation.connection_id }
        : { queued: false, reason: 'unresolved_prior_command' };
    }
    return { queued: false, reason: 'unresolved_prior_command' };
  }

  const resumedIds = collectResumedDiscrepancyIds(existingCommands, delegation);
  const staffResolved = discrepancies.filter(isStaffResolvedExternalRefund);
  const uncovered = staffResolved.filter(row => !resumedIds.has(row.discrepancy_id));
  const coveredIds = options.coveredDiscrepancyIds?.length
    ? [...new Set(options.coveredDiscrepancyIds)]
    : uncovered.map(row => row.discrepancy_id);

  const lastResolvedDiscrepancyId = options.lastResolvedDiscrepancyId ??
    (uncovered.length > 0 ? uncovered[uncovered.length - 1].discrepancy_id : undefined);

  if (!lastResolvedDiscrepancyId || coveredIds.length === 0) {
    return { queued: false, reason: 'no_unresumed_external_refund' };
  }

  let previousCommandId = options.previousCommandId;
  let closingPreviousRequestId = options.closingPreviousRequestId;
  let minNextRevision = options.minNextRevision;

  if (!previousCommandId && options.fromAcknowledgement) {
    const priorIds = new Set(existingCommands.map(cmd => cmd.payload?.previous_command_id));
    const latestTerminal = [...existingCommands].reverse().find(cmd =>
      !priorIds.has(cmd.command_id) &&
      (cmd.status === 'failed' || cmd.status === 'cancelled') &&
      (cmd.payload?.last_resolved_discrepancy_id === lastResolvedDiscrepancyId ||
        readCoveredDiscrepancyIdsFromCommand(cmd).some(id => coveredIds.includes(id))),
    );
    if (latestTerminal) {
      previousCommandId = latestTerminal.command_id;
      if (!closingPreviousRequestId &&
          typeof latestTerminal.payload?.closing_previous_request_id === 'string' &&
          latestTerminal.payload.closing_previous_request_id === delegation.remote_request_id) {
        closingPreviousRequestId = latestTerminal.payload.closing_previous_request_id;
      }
      if (!minNextRevision && typeof latestTerminal.payload?.min_next_revision === 'number') {
        minNextRevision = latestTerminal.payload.min_next_revision;
      }
    }
  }

  const idempotencyKey = externalRefundResumeKey(
    delegation.delegation_id,
    lastResolvedDiscrepancyId,
    previousCommandId,
  );
  const { command } = await tx.insertCommand(tenant, {
    connectionId: delegation.connection_id,
    delegationId: delegation.delegation_id,
    operation: ALGAPAY_EXTERNAL_REFUND_RESUME,
    idempotencyKey,
    payload: {
      invoice_id: invoiceId,
      actor_user_id: actorId,
      last_resolved_discrepancy_id: lastResolvedDiscrepancyId,
      covered_discrepancy_ids: coveredIds,
      ...(previousCommandId ? { previous_command_id: previousCommandId } : {}),
      ...(closingPreviousRequestId ? { closing_previous_request_id: closingPreviousRequestId } : {}),
      ...(minNextRevision ? { min_next_revision: minNextRevision } : {}),
    },
    nextAttemptAt: now,
  });

  return {
    queued: command.status === 'pending' || command.status === 'in_flight',
    commandId: command.command_id,
    connectionId: delegation.connection_id,
  };
}

type LockedCheckResult =
  | { status: 'cancel'; errorCode: 'nothing_due' }
  | { status: 'defer'; errorCode: string; delayMs: number }
  | { status: 'park'; errorCode: string }
  | {
      status: 'ok';
      invoice: AlgaPayLiveInvoiceState;
      delegation: AlgapayInvoiceDelegationRow;
      coord: AlgapayDelegationCoordinationStateJson;
      balance: number;
      currency: string;
      references: ReplacementReferences;
      posted: PostedRequestAmounts;
      ownClosing: boolean;
    };

export function createAlgaPayExternalRefundResumeHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_EXTERNAL_REFUND_RESUME,
    category: 'mutation',
    requiredGrant: ['payment_requests:read', 'payment_requests:write'],
    requiresUsableAuthority: false,
    requiresSyncedState: true,
    execute: async ctx => {
      const parsed = externalRefundResumePayloadSchema.safeParse(ctx.command.payload);
      const delegationId = ctx.command.delegation_id;
      if (
        !parsed.success ||
        !delegationId ||
        ctx.command.idempotency_key !== externalRefundResumeKey(
          delegationId,
          parsed.data.last_resolved_discrepancy_id,
          parsed.data.previous_command_id,
        )
      ) {
        return { outcome: 'park', errorCode: 'invalid_external_refund_resume' };
      }

      const payload = parsed.data;
      if (payload.issuance_resolution === 'rejected') {
        return { outcome: 'park', errorCode: EXTERNAL_REFUND_REPLACEMENT_REJECTED };
      }
      if (payload.issuance_resolution === 'withdrawn') {
        return payload.withdrawal?.queue_successor
          ? { outcome: 'cancelled', errorCode: 'balance_changed_during_post' }
          : { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
      }

      const latest = await ctx.store.findDelegationById(ctx.tenant, delegationId);
      if (latest?.coordination_state?.external_refund_resume_command_id === ctx.command.command_id) {
        return { outcome: 'succeeded' };
      }

      // Flag off before `body` is saved: defer until turned back on.
      // Once `body` is saved, finish so no orphan remote request is left behind.
      if (!payload.body && ctx.collectionEnabled === false) {
        return { outcome: 'defer', errorCode: 'collection_disabled', delayMs: DEFER_DELAY_MS };
      }

      const evaluateLocked = async (
        tx: AlgaPaySyncTx,
        opts: { closingPreviousRequestId?: string; expectedPreviousRequestId?: string } = {},
      ): Promise<LockedCheckResult> => {
        const invoice = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
        const delegation = await tx.findDelegationById(ctx.tenant, delegationId);
        if (
          !invoice ||
          !delegation ||
          delegation.connection_id !== ctx.connectionId ||
          delegation.invoice_id !== invoice.invoice_id ||
          !tx.knexTx ||
          !ctx.referenceConfig
        ) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        if (!isAlgaPaySettlementEligibleInvoice(invoice) || !Number.isSafeInteger(invoice.balance_due)) {
          return { status: 'cancel', errorCode: 'nothing_due' };
        }
        const zeroBalance = invoice.balance_due <= 0;
        if (!zeroBalance && !isAlgaPayCollectibleInvoice(invoice)) {
          return { status: 'cancel', errorCode: 'nothing_due' };
        }

        const coord = normalizeCoordinationState(delegation.coordination_state);
        const trx = tx.knexTx;

        // Repayment flow owns the request whenever a repayment hold, refund, or release is active.
        if (
          coord.repayment_hold_adjustment_id ||
          await hasUnresolvedRepaymentRefund(trx, ctx.tenant, invoice.invoice_id) ||
          await readRepaymentReleaseBlock(trx, ctx.tenant, ctx.connectionId, delegationId)
        ) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        // Another outside-refund hold opened after queueing defers until finance releases it.
        if (invoice.external_refund_hold || await hasAlgaPayExternalRefundHold(trx, ctx.tenant, invoice.invoice_id)) {
          return { status: 'defer', errorCode: 'external_refund_held', delayMs: DEFER_DELAY_MS };
        }

        if (zeroBalance) {
          if (isLiveNonTerminalDelegation(delegation)) {
            await enqueueZeroBalanceWithdrawInTx(
              trx,
              tx,
              ctx.tenant,
              invoice.invoice_id,
              delegation,
              payload.actor_user_id,
              ctx.clock(),
            );
          }
          return { status: 'cancel', errorCode: 'nothing_due' };
        }

        const tables = algapayTables(trx, ctx.tenant);
        const key = { connection_id: ctx.connectionId, delegation_id: delegationId };
        const closingRequestId = opts.closingPreviousRequestId ?? payload.closing_previous_request_id;
        const ownClosing = Boolean(closingRequestId && closingRequestId === delegation.remote_request_id);

        if (
          coord.active_dispute ||
          hasUnresolvedOutsideSettlementMismatch(coord) ||
          await tables.disputes().where({ ...key, status: 'opened' }).first('dispute_id')
        ) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        // Any remaining open discrepancy (not an external_refund:* hold, checked above) parks.
        const openDiscrepancies = await tables
          .reconciliationDiscrepancies()
          .where({ connection_id: ctx.connectionId, status: 'open' })
          .andWhere(qb => qb.where({ delegation_id: delegationId }).orWhere({ invoice_id: invoice.invoice_id }))
          .select('discrepancy_id', 'dedupe_key');
        if (openDiscrepancies.some(row => !isExternalRefundDedupeKey(row.dedupe_key))) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        // Never undo a deliberate staff withdrawal or an unexpected external withdrawal.
        if (await isDelegationStaffWithdrawn(trx, ctx.tenant, delegation, ownClosing)) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        // Continue through `reconciliation_required` only for `remote_already_settled`,
        // or `withdrawn_with_local_balance` caused by this command's own saved withdrawal —
        // and never when a `dispute_lost` or `payment_return` exists on the delegation
        // (because a status read can overwrite an earlier blocked_reason).
        if (coord.reconciliation_required) {
          const hasReturnOrLostDispute =
            coord.last_dispute_outcome === 'lost' ||
            Boolean(
              await tables
                .transactionIdentities()
                .where(key)
                .whereIn('transaction_kind', ['dispute_lost', 'payment_return'])
                .whereNotNull('applied_at')
                .first('transaction_id'),
            );
          const allowedReason =
            !hasReturnOrLostDispute &&
            (coord.blocked_reason === 'remote_already_settled' ||
              (coord.blocked_reason === 'withdrawn_with_local_balance' && ownClosing));
          if (!allowedReason) {
            return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
          }
        }

        // Never issue a second way to pay while an attempt, pending ACH, direct checkout,
        // or open collection mutation is in progress.
        if ((await tx.listActiveAttemptReservationsByDelegation(ctx.tenant, ctx.connectionId, delegationId)).length > 0) {
          return { status: 'defer', errorCode: 'active_attempt_reservation', delayMs: DEFER_DELAY_MS };
        }
        if (
          isAlgaPayPaymentPending(delegation) ||
          await tables.transactionIdentities().where({ ...key, transaction_kind: 'payment_processing' }).first('transaction_id')
        ) {
          return { status: 'defer', errorCode: 'payment_pending', delayMs: DEFER_DELAY_MS };
        }
        if (
          await hasUnresolvedDirectCollection(trx, ctx.tenant, invoice.invoice_id, { includeReplaced: true }) ||
          await hasDirectCheckoutExposure(trx, ctx.tenant, invoice.invoice_id)
        ) {
          return { status: 'defer', errorCode: 'direct_collection_pending', delayMs: DEFER_DELAY_MS };
        }
        if (await hasOpenAlgaPayCollectionMutation(trx, ctx.tenant, delegation)) {
          return { status: 'defer', errorCode: 'open_collection_mutation', delayMs: DEFER_DELAY_MS };
        }

        if (!delegation.remote_request_id || !invoice.client_id || !invoice.currency_code) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }
        if (closingRequestId && delegation.remote_request_id !== closingRequestId) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }
        if (opts.expectedPreviousRequestId && delegation.remote_request_id !== opts.expectedPreviousRequestId) {
          return { status: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        const currency = invoice.currency_code.trim().toUpperCase();
        const references: ReplacementReferences = {
          external_reference: deriveAlgaPayInvoiceExternalRef(ctx.referenceConfig, ctx.tenant, invoice.invoice_id),
          customer_reference: deriveAlgaPayCustomerRef(ctx.referenceConfig, ctx.tenant, {
            billingProfileId: invoice.billing_profile_id,
            clientId: invoice.client_id,
          }),
        };
        const hasRetired = Boolean(coord.repayment_retired_request_ids?.length);
        const posted = await readPostedAlgaPayRequestAmounts(
          trx,
          ctx.tenant,
          ctx.connectionId,
          delegationId,
          delegation.remote_request_id,
          hasRetired,
        );

        return {
          status: 'ok',
          invoice,
          delegation,
          coord,
          balance: invoice.balance_due,
          currency,
          references,
          posted,
          ownClosing,
        };
      };

      let prepared: ExternalRefundResumePayload = payload;
      let firstPost = false;
      let references: ReplacementReferences;

      if (prepared.body) {
        // Derive references from the invoice even when recovering after a saved body.
        const derived = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
          if (!ctx.referenceConfig) return null;
          const invoice = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
          const delegation = await tx.findDelegationById(ctx.tenant, delegationId);
          if (!invoice?.client_id || !delegation || delegation.connection_id !== ctx.connectionId ||
              delegation.invoice_id !== invoice.invoice_id) {
            return null;
          }
          return {
            external_reference: deriveAlgaPayInvoiceExternalRef(ctx.referenceConfig, ctx.tenant, invoice.invoice_id),
            customer_reference: deriveAlgaPayCustomerRef(ctx.referenceConfig, ctx.tenant, {
              billingProfileId: invoice.billing_profile_id,
              clientId: invoice.client_id,
            }),
          };
        });
        if (!derived || !matchesReplacementReferences(prepared.body, derived)) {
          return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }
        references = derived;
      } else {
        const locked = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, tx => evaluateLocked(tx));
        if (locked.status === 'cancel') return { outcome: 'cancelled', errorCode: locked.errorCode };
        if (locked.status === 'defer') return { outcome: 'defer', errorCode: locked.errorCode, delayMs: locked.delayMs };
        if (locked.status === 'park') return { outcome: 'park', errorCode: locked.errorCode };
        references = locked.references;

        const currentRequestId = locked.delegation.remote_request_id!;
        const remote = await ctx.client.getPaymentRequest(currentRequestId);
        if (
          remote.request_id !== currentRequestId ||
          !matchesReplacementReferences(remote, locked.references) ||
          remote.currency !== locked.currency ||
          !matchesPostedRequestAmountPaid(remote.amount_paid, locked.posted)
        ) {
          return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        }

        if (remote.active_attempt_id || remote.state === 'collection_pending') {
          return { outcome: 'defer', errorCode: 'active_collection_attempt', delayMs: DEFER_DELAY_MS };
        }

        // Step 3: If AlgaPay already shows the request live, unexpired, idle, and
        // for the exact live balance, adopt it with zero POST.
        const isAdoptable =
          (remote.state === 'open' || remote.state === 'partially_paid') &&
          !remote.active_attempt_id &&
          Date.parse(remote.collection.authority_until) > ctx.clock().getTime() &&
          remote.amount_remaining === locked.balance &&
          remote.revision >= locked.delegation.revision &&
          isValidAlgaPayHostedUrl(remote.hosted_url);

        if (isAdoptable) {
          const adopted = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
            const rechecked = await evaluateLocked(tx, { expectedPreviousRequestId: remote.request_id });
            if (rechecked.status !== 'ok') return rechecked;
            if (rechecked.balance !== remote.amount_remaining) {
              return { status: 'defer' as const, errorCode: 'balance_changed_before_adopt', delayMs: 0 };
            }
            const nowIso = ctx.clock().toISOString();
            await tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegationId, {
              remote_request_id: remote.request_id,
              revision: remote.revision,
              hosted_url: remote.hosted_url,
              state: remote.state,
              writer_generation: ctx.route.writerGeneration,
              authority_expires_at: new Date(remote.collection.authority_until),
              effective_amount_minor: remote.amount_remaining,
              pending_amount_minor: null,
              coordination_state: {
                ...rechecked.coord,
                external_refund_resume_command_id: ctx.command.command_id,
                pending_local_change_version: (rechecked.coord.pending_local_change_version ?? 0) + 1,
                pending_action: null,
                blocked_reason: null,
                reconciliation_required: false,
                remote_amount_paid_minor: remote.amount_paid,
                remote_amount_remaining_minor: remote.amount_remaining,
                last_reconciled_at: nowIso,
              },
            });
            return { status: 'adopted' as const };
          });
          if (adopted.status === 'adopted') return { outcome: 'succeeded' };
          if (adopted.status === 'cancel') return { outcome: 'cancelled', errorCode: adopted.errorCode };
          if (adopted.status === 'defer') return { outcome: 'defer', errorCode: adopted.errorCode, delayMs: adopted.delayMs };
          return { outcome: 'park', errorCode: adopted.errorCode };
        }

        // Step 4: Close a live/expired request with a different amount before issuing
        // a replacement; if already `paid` or our own saved `withdrawn`, continue.
        let closed: PaymentRequest;
        let closingPreviousRequestId = prepared.closing_previous_request_id;
        if (remote.state === 'paid') {
          if (remote.amount_remaining !== 0) {
            return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
          }
          closed = remote;
        } else if (remote.state === 'withdrawn') {
          if (!locked.ownClosing || remote.amount_remaining !== 0) {
            return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
          }
          closed = remote;
        } else {
          // Persist closing intent on the command before calling withdraw so any
          // follow-up status read setting `withdrawn_with_local_balance` is recognized as ours.
          const markClosing = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
            const rechecked = await evaluateLocked(tx, { expectedPreviousRequestId: remote.request_id });
            if (rechecked.status !== 'ok') return rechecked;
            const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
            if (command?.status !== 'in_flight') {
              return { status: 'park' as const, errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
            }
            const current = externalRefundResumePayloadSchema.parse(command.payload);
            const next = { ...current, closing_previous_request_id: remote.request_id };
            await tx.updateCommand(ctx.tenant, ctx.connectionId, command.command_id, { payload: next });
            return { status: 'ok' as const, payload: next };
          });
          if (markClosing.status === 'cancel') return { outcome: 'cancelled', errorCode: markClosing.errorCode };
          if (markClosing.status === 'defer') return { outcome: 'defer', errorCode: markClosing.errorCode, delayMs: markClosing.delayMs };
          if (markClosing.status === 'park') return { outcome: 'park', errorCode: markClosing.errorCode };
          prepared = markClosing.payload;
          closingPreviousRequestId = remote.request_id;

          try {
            closed = await ctx.client.withdrawPaymentRequest(
              remote.request_id,
              { reason: EXTERNAL_REFUND_RESUME_ERROR_CODES.withdrawalReason },
              {
                ifMatch: remote.revision,
                idempotencyKey: `${ctx.command.idempotency_key}:close:${remote.revision}`,
                writerGeneration: ctx.route.writerGeneration,
              },
            );
          } catch (error) {
            if (error instanceof AlgaPayConflictError) {
              const parsedState = PaymentRequestSchema.safeParse(error.currentState);
              const canonical = parsedState.success ? parsedState.data : null;
              if (error.code === 'active_collection_attempt' || canonical?.active_attempt_id) {
                return { outcome: 'defer', errorCode: 'active_collection_attempt', delayMs: DEFER_DELAY_MS };
              }
              if (
                canonical &&
                canonical.request_id === remote.request_id &&
                (canonical.state === 'paid' || canonical.state === 'withdrawn') &&
                canonical.amount_remaining === 0 &&
                !canonical.active_attempt_id &&
                matchesReplacementReferences(canonical, locked.references) &&
                canonical.currency === locked.currency &&
                matchesPostedRequestAmountPaid(canonical.amount_paid, locked.posted)
              ) {
                closed = canonical;
              } else if (error.code === 'revision_conflict') {
                return { outcome: 'defer', errorCode: 'revision_conflict', delayMs: REVISION_CONFLICT_DELAY_MS };
              } else {
                return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
              }
            } else {
              throw error;
            }
          }

          if (
            closed.request_id !== remote.request_id ||
            (closed.state !== 'paid' && closed.state !== 'withdrawn') ||
            closed.amount_remaining !== 0 ||
            closed.active_attempt_id ||
            !matchesReplacementReferences(closed, locked.references) ||
            closed.currency !== locked.currency ||
            !matchesPostedRequestAmountPaid(closed.amount_paid, locked.posted)
          ) {
            return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
          }
        }

        // Step 5: Lock, recheck, and save the full manual replacement request body
        // before sending the first POST.
        const saved = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
          const rechecked = await evaluateLocked(tx, {
            closingPreviousRequestId,
            expectedPreviousRequestId: closed.request_id,
          });
          if (rechecked.status !== 'ok') return rechecked;
          const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
          if (command?.status !== 'in_flight') {
            return { status: 'park' as const, errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
          }
          const current = externalRefundResumePayloadSchema.parse(command.payload);
          if (current.body) return { status: 'saved' as const, prepared: current, firstPost: false };
          const nextRevision = Math.max(
            closed.revision,
            rechecked.delegation.revision,
            current.min_next_revision ? current.min_next_revision - 1 : 0,
          ) + 1;
          const request = buildManualReplacementRequestBody({
            old: closed,
            references: rechecked.references,
            amount: rechecked.balance,
            currency: rechecked.currency,
            now: ctx.clock(),
            revision: nextRevision,
          });
          const next: ExternalRefundResumePayload = {
            ...current,
            ...(closingPreviousRequestId ? { closing_previous_request_id: closingPreviousRequestId } : {}),
            previous_request_id: closed.request_id,
            previous_request_revision: closed.revision,
            previous_amount_paid: closed.amount_paid,
            body: request,
            previous_link_fingerprint: linkFingerprint(closed.hosted_url),
          };
          await tx.updateCommand(ctx.tenant, ctx.connectionId, command.command_id, { payload: next });
          return { status: 'saved' as const, prepared: next, firstPost: true };
        });

        if (saved.status === 'cancel') return { outcome: 'cancelled', errorCode: saved.errorCode };
        if (saved.status === 'defer') return { outcome: 'defer', errorCode: saved.errorCode, delayMs: saved.delayMs };
        if (saved.status === 'park') return { outcome: 'park', errorCode: saved.errorCode };
        prepared = saved.prepared;
        firstPost = saved.firstPost;
      }

      const previousRequestId = prepared.previous_request_id;
      const previousRequestRevision = prepared.previous_request_revision;
      const body = prepared.body;
      if (!body || !previousRequestId || !previousRequestRevision || body.revision <= previousRequestRevision) {
        return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
      }

      const oldRequestMatches = (old: PaymentRequest) =>
        old.request_id === previousRequestId &&
        old.revision === previousRequestRevision &&
        (old.state === 'paid' ||
          (old.state === 'withdrawn' && prepared.closing_previous_request_id === previousRequestId)) &&
        old.currency === body.currency &&
        old.amount_remaining === 0 &&
        !old.active_attempt_id &&
        matchesReplacementReferences(old, references) &&
        (prepared.previous_amount_paid === undefined || old.amount_paid === prepared.previous_amount_paid);

      return executePaymentRequestReplacement(ctx, {
        delegationId,
        oldRequestId: previousRequestId,
        expectedRevision: body.revision,
        expectedCurrency: body.currency,
        references,
        prepared,
        firstPost,
        oldRequestMatches,
        errorCodes: EXTERNAL_REFUND_RESUME_ERROR_CODES,
        onDefinitiveRejection: async error => {
          const current = await ctx.store.findDelegationById(ctx.tenant, delegationId);
          const coord = normalizeCoordinationState(current?.coordination_state);
          const detail = sanitizeSyncDetail(
            error instanceof Error ? error.message : 'AlgaPay rejected the replacement payment request.',
            300,
          );
          return {
            outcome: 'park',
            errorCode: EXTERNAL_REFUND_REPLACEMENT_REJECTED,
            detail,
            ...(current
              ? {
                  delegationPatch: {
                    hosted_url: null,
                    coordination_state: {
                      ...coord,
                      reconciliation_required: true,
                      pending_action: 'reconciliation_required',
                      blocked_reason: EXTERNAL_REFUND_REPLACEMENT_REJECTED,
                    },
                  },
                }
              : {}),
          };
        },
        isAlreadyActivated: (current, freshRequestId) =>
          current.remote_request_id === freshRequestId &&
          current.coordination_state?.external_refund_resume_command_id === ctx.command.command_id,
        activateInTx: async (tx, { fresh }) => {
          const rechecked = await evaluateLocked(tx, {
            closingPreviousRequestId: prepared.closing_previous_request_id,
            expectedPreviousRequestId: previousRequestId,
          });
          const command = await tx.findCommandById(ctx.tenant, ctx.connectionId, ctx.command.command_id);
          if (command?.status !== 'in_flight' || command.payload?.withdrawal) {
            return { status: 'withdraw', queueSuccessor: false };
          }
          if (rechecked.status !== 'ok') {
            return { status: 'withdraw', queueSuccessor: false };
          }
          if (rechecked.balance !== body.amount) {
            // Balance changed during POST: withdraw this unattached request and queue
            // one successor for the live balance in the same transaction.
            return { status: 'withdraw', queueSuccessor: true };
          }
          if (
            rechecked.currency !== body.currency ||
            rechecked.delegation.remote_request_id !== previousRequestId ||
            rechecked.coord.repayment_retired_request_ids?.includes(fresh.request_id) ||
            fresh.revision <= rechecked.delegation.revision
          ) {
            return { status: 'withdraw', queueSuccessor: false };
          }

          const nowIso = ctx.clock().toISOString();
          await tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegationId, {
            externalRefundReplacement: {
              commandId: ctx.command.command_id,
              previousRequestId,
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
              ...rechecked.coord,
              external_refund_resume_command_id: ctx.command.command_id,
              // Intentionally reused from repayment replacement: settlement, retired-request,
              // and autopay code already checks these fields for replaced manual requests.
              repayment_retired_request_ids: [
                ...(rechecked.coord.repayment_retired_request_ids ?? []),
                previousRequestId,
              ],
              repayment_manual_request_revision: fresh.revision,
              pending_local_change_version: (rechecked.coord.pending_local_change_version ?? 0) + 1,
              pending_action: null,
              blocked_reason: null,
              reconciliation_required: false,
              remote_amount_paid_minor: 0,
              remote_amount_remaining_minor: fresh.amount_remaining,
              last_reconciled_at: nowIso,
            },
          });
          return { status: 'activated' };
        },
        onUnattachedWithdrawnInTx: async (tx, withdrawn, command): Promise<AlgaPayCommandExecutionResult> => {
          const cmdParsed = externalRefundResumePayloadSchema.safeParse(command.payload);
          if (cmdParsed.success && cmdParsed.data.withdrawal?.queue_successor && tx.knexTx) {
            await queueExternalRefundResumeInTx(
              tx.knexTx,
              ctx.tenant,
              payload.invoice_id,
              payload.actor_user_id,
              ctx.clock(),
              {
                previousCommandId: ctx.command.command_id,
                lastResolvedDiscrepancyId: payload.last_resolved_discrepancy_id,
                coveredDiscrepancyIds: payload.covered_discrepancy_ids,
                closingPreviousRequestId: cmdParsed.data.closing_previous_request_id,
                minNextRevision: withdrawn.revision + 1,
              },
            );
            return { outcome: 'cancelled', errorCode: 'balance_changed_during_post' };
          }
          const live = await tx.getLiveInvoiceState(ctx.tenant, payload.invoice_id);
          if (!live || !isAlgaPayCollectibleInvoice(live) || live.balance_due <= 0) {
            return { outcome: 'cancelled', errorCode: 'nothing_due' };
          }
          return { outcome: 'park', errorCode: EXTERNAL_REFUND_RESUME_RECONCILIATION_REQUIRED };
        },
      });
    },
  };
}
