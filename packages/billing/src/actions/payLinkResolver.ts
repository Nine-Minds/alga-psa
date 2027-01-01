/**
 * Decision logic for the public, unauthenticated `/pay/<token>` route.
 *
 * Deliberately NOT a `'use server'` module (it exports non-action helpers and
 * must never be callable from the browser). There is no user session: the
 * tenant comes ONLY from the verified token, and every query is tenant-scoped
 * via `tenantDb`, the same way the scheduled invoice-email handler runs.
 *
 * Outcome is either a redirect to a provider Checkout URL, or a `fallback`
 * telling the page to render a friendly message pointing at the client portal.
 * The token never carries an amount; the balance is recomputed inside
 * `PaymentService.getOrCreatePaymentLink`.
 */

import logger from '@alga-psa/core/logger';
import { getConnection, tenantDb } from '@alga-psa/db';
import { verifyPaymentLinkToken } from '../lib/payments/paymentLinkToken';
import {
  buildPortalInvoiceUrl,
  isInvoiceLinkEligible,
  type InvoiceLinkEligibilityFields,
} from './invoiceEmailLinkContext';
import { PaymentLinkError } from './paymentLinkError';
import { getPaymentService } from '../lib/payments/paymentServiceInternal';
import { hasProcessingBankDebit } from '../services/directCollectionState';
import { resolveInvoiceCollectionOwner } from '../services/invoiceCollectionOwner';
import {
  isAlgaPayFlagEnabled,
  lookupAlgaPayInvoiceHostedLink,
} from '../services/algapay/hostedLinkResolver';
import { isValidAlgaPayHostedUrl } from '../services/algapay/publishPolicy';

export type PayLinkFallbackReason =
  | 'invalid'
  | 'expired'
  | 'not_payable'
  | 'payment_pending'
  | 'unavailable';

export type PayLinkResolution =
  | { kind: 'redirect'; url: string }
  | { kind: 'fallback'; reason: PayLinkFallbackReason; portalUrl: string | null };

export interface PayLinkDeps {
  now: () => Date;
  loadInvoice: (tenantId: string, invoiceId: string) => Promise<InvoiceLinkEligibilityFields | null>;
  /** Active/new provider session URL, or null when none can be produced. May throw. */
  getCheckoutUrl: (tenantId: string, invoiceId: string, options?: { verifyCollection: true }) => Promise<string | null>;
  buildPortalUrl: (tenantId: string, invoiceId: string) => Promise<string | null>;
  /** Optional overrides for AlgaPay flag & hosted URL lookup (defaults to live flag + DB lookup). */
  isAlgaPayEnabled?: (tenantId: string) => Promise<boolean>;
  getAlgaPayHostedUrl?: (
    tenantId: string,
    invoiceId: string,
  ) => Promise<string | 'pending' | 'expired' | null>;
}

/**
 * Only follow absolute https URLs from the provider (http only outside
 * production, for local emulators). Defense in depth against an open redirect:
 * the URL is never taken from the request.
 */
export function isSafeCheckoutRedirect(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}

const defaultDeps: PayLinkDeps = {
  now: () => new Date(),
  async loadInvoice(tenantId, invoiceId) {
    const knex = await getConnection();
    const row = await tenantDb(knex, tenantId)
      .table('invoices')
      .where({ invoice_id: invoiceId })
      .first<InvoiceLinkEligibilityFields | undefined>(
        'invoice_id', 'status', 'finalized_at', 'invoice_type',
        'total_amount', 'credit_applied', 'payment_method', 'invoice_number_source',
      );
    return row ?? null;
  },
  async getCheckoutUrl(tenantId, invoiceId, options) {
    const paymentService = await getPaymentService(tenantId);
    if (!paymentService) return null;
    if (!(await paymentService.hasEnabledProvider())) return null;
    const link = options
      ? await paymentService.getOrCreatePaymentLink(invoiceId, options)
      : await paymentService.getOrCreatePaymentLink(invoiceId);
    return link?.url ?? null;
  },
  buildPortalUrl: buildPortalInvoiceUrl,
  isAlgaPayEnabled: (tenantId) => isAlgaPayFlagEnabled({ tenantId }),
  async getAlgaPayHostedUrl(tenantId, invoiceId) {
    const lookup = await lookupAlgaPayInvoiceHostedLink(tenantId, invoiceId);
    if (lookup.status === 'ready') return lookup.url;
    if (lookup.status === 'pending') return 'pending';
    if (lookup.status === 'unavailable' && lookup.reason === 'authority_expired') return 'expired';
    return null;
  },
};

export async function resolvePayLink(
  token: string,
  deps: PayLinkDeps = defaultDeps,
): Promise<PayLinkResolution> {
  const verified = verifyPaymentLinkToken(token, deps.now());
  if (!verified.ok) {
    // Tenant is unknown for an unverifiable token, so there is no portal URL to offer.
    return { kind: 'fallback', reason: verified.reason, portalUrl: null };
  }

  const { tenantId, invoiceId } = verified;
  const portalUrl = await deps.buildPortalUrl(tenantId, invoiceId).catch(() => null);
  const fallback = (reason: PayLinkFallbackReason): PayLinkResolution => ({ kind: 'fallback', reason, portalUrl });

  try {
    const invoice = await deps.loadInvoice(tenantId, invoiceId);
    if (!invoice || !isInvoiceLinkEligible(invoice)) return fallback('not_payable');

    // Only a direct-owned invoice may mint a Checkout session. An AlgaPay-owned
    // invoice never calls getCheckoutUrl; when `alga-pay` is enabled it redirects
    // safely to its stored hosted_url (or falls back `unavailable` while pending).
    const checkAlgaPayEnabled = deps.isAlgaPayEnabled ?? defaultDeps.isAlgaPayEnabled!;
    const algaPayEnabled = await checkAlgaPayEnabled(tenantId);
    const { owner, reason } = await resolveInvoiceCollectionOwner({
      tenantId, invoiceId, invoice, skipProviderProbe: true,
      failClosedOnDirectLookupError: algaPayEnabled,
      verifyDelegatedCheckout: true,
      allowDirectCheckoutRecovery: true,
    });
    if (reason === 'algapay-collection-conflict' &&
        await hasProcessingBankDebit(await getConnection(), tenantId, invoiceId)) {
      return fallback('payment_pending');
    }
    if (reason === 'algapay-collection-conflict' || reason === 'provider-error') {
      return fallback('unavailable');
    }
    if (owner === 'algapay') {
      if (!algaPayEnabled) {
        return fallback('not_payable');
      }
      const resolveAlgaPayUrl = deps.getAlgaPayHostedUrl ?? defaultDeps.getAlgaPayHostedUrl!;
      const hostedUrl = await resolveAlgaPayUrl(tenantId, invoiceId);
      if (hostedUrl === 'expired') {
        return fallback('expired');
      }
      if (!hostedUrl || hostedUrl === 'pending') {
        return fallback('unavailable');
      }
      if (!isValidAlgaPayHostedUrl(hostedUrl) || !isSafeCheckoutRedirect(hostedUrl)) {
        logger.error('[billing/payLinkResolver] Rejected unsafe AlgaPay hosted redirect URL', { tenantId, invoiceId });
        return fallback('unavailable');
      }
      return { kind: 'redirect', url: hostedUrl };
    }
    if (owner !== 'direct') return fallback('not_payable');

    const url = algaPayEnabled || reason === 'pinned-direct'
      ? await deps.getCheckoutUrl(tenantId, invoiceId, { verifyCollection: true })
      : await deps.getCheckoutUrl(tenantId, invoiceId);
    if (!url) return fallback('not_payable');
    if (!isSafeCheckoutRedirect(url)) {
      logger.error('[billing/payLinkResolver] Rejected unsafe checkout redirect URL', { tenantId, invoiceId });
      return fallback('unavailable');
    }
    return { kind: 'redirect', url };
  } catch (error) {
    if (error instanceof PaymentLinkError && error.code === 'payment_pending') return fallback('payment_pending');
    logger.error('[billing/payLinkResolver] Failed to resolve payment link', { tenantId, invoiceId, error });
    return fallback('unavailable');
  }
}
