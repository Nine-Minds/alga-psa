/**
 * Shared invoice-email link context. Deliberately NOT a `'use server'` module:
 * it is only imported by server actions and the invoice-email job handler, and
 * it exports a pure synchronous eligibility predicate, which Next.js forbids in
 * `'use server'` files (only async functions may be exported from those).
 */

import type { Knex } from 'knex';
import { getConnection } from '@alga-psa/db';
import { resolveInitialInvoiceEmailBalance } from '../services/algapay/invoiceDeliveryService';
import logger from '@alga-psa/core/logger';
import { getPaymentService, expireInvoicePaymentLinksForTerminalStatus } from '../lib/payments/paymentServiceInternal';
import { resolveInvoiceCollectionOwner } from '../services/invoiceCollectionOwner';
import {
  isAlgaPayFlagEnabled,
  lookupAlgaPayInvoiceHostedLink,
} from '../services/algapay/hostedLinkResolver';
import { buildDurablePaymentUrl, buildPortalInvoiceUrl } from '../lib/payments/invoicePaymentUrls';
import {
  isInvoiceLinkEligible,
  isInvoiceOnlinePaymentAllowed,
  type InvoiceLinkEligibilityFields,
} from '../lib/payments/invoiceLinkEligibility';

// Public API preserved: the builders and eligibility predicates live in worker-safe lib modules.
export {
  buildDurablePaymentUrl,
  buildPortalInvoiceUrl,
  isInvoiceLinkEligible,
  isInvoiceOnlinePaymentAllowed,
  type InvoiceLinkEligibilityFields,
};

export interface InvoiceEmailLinkContext {
  paymentUrl?: string;
  /** Signed link whose checkout re-verifies current ownership and balance. */
  durablePaymentLink?: boolean;
  portalUrl?: string;
  /** True when the invoice is AlgaPay-owned and its hosted link is still provisioning. */
  paymentLinkPending?: boolean;
  /** True when an outstanding payment suppresses checkout links. */
  paymentPending?: boolean;
  verifiedBalanceDueMinor?: number;
  paidReceiptAmountMinor?: number;
  deliveryHold?: Extract<Awaited<ReturnType<typeof resolveInitialInvoiceEmailBalance>>, { held: true }>;
  /** Retained for server logging when Checkout link creation fails. */
  paymentError?: Error;
}

/**
 * Retires still-active Checkout sessions when an invoice email is being built
 * for an invoice that already reached a terminal status. The email never
 * carries a payment link for a paid/cancelled invoice; this cleanup additionally
 * closes the provider session so an earlier email's link stops working.
 * Best-effort: failures are logged and never affect the email itself.
 */
async function retireLinksForTerminalInvoice(
  tenantId: string,
  invoice: InvoiceLinkEligibilityFields
): Promise<void> {
  const status = (invoice.status ?? '').toLowerCase();
  if (status !== 'paid' && status !== 'cancelled') return;
  try {
    await expireInvoicePaymentLinksForTerminalStatus(tenantId, invoice.invoice_id, status);
  } catch (error) {
    logger.error('[billing/invoiceEmailLinkContext] Failed to retire payment links for terminal invoice', {
      tenantId,
      invoiceId: invoice.invoice_id,
      status,
      error,
    });
  }
}

/**
 * Central link context shared by the direct MSP send action and the scheduled
 * invoice email handler.
 *
 * For an eligible invoice it builds the portal URL first, then, only when a
 * provider is enabled and `paymentLinksInEmails` is true, a durable signed
 * `/pay/<token>` URL whose lifetime is the tenant's `paymentLinkExpirationHours`.
 * No Checkout Session is created here: sessions are minted on click (they only
 * live 24h), so the email can never carry a dying `session.url`. Eligibility and
 * provider checks still run. A disabled/unconfigured provider or a token/URL
 * failure yields a portal-only email; the failure is retained in `paymentError`
 * for server logging instead of failing delivery.
 */
export async function getInvoiceEmailLinkContext(
  tenantId: string,
  invoice: InvoiceLinkEligibilityFields,
  options: { knex?: unknown } = {},
): Promise<InvoiceEmailLinkContext> {
  const context: InvoiceEmailLinkContext = {};

  if (!isInvoiceLinkEligible(invoice)) {
    await retireLinksForTerminalInvoice(tenantId, invoice);
    return context;
  }

  const portalUrl = await buildPortalInvoiceUrl(tenantId, invoice.invoice_id);
  if (portalUrl) {
    context.portalUrl = portalUrl;
  }

  // One collection owner decides the link. Offline methods and installs with no
  // enabled provider get the portal link only; AlgaPay-delegated invoices return
  // their stored hosted_url independent of any public PSA origin (when the
  // `alga-pay` flag is enabled) or surface a pending state without falling back
  // to direct Stripe.
  const algaPayEnabled = await isAlgaPayFlagEnabled({ tenantId });
  const resolution = await resolveInvoiceCollectionOwner({
    tenantId,
    invoiceId: invoice.invoice_id,
    invoice,
    knex: options.knex,
    deps: { getPaymentService },
    failClosedOnDirectLookupError: algaPayEnabled,
    verifyDelegatedCheckout: true,
    // Preserve legacy signed URLs. The click verifies provider closure before
    // returning a usable Checkout session. Existing delegations stay guarded.
    allowDirectCheckoutRecovery: !algaPayEnabled,
  });

  if (resolution.initialCreditResolved) {
    const knex = typeof options.knex === 'function' ? options.knex as Knex : await getConnection();
    const balance = await resolveInitialInvoiceEmailBalance(knex, tenantId, invoice.invoice_id);
    if (balance.held === true) return { ...context, paymentPending: true, deliveryHold: balance };
    context.verifiedBalanceDueMinor = balance.balanceDueMinor;
    context.paidReceiptAmountMinor = balance.paidReceiptAmountMinor;
    if (balance.balanceDueMinor === 0) return context;
  }

  if (resolution.owner === 'algapay') {
    if (!algaPayEnabled) {
      return context;
    }
    try {
      const lookup = await lookupAlgaPayInvoiceHostedLink(tenantId, invoice.invoice_id, options.knex);
      if (lookup.status === 'ready') {
        context.paymentUrl = lookup.url;
      } else if (lookup.status === 'pending') {
        context.paymentLinkPending = true;
      } else if (lookup.status === 'unavailable' && lookup.reason === 'payment_pending') {
        context.paymentPending = true;
      }
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      context.paymentError = wrapped;
      logger.error('[billing/invoiceEmailLinkContext] Failed to resolve AlgaPay hosted payment link', {
        tenantId,
        invoiceId: invoice.invoice_id,
        error: wrapped,
      });
    }
    return context;
  }

  if (resolution.providerError) {
    const wrapped = resolution.providerError instanceof Error ? resolution.providerError : new Error(String(resolution.providerError));
    context.paymentError = wrapped;
    logger.error('[billing/invoiceEmailLinkContext] Payment service unavailable', {
      tenantId,
      invoiceId: invoice.invoice_id,
      error: wrapped,
    });
    return context;
  }

  if (resolution.owner !== 'direct' || !resolution.paymentService) {
    // CE build, no enabled provider, offline method or non-direct owner: portal-only email.
    return context;
  }

  try {
    const settings = await resolution.paymentService.getPaymentSettings();

    if (settings?.paymentLinksInEmails) {
      try {
        const paymentUrl = await buildDurablePaymentUrl(
          tenantId,
          invoice.invoice_id,
          settings.paymentLinkExpirationHours,
        );
        if (paymentUrl) {
          context.paymentUrl = paymentUrl;
          if (algaPayEnabled) context.durablePaymentLink = true;
        }
      } catch (error) {
        const wrapped = error instanceof Error ? error : new Error(String(error));
        context.paymentError = wrapped;
        logger.error('[billing/invoiceEmailLinkContext] Failed to build durable payment link', {
          tenantId,
          invoiceId: invoice.invoice_id,
          error: wrapped,
        });
      }
    }
  } catch (error) {
    const wrapped = error instanceof Error ? error : new Error(String(error));
    context.paymentError = wrapped;
    logger.error('[billing/invoiceEmailLinkContext] Payment service unavailable', {
      tenantId,
      invoiceId: invoice.invoice_id,
      error: wrapped,
    });
  }

  return context;
}
