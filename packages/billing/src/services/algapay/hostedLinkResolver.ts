import type { Knex } from 'knex';
import {
  algapayTables,
  getConnection,
  tenantDb,
  type AlgapayDelegationCoordinationStateJson,
  type AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { hasUnreconciledStripeRefund, hasUnresolvedDirectCollection } from '../directCollectionState';
import { computeBalanceDue } from '../../lib/balanceDue';
import { ALGAPAY_FEATURE_FLAG } from './connectionConfig';
import { isAlgaPayCollectibleInvoice, isValidAlgaPayHostedUrl } from './publishPolicy';
import { hasAlgaPayExternalRefundHold } from './externalRefundHold';
import { isInvoicePaidReceipt, type InvoiceEmailCommunicationKind } from '../../lib/invoiceEmailJobPayload';

/**
 * Shared read-seam helper for AlgaPay hosted checkout links (plan pl-9b55ce36, slices S7 + S9).
 *
 * Returns the persisted `hosted_url` from `algapay_invoice_delegations` completely independent
 * of any public PSA origin, or signals a pending / unavailable state (expired authority,
 * pending withdrawal, or reconciliation required) so callers never return a misleading active
 * link or substitute a direct Stripe Checkout session.
 */

export type AlgaPayHostedLinkUnavailableReason =
  | 'payment_pending'
  | 'authority_expired'
  | 'withdraw_pending'
  | 'reconciliation_required'
  | 'balance_refresh_pending'
  | 'nothing_due';

export type AlgaPayHostedLinkLookup =
  | {
      status: 'ready';
      url: string;
      delegationId: string;
      connectionId: string;
      remoteRequestId: string | null;
      authorityExpiresAt: Date | null;
    }
  | {
      status: 'pending';
      delegationId: string;
      connectionId: string;
    }
  | {
      status: 'unavailable';
      reason: AlgaPayHostedLinkUnavailableReason;
      delegationId: string;
      connectionId: string;
      authorityExpiresAt: Date | null;
    }
  | {
      status: 'not_found';
    };

export async function isAlgaPayFlagEnabled(context: {
  tenantId: string;
  userId?: string | null;
}): Promise<boolean> {
  return featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, {
    tenantId: context.tenantId,
    ...(context.userId ? { userId: context.userId } : {}),
  });
}

/**
 * Evaluates `alga-pay` while keeping lookup failures distinct from an evaluated off
 * or an intentionally unconfigured PostHog client.
 */
export async function resolveAlgaPayFlag(context: {
  tenantId: string;
  userId?: string | null;
}): Promise<boolean | 'unknown'> {
  try {
    const result = await featureFlags.evaluate(ALGAPAY_FEATURE_FLAG, {
      tenantId: context.tenantId,
      ...(context.userId ? { userId: context.userId } : {}),
    });
    if (result.status === 'evaluated') {
      return result.enabled;
    }
    if (result.status === 'unavailable' && result.reason === 'not_configured') {
      return result.enabled;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Canonical predicate determining whether an AlgaPay-delegated invoice has an in-flight
 * collection (e.g. pending ACH settlement) that must suppress reminders, overdue/dunning
 * escalation, and competing checkout.
 */
export function isAlgaPayPaymentPending(
  delegation:
    | {
        state?: string | null;
        coordination_state?: AlgapayDelegationCoordinationStateJson | null;
      }
    | null
    | undefined,
): boolean {
  if (!delegation) return false;
  const normalizedState =
    typeof delegation.state === 'string' ? delegation.state.trim().toLowerCase() : '';
  if (normalizedState === 'collection_pending') {
    return true;
  }
  const coord =
    delegation.coordination_state && typeof delegation.coordination_state === 'object'
      ? delegation.coordination_state
      : null;
  return Boolean(coord?.pending_payment);
}

/**
 * Tenant-scoped DB check for whether an invoice currently has a pending AlgaPay payment
 * (e.g. pending ACH). Fails soft to `false` when the table is unavailable or unreadable.
 */
export async function hasAlgaPayPendingPayment(
  knex: unknown,
  tenantId: string,
  invoiceId: string,
): Promise<boolean> {
  try {
    const conn = (typeof knex === 'function' ? knex : await getConnection()) as
      | Knex
      | Knex.Transaction;
    const row = await algapayTables(conn, tenantId)
      .invoiceDelegations()
      .where({ invoice_id: invoiceId })
      .first<{
        state?: string | null;
        coordination_state?: AlgapayDelegationCoordinationStateJson | null;
      }>('state', 'coordination_state');
    return isAlgaPayPaymentPending(row);
  } catch {
    return false;
  }
}

/** Accepted repayments continue to suppress collection when the admission flag is off. */
export async function hasAlgaPayRepaymentHold(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  const delegation = await algapayTables(conn, tenant).invoiceDelegations()
    .where({ invoice_id: invoiceId }).first('coordination_state');
  return Boolean(delegation?.coordination_state?.repayment_hold_adjustment_id);
}

function minorOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isSafeInteger(num) ? num : null;
}

export async function hasLiveAlgaPayReservation(
  conn: Knex | Knex.Transaction,
  tenant: string,
  delegation: Pick<AlgapayInvoiceDelegationRow, 'connection_id' | 'delegation_id'>,
): Promise<boolean> {
  return Boolean(await algapayTables(conn, tenant)
    .attemptReservations()
    .where({
      connection_id: delegation.connection_id,
      delegation_id: delegation.delegation_id,
    })
    .whereIn('status', ['reserved', 'confirmed'])
    .first('reservation_id'));
}

export async function hasOpenAlgaPayCollectionMutation(
  conn: Knex | Knex.Transaction,
  tenant: string,
  delegation: Pick<AlgapayInvoiceDelegationRow, 'connection_id' | 'delegation_id'>,
): Promise<boolean> {
  return Boolean(await algapayTables(conn, tenant)
    .commandOutbox()
    .where({
      connection_id: delegation.connection_id,
      delegation_id: delegation.delegation_id,
    })
    .whereIn('status', ['pending', 'in_flight'])
    .whereIn('operation', [
      'payment_request.publish',
      'payment_request.amend',
      'payment_request.withdraw',
      'payment_request.renew',
    ])
    .first('command_id'));
}

type CollectionDelegation = Pick<
  AlgapayInvoiceDelegationRow,
  'state' | 'remote_request_id' | 'revision' | 'authority_expires_at' |
  'effective_amount_minor' | 'pending_amount_minor' | 'coordination_state'
>;

function requiresAlgaPayReconciliation(coord: AlgapayDelegationCoordinationStateJson | null | undefined): boolean {
  return Boolean(
    coord?.reconciliation_required ||
    coord?.pending_action === 'reconciliation_required' ||
    coord?.outside_settlement_mismatches?.some((entry) => !entry.reconciled_at)
  );
}

/** Read the verified remainder for direct collection on an already delegated invoice. */
export async function verifyDirectDelegatedCollection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  options?: { ownAttemptId?: string; allowDirectCheckoutRecovery?: boolean },
): Promise<number | null> {
  const read = async (trx: Knex.Transaction) => {
    // Use the same invoice -> delegation lock order as mutation and confirmation.
    const invoice = await readCollectionInvoice(trx, tenant, invoiceId);
    if (!invoice || !isAlgaPayCollectibleInvoice(invoice)) return null;
    const delegation = await algapayTables(trx, tenant).invoiceDelegations()
      .where({ invoice_id: invoiceId }).forUpdate().first<AlgapayInvoiceDelegationRow>();
    if (!delegation || delegation.coordination_state?.repayment_manual_request_revision) return null;
    const amounts = await readCurrentInvoiceAmounts(trx, tenant, invoiceId, invoice);
    if (!amounts) return null;
    const block = await verifyAlgaPayCollection(trx, tenant, delegation, amounts.balanceDue, undefined, options);
    return block ? null : amounts.balanceDue;
  };
  return conn.isTransaction ? read(conn as Knex.Transaction) : conn.transaction(read);
}

export function getAlgaPayCollectionBlock(
  row: CollectionDelegation,
  balanceDue: number,
  now = new Date(),
): AlgaPayHostedLinkUnavailableReason | null {
  if (balanceDue <= 0) return 'nothing_due';
  if (row.coordination_state?.repayment_hold_adjustment_id) return 'reconciliation_required';
  if (isAlgaPayPaymentPending(row)) return 'payment_pending';
  const coord = row.coordination_state;
  if (requiresAlgaPayReconciliation(coord)) return 'reconciliation_required';
  if (coord?.pending_action === 'withdraw_pending') return 'withdraw_pending';
  const expiry = row.authority_expires_at ? new Date(row.authority_expires_at).getTime() : NaN;
  if (row.state === 'expired' || !Number.isFinite(expiry) || expiry <= now.getTime()) {
    return 'authority_expired';
  }
  const pending = minorOrNull(row.pending_amount_minor);
  if (
    (row.state !== 'open' && row.state !== 'partially_paid') ||
    !row.remote_request_id || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
    !Number.isSafeInteger(balanceDue) || balanceDue <= 0 ||
    minorOrNull(row.effective_amount_minor) !== balanceDue ||
    (row.pending_amount_minor != null && pending !== balanceDue) ||
    coord?.pending_action
  ) {
    return 'balance_refresh_pending';
  }
  return null;
}

function computeVerifiedAlgaPayAmounts(
  invoice: { total_amount: unknown; credit_applied?: unknown },
  totalPaidValue: unknown,
): { balanceDue: number; creditApplied: number; totalPaid: number } | null {
  const totalAmount = minorOrNull(invoice.total_amount);
  const creditApplied = invoice.credit_applied == null ? 0 : minorOrNull(invoice.credit_applied);
  const totalPaid = totalPaidValue === null ? 0 : minorOrNull(totalPaidValue);
  if (totalAmount === null || creditApplied === null || totalPaid === null) return null;
  const balanceDue = computeBalanceDue({ totalAmount, creditApplied, totalPaid });
  return Number.isSafeInteger(balanceDue) ? { balanceDue, creditApplied, totalPaid } : null;
}

export function computeVerifiedAlgaPayBalance(
  invoice: { total_amount: unknown; credit_applied?: unknown },
  totalPaidValue: unknown,
): number | null {
  return computeVerifiedAlgaPayAmounts(invoice, totalPaidValue)?.balanceDue ?? null;
}

type CollectionInvoice = {
  total_amount: string | number | null;
  credit_applied: string | number | null;
  status: string | null;
  invoice_type: string | null;
  finalized_at: Date | string | null;
  payment_method: string | null;
  is_prepayment: boolean | null;
};

async function readCollectionInvoice(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  invoiceId: string,
): Promise<CollectionInvoice | undefined> {
  return tenantDb(conn, tenantId).table('invoices').where({ invoice_id: invoiceId })
    .forUpdate().first(
      'total_amount', 'credit_applied', 'status', 'invoice_type', 'finalized_at',
      'payment_method', 'is_prepayment',
    );
}

async function readCurrentInvoiceAmounts(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  invoiceId: string,
  invoice: CollectionInvoice,
) {
  const payments = await tenantDb(conn, tenantId)
    .table('invoice_payments')
    .where({ invoice_id: invoiceId })
    .sum('amount as total')
    .first();
  return computeVerifiedAlgaPayAmounts(invoice, payments?.total);
}

export type AlgaPayPromptSuppressionReason = AlgaPayHostedLinkUnavailableReason;

/** The same verified amount is used for authorization and the rendered reminder. */
export async function getAlgaPayInvoiceEmailCollection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  communicationKind?: InvoiceEmailCommunicationKind,
): Promise<{
  balanceDue: number | null;
  isPaidReceipt: boolean;
  receiptAmounts?: { creditApplied: number; totalPaid: number };
  suppressPaymentLink?: boolean;
  reason: AlgaPayPromptSuppressionReason | null;
  delegation?: Pick<AlgapayInvoiceDelegationRow, 'delegation_id' | 'revision' | 'hosted_url'>;
}> {
  const read = async (trx: Knex.Transaction) => {
    const invoice = await readCollectionInvoice(trx, tenant, invoiceId);
    const delegation = await algapayTables(trx, tenant).invoiceDelegations()
      .where({ invoice_id: invoiceId }).forUpdate().first<AlgapayInvoiceDelegationRow>();
    const total = minorOrNull(invoice?.total_amount);
    const credit = minorOrNull(invoice?.credit_applied);
    // Before publication, an ordinary invoice can already be settled entirely by credits.
    const paid = invoice?.status?.toLowerCase() === 'paid';
    const fullyCreditedBeforePublication = paid && Boolean(invoice?.finalized_at) &&
      !invoice?.is_prepayment && !['credit_note', 'prepayment'].includes(invoice?.invoice_type ?? '') &&
      total !== null && total > 0 && credit !== null && credit >= total;
    const unresolvedDirectCollection = Boolean(invoice && !delegation && communicationKind !== 'receipt' &&
      await hasUnresolvedDirectCollection(trx, tenant, invoiceId));
    const isPaidReceipt = isInvoicePaidReceipt(
      invoice?.status,
      communicationKind,
      Boolean(delegation || fullyCreditedBeforePublication || unresolvedDirectCollection),
    );
    const unverified = { balanceDue: null, isPaidReceipt, reason: 'balance_refresh_pending' } as const;
    if (!invoice) return unverified;
    if (communicationKind === 'receipt' && !isPaidReceipt) return unverified;
    const collectibleInvoice = isAlgaPayCollectibleInvoice(invoice);
    if (!isPaidReceipt && !collectibleInvoice && !unresolvedDirectCollection) {
      return delegation || fullyCreditedBeforePublication
        ? { balanceDue: 0, isPaidReceipt, reason: 'nothing_due' } as const
        : { balanceDue: null, isPaidReceipt, reason: null };
    }
    const amounts = await readCurrentInvoiceAmounts(trx, tenant, invoiceId, invoice);
    if (!amounts) return unverified;
    const { balanceDue, creditApplied, totalPaid } = amounts;
    if (isPaidReceipt) {
      return {
        balanceDue,
        isPaidReceipt,
        receiptAmounts: { creditApplied, totalPaid },
        reason: balanceDue <= 0 ? null : 'balance_refresh_pending',
      } as const;
    }
    const reason = delegation
      ? await verifyAlgaPayCollection(trx, tenant, delegation, balanceDue)
      : unresolvedDirectCollection ? 'direct_payment_pending' : balanceDue <= 0 ? 'nothing_due' : null;
    if (reason === 'direct_payment_pending') {
      // Original and revised invoice documents can still be delivered locally
      // without asking the recipient to initiate a second payment.
      const sendsInvoiceDocument = communicationKind === 'original' || communicationKind === 'revision';
      return {
        balanceDue, isPaidReceipt, delegation, suppressPaymentLink: true,
        reason: sendsInvoiceDocument ? null : 'payment_pending',
      } as const;
    }
    return { balanceDue, isPaidReceipt, delegation, reason };
  };
  // Payment writers and confirmation take the invoice lock first. Release it
  // before transport; the email and its links describe this authorized snapshot.
  return conn.isTransaction ? read(conn as Knex.Transaction) : conn.transaction(read);
}

export async function verifyAlgaPayCollection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  delegation: CollectionDelegation & Pick<AlgapayInvoiceDelegationRow, 'connection_id' | 'delegation_id' | 'invoice_id'>,
  balanceDue: number,
  now?: Date,
  options?: { ownAttemptId?: string; allowDirectCheckoutRecovery?: boolean },
): Promise<AlgaPayHostedLinkUnavailableReason | 'direct_payment_pending' | null> {
  if (balanceDue > 0 && await hasAlgaPayExternalRefundHold(conn, tenant, delegation.invoice_id)) {
    return 'reconciliation_required';
  }
  const block = getAlgaPayCollectionBlock(delegation, balanceDue, now);
  if (block) return block;
  if (await hasLiveAlgaPayReservation(conn, tenant, delegation)) return 'payment_pending';
  if (await hasOpenAlgaPayCollectionMutation(conn, tenant, delegation)) return 'balance_refresh_pending';
  if (await hasUnresolvedDirectCollection(conn, tenant, delegation.invoice_id, options)) {
    return await hasUnreconciledStripeRefund(conn, tenant, delegation.invoice_id)
      ? 'reconciliation_required' : 'direct_payment_pending';
  }
  return null;
}

export async function getAlgaPayDelegationPromptSuppression(
  knex: unknown,
  tenantId: string,
  invoiceId: string,
): Promise<AlgaPayPromptSuppressionReason | null> {
  try {
    const conn = (typeof knex === 'function' ? knex : await getConnection()) as Knex;
    return (await getAlgaPayInvoiceEmailCollection(conn, tenantId, invoiceId, 'reminder')).reason;
  } catch {
    return 'balance_refresh_pending';
  }
}

const TERMINAL_DELEGATION_STATES = new Set(['paid', 'withdrawn']);

export async function lookupAlgaPayInvoiceHostedLink(
  tenantId: string,
  invoiceId: string,
  knex?: unknown,
  options: { now?: Date } = {},
): Promise<AlgaPayHostedLinkLookup> {
  const conn = (typeof knex === 'function' ? knex : await getConnection()) as
    | Knex
    | Knex.Transaction;
  if (!conn.isTransaction) {
    return conn.transaction((trx) => lookupAlgaPayInvoiceHostedLink(tenantId, invoiceId, trx, options));
  }
  const invoice = await readCollectionInvoice(conn, tenantId, invoiceId);
  const row = await algapayTables(conn, tenantId)
    .invoiceDelegations()
    .where({ invoice_id: invoiceId })
    .forUpdate()
    .first<AlgapayInvoiceDelegationRow>();

  if (!row) return { status: 'not_found' };

  const validExpiry = row.authority_expires_at ? new Date(row.authority_expires_at) : null;
  const unavailable = {
    status: 'unavailable',
    delegationId: row.delegation_id,
    connectionId: row.connection_id,
    authorityExpiresAt: validExpiry,
  } as const;

  // Before the terminal-state exit: a status read can report the request paid
  // while the reversal it cannot see is still awaiting finance.
  if (await hasAlgaPayExternalRefundHold(conn, tenantId, invoiceId)) {
    return { ...unavailable, reason: 'reconciliation_required' };
  }
  if (TERMINAL_DELEGATION_STATES.has(row.state) && !row.coordination_state?.repayment_hold_adjustment_id) {
    return { status: 'not_found' };
  }

  try {
    if (!invoice) return { ...unavailable, reason: 'balance_refresh_pending' };
    if (!isAlgaPayCollectibleInvoice(invoice)) return { ...unavailable, reason: 'nothing_due' };
    const amounts = await readCurrentInvoiceAmounts(conn, tenantId, invoiceId, invoice);
    if (!amounts) return { ...unavailable, reason: 'balance_refresh_pending' };
    const { balanceDue } = amounts;
    if (row.state === 'pending' && !row.remote_request_id && balanceDue > 0 &&
        !row.coordination_state?.pending_action && !row.coordination_state?.reconciliation_required) {
      if (await hasUnresolvedDirectCollection(conn, tenantId, invoiceId)) {
        return { ...unavailable, reason: 'payment_pending' };
      }
      return { status: 'pending', delegationId: row.delegation_id, connectionId: row.connection_id };
    }
    const reason = await verifyAlgaPayCollection(conn, tenantId, row, balanceDue, options.now);
    if (reason) return { ...unavailable, reason: reason === 'direct_payment_pending' ? 'payment_pending' : reason };
  } catch {
    return { ...unavailable, reason: 'balance_refresh_pending' };
  }

  if (isValidAlgaPayHostedUrl(row.hosted_url)) {
    return {
      status: 'ready',
      url: row.hosted_url,
      delegationId: row.delegation_id,
      connectionId: row.connection_id,
      remoteRequestId: row.remote_request_id ?? null,
      authorityExpiresAt: validExpiry,
    };
  }

  return {
    status: 'pending',
    delegationId: row.delegation_id,
    connectionId: row.connection_id,
  };
}
