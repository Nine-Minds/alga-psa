import type { Knex } from 'knex';
import { algapayTables, getConnection } from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { ALGAPAY_FEATURE_FLAG } from './connectionConfig';
import { isValidAlgaPayHostedUrl } from './publishPolicy';

/**
 * Shared read-seam helper for AlgaPay hosted checkout links (plan pl-9b55ce36, slice S7).
 *
 * Returns the persisted `hosted_url` from `algapay_invoice_delegations` completely independent
 * of any public PSA origin, or signals a pending state when provisioning lags so callers never
 * substitute a direct Stripe Checkout session.
 */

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
 * Terminal or non-payable delegation states that must never return a `ready` or `pending`
 * hosted checkout link.
 */
const NON_PAYABLE_DELEGATION_STATES = new Set(['paid', 'withdrawn', 'expired']);

export async function lookupAlgaPayInvoiceHostedLink(
  tenantId: string,
  invoiceId: string,
  knex?: unknown,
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
    }>(
      'delegation_id',
      'connection_id',
      'state',
      'remote_request_id',
      'hosted_url',
      'authority_expires_at',
    );

  if (!row) {
    return { status: 'not_found' };
  }

  const normalizedState = typeof row.state === 'string' ? row.state.trim().toLowerCase() : '';
  if (NON_PAYABLE_DELEGATION_STATES.has(normalizedState)) {
    return { status: 'not_found' };
  }

  if (isValidAlgaPayHostedUrl(row.hosted_url)) {
    const authorityExpiresAt = row.authority_expires_at
      ? new Date(row.authority_expires_at)
      : null;
    return {
      status: 'ready',
      url: row.hosted_url,
      delegationId: row.delegation_id,
      connectionId: row.connection_id,
      remoteRequestId: row.remote_request_id ?? null,
      authorityExpiresAt:
        authorityExpiresAt && Number.isFinite(authorityExpiresAt.getTime())
          ? authorityExpiresAt
          : null,
    };
  }

  return {
    status: 'pending',
    delegationId: row.delegation_id,
    connectionId: row.connection_id,
  };
}
