import type { Knex } from 'knex';
import {
  algapayTables,
  getConnection,
  type AlgapayDelegationCoordinationStateJson,
} from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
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
  | 'reconciliation_required';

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

/**
 * Terminal delegation states that have no payable hosted checkout link.
 */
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
  const row = await algapayTables(conn, tenantId)
    .invoiceDelegations()
    .where({ invoice_id: invoiceId })
    .first<{
      delegation_id: string;
      connection_id: string;
      state?: string | null;
      remote_request_id?: string | null;
      hosted_url?: string | null;
      authority_expires_at?: Date | string | null;
      coordination_state?: AlgapayDelegationCoordinationStateJson | null;
    }>(
      'delegation_id',
      'connection_id',
      'state',
      'remote_request_id',
      'hosted_url',
      'authority_expires_at',
      'coordination_state',
    );

  if (!row) {
    return { status: 'not_found' };
  }

  const normalizedState = typeof row.state === 'string' ? row.state.trim().toLowerCase() : '';
  if (TERMINAL_DELEGATION_STATES.has(normalizedState)) {
    return { status: 'not_found' };
  }

  const now = options.now ?? new Date();
  const authorityExpiresAt = row.authority_expires_at
    ? new Date(row.authority_expires_at)
    : null;
  const validExpiry =
    authorityExpiresAt && Number.isFinite(authorityExpiresAt.getTime())
      ? authorityExpiresAt
      : null;

  const coord =
    row.coordination_state && typeof row.coordination_state === 'object'
      ? row.coordination_state
      : null;

  if (isAlgaPayPaymentPending(row)) {
    return {
      status: 'unavailable',
      reason: 'payment_pending',
      delegationId: row.delegation_id,
      connectionId: row.connection_id,
      authorityExpiresAt: validExpiry,
    };
  }

  if (coord?.pending_action === 'withdraw_pending') {
    return {
      status: 'unavailable',
      reason: 'withdraw_pending',
      delegationId: row.delegation_id,
      connectionId: row.connection_id,
      authorityExpiresAt: validExpiry,
    };
  }

  if (
    coord?.reconciliation_required === true ||
    coord?.pending_action === 'reconciliation_required'
  ) {
    return {
      status: 'unavailable',
      reason: 'reconciliation_required',
      delegationId: row.delegation_id,
      connectionId: row.connection_id,
      authorityExpiresAt: validExpiry,
    };
  }

  if (normalizedState === 'expired' || (validExpiry && validExpiry.getTime() <= now.getTime())) {
    return {
      status: 'unavailable',
      reason: 'authority_expired',
      delegationId: row.delegation_id,
      connectionId: row.connection_id,
      authorityExpiresAt: validExpiry,
    };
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
