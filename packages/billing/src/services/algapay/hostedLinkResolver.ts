import type { Knex } from 'knex';
import {
  algapayTables,
  getConnection,
  tenantDb,
  type AlgapayDelegationCoordinationStateJson,
  type AlgapayInvoiceDelegationRow,
} from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { computeBalanceDue } from '../../lib/balanceDue';
import { ALGAPAY_FEATURE_FLAG } from './connectionConfig';
import { isValidAlgaPayHostedUrl } from './publishPolicy';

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

export function getAlgaPayCollectionBlock(
  row: CollectionDelegation,
  balanceDue: number,
  now = new Date(),
): AlgaPayHostedLinkUnavailableReason | null {
  if (balanceDue <= 0) return 'nothing_due';
  if (isAlgaPayPaymentPending(row)) return 'payment_pending';
  const coord = row.coordination_state;
  if (
    coord?.reconciliation_required ||
    coord?.pending_action === 'reconciliation_required' ||
    coord?.outside_settlement_mismatches?.some((entry) => !entry.reconciled_at)
  ) {
    return 'reconciliation_required';
  }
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

async function readCurrentInvoiceBalance(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  invoiceId: string,
): Promise<number | null> {
  const db = tenantDb(conn, tenantId);
  const invoice = await db
    .table('invoices')
    .where({ invoice_id: invoiceId })
    .first('total_amount', 'credit_applied', 'status', 'invoice_type', 'finalized_at');
  const totalAmount = minorOrNull(invoice?.total_amount);
  if (!invoice || totalAmount === null) return null;
  if (['void', 'cancelled', 'draft'].includes(invoice.status) ||
      !invoice.finalized_at || ['credit_note', 'prepayment'].includes(invoice.invoice_type)) return 0;
  const creditApplied = invoice.credit_applied == null ? 0 : minorOrNull(invoice.credit_applied);
  if (creditApplied === null) return null;

  const payments = await db
    .table('invoice_payments')
    .where({ invoice_id: invoiceId })
    .sum('amount as total')
    .first();
  if (!payments) return null;
  const totalPaid = payments.total === null ? 0 : minorOrNull(payments.total);
  if (totalPaid === null) return null;

  const due = computeBalanceDue({ totalAmount, creditApplied, totalPaid });
  return invoice.status === 'paid' && due > 0 ? null : due;
}

export type AlgaPayPromptSuppressionReason = AlgaPayHostedLinkUnavailableReason;

/** The same verified amount is used for authorization and the rendered reminder. */
export async function getAlgaPayInvoiceEmailCollection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  receipt = false,
): Promise<{
  balanceDue: number | null;
  reason: AlgaPayPromptSuppressionReason | null;
  delegation?: Pick<AlgapayInvoiceDelegationRow, 'delegation_id' | 'revision' | 'hosted_url'>;
}> {
  const read = async (trx: Knex.Transaction) => {
    const invoice = await tenantDb(trx, tenant).table('invoices').where({ invoice_id: invoiceId })
      .forUpdate().first(
        'invoice_id', 'client_id', 'billing_profile_id', 'status', 'finalized_at', 'invoice_type',
        'total_amount', 'credit_applied', 'currency_code', 'payment_method', 'is_prepayment', 'algapay_preferences',
      );
    const delegation = await algapayTables(trx, tenant).invoiceDelegations()
      .where({ invoice_id: invoiceId }).forUpdate().first<AlgapayInvoiceDelegationRow>();
    if (!delegation) {
      const total = minorOrNull(invoice?.total_amount);
      const credit = minorOrNull(invoice?.credit_applied);
      // Eligible invoices settled by credit at finalization have no request.
      if (invoice?.status !== 'paid' || !invoice.finalized_at || invoice.is_prepayment ||
          ['credit_note', 'prepayment'].includes(invoice.invoice_type) ||
          total === null || total <= 0 || credit === null || credit < total) {
        return { balanceDue: null, reason: null };
      }
      const { recordAlgaPayFinalizationIntentInTx } = await import('./invoicePublishService');
      const eligibility = await recordAlgaPayFinalizationIntentInTx({
        trx,
        tenant,
        invoice: { ...invoice, status: 'sent' },
        totalPaid: 0,
        checkFullyCredited: true,
      });
      if (eligibility.delegated || eligibility.reason !== 'fully_credited') {
        return { balanceDue: null, reason: null };
      }
      const balanceDue = await readCurrentInvoiceBalance(trx, tenant, invoiceId);
      return {
        balanceDue,
        reason: balanceDue === null ? 'balance_refresh_pending' : receipt ? null : 'nothing_due',
      } as const;
    }
    const balanceDue = await readCurrentInvoiceBalance(trx, tenant, invoiceId);
    if (balanceDue === null) return { balanceDue, reason: 'balance_refresh_pending' } as const;
    if (receipt) {
      return { balanceDue, reason: invoice?.status === 'paid' && balanceDue <= 0 ? null : 'balance_refresh_pending' } as const;
    }
    return { balanceDue, delegation, reason: await verifyAlgaPayCollection(trx, tenant, delegation, balanceDue) };
  };
  // Payment writers and confirmation take the invoice lock first. Release it
  // before transport; the email and its links describe this authorized snapshot.
  return conn.isTransaction ? read(conn as Knex.Transaction) : conn.transaction(read);
}

export async function verifyAlgaPayCollection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  delegation: CollectionDelegation & Pick<AlgapayInvoiceDelegationRow, 'connection_id' | 'delegation_id'>,
  balanceDue: number,
  now?: Date,
): Promise<AlgaPayHostedLinkUnavailableReason | null> {
  const block = getAlgaPayCollectionBlock(delegation, balanceDue, now);
  if (block) return block;
  if (await hasLiveAlgaPayReservation(conn, tenant, delegation)) return 'payment_pending';
  if (await hasOpenAlgaPayCollectionMutation(conn, tenant, delegation)) return 'balance_refresh_pending';
  return null;
}

export async function getAlgaPayDelegationPromptSuppression(
  knex: unknown,
  tenantId: string,
  invoiceId: string,
): Promise<AlgaPayPromptSuppressionReason | null> {
  try {
    const conn = (typeof knex === 'function' ? knex : await getConnection()) as Knex;
    return (await getAlgaPayInvoiceEmailCollection(conn, tenantId, invoiceId)).reason;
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
  await tenantDb(conn, tenantId).table('invoices').where({ invoice_id: invoiceId })
    .forUpdate().first('invoice_id');
  const row = await algapayTables(conn, tenantId)
    .invoiceDelegations()
    .where({ invoice_id: invoiceId })
    .forUpdate()
    .first<AlgapayInvoiceDelegationRow>();

  if (!row || TERMINAL_DELEGATION_STATES.has(row.state)) {
    return { status: 'not_found' };
  }

  const validExpiry = row.authority_expires_at ? new Date(row.authority_expires_at) : null;
  const unavailable = {
    status: 'unavailable',
    delegationId: row.delegation_id,
    connectionId: row.connection_id,
    authorityExpiresAt: validExpiry,
  } as const;

  try {
    const balanceDue = await readCurrentInvoiceBalance(conn, tenantId, invoiceId);
    if (balanceDue === null) return { ...unavailable, reason: 'balance_refresh_pending' };
    if (row.state === 'pending' && !row.remote_request_id && balanceDue > 0 &&
        !row.coordination_state?.pending_action && !row.coordination_state?.reconciliation_required) {
      return { status: 'pending', delegationId: row.delegation_id, connectionId: row.connection_id };
    }
    const reason = await verifyAlgaPayCollection(conn, tenantId, row, balanceDue, options.now);
    if (reason) return { ...unavailable, reason };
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
