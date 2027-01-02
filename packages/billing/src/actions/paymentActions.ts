'use server';

import logger from '@alga-psa/core/logger';
import type { IUserWithRoles, PaymentDetails, PaymentLinkResult } from '@alga-psa/types';
import { getCurrentUserAsync } from '../lib/authHelpers';
import { PaymentLinkError } from './paymentLinkError';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  getClientIdFromPortalUser,
  getPermittedBillingProfileIdsForPortalUser,
  resolveEffectiveInvoiceBillingProfileId,
} from '../lib/clientPortalAccess';
import { isEnterpriseBuild, loadEnterprisePaymentsModule } from '../services/enterprisePaymentsBridge';
import { resolveInvoiceCollectionOwner } from '../services/invoiceCollectionOwner';
import {
  isAlgaPayFlagEnabled,
  lookupAlgaPayInvoiceHostedLink,
} from '../services/algapay/hostedLinkResolver';
import { ALGAPAY_PROVIDER } from '../services/algapay/types';
import {
  isInvoiceLinkEligible,
  type InvoiceLinkEligibilityFields,
} from '../lib/payments/invoiceLinkEligibility';
import { getInvoiceAutopayContextsForTenant, chargeInvoiceWithAutopayNow, type InvoiceAutopayContext } from '../services/autopayBridge';

export type { PaymentLinkErrorCode } from './paymentLinkError';

async function loadEnterprisePayments(): Promise<{
  PaymentService: any;
  createStripePaymentProvider: any;
} | null> {
  try {
    const mod = await loadEnterprisePaymentsModule();
    if (!mod) return null;
    return {
      PaymentService: mod.PaymentService,
      createStripePaymentProvider: mod.createStripePaymentProvider,
    };
  } catch (error) {
    if (isEnterpriseBuild()) {
      throw new PaymentLinkError(
        'payment_link_creation_failed',
        'Enterprise payments module failed to load',
        { cause: error }
      );
    }
    logger.debug('[billing/paymentActions] enterprise payments module not available', { error });
    return null;
  }
}

/**
 * Auto-pay status for invoice lists (MSP finalized tab, client portal invoices).
 * Authenticated here; the tenant-trusting bridge is only reached after the
 * invoice ids are narrowed to what this user may see.
 */
export async function getInvoiceAutopayContexts(invoiceIds: string[]): Promise<Record<string, InvoiceAutopayContext>> {
  if (!isEnterpriseBuild() || invoiceIds.length === 0) return {};
  const user = await getCurrentUserAsync();
  if (!user) return {};
  const tenantId = user.tenant;
  const { knex } = await createTenantKnex();
  let permittedInvoiceIds = invoiceIds;
  if (user.user_type === 'client') {
    if (!user.contact_id) return {};
    const contact = await tenantDb(knex, tenantId).table('contacts').where({ contact_name_id: user.contact_id }).first('client_id');
    if (!contact?.client_id) return {};
    const permittedProfiles = await getPermittedBillingProfileIdsForPortalUser(
      knex,
      tenantId,
      user,
      contact.client_id,
    );
    const rows = await tenantDb(knex, tenantId)
      .table('invoices')
      .where({ client_id: contact.client_id })
      .whereIn('invoice_id', invoiceIds)
      .select('invoice_id', 'billing_profile_id', 'client_id');
    if (permittedProfiles) {
      let defaultProfileId: string | null | undefined;
      const allowed: string[] = [];
      for (const row of rows as Array<{ invoice_id: string; billing_profile_id?: string | null; client_id?: string | null }>) {
        let effectiveProfileId = row.billing_profile_id ?? null;
        if (!effectiveProfileId) {
          if (defaultProfileId === undefined) {
            defaultProfileId = await resolveEffectiveInvoiceBillingProfileId(knex, tenantId, row);
          }
          effectiveProfileId = defaultProfileId;
        }
        if (effectiveProfileId && permittedProfiles.has(effectiveProfileId)) {
          allowed.push(row.invoice_id);
        }
      }
      permittedInvoiceIds = allowed;
    } else {
      permittedInvoiceIds = rows.map((row: { invoice_id: string }) => row.invoice_id);
    }
  } else if (!await hasPermission(user, 'billing', 'read')) {
    return {};
  }
  return getInvoiceAutopayContextsForTenant(tenantId, permittedInvoiceIds);
}

export async function chargeInvoiceAutopayNow(invoiceId: string): Promise<{ success: boolean; error?: string }> {
  const user = await getCurrentUserAsync();
  if (!user || user.user_type === 'client' || !await hasPermission(user, 'billing', 'update')) {
    return { success: false, error: 'Permission denied' };
  }
  const { knex } = await createTenantKnex();
  const invoice = await tenantDb(knex, user.tenant).table('invoices').where({ invoice_id: invoiceId }).first('invoice_id');
  if (!invoice) return { success: false, error: 'Invoice not found' };
  const signalled = await chargeInvoiceWithAutopayNow(user.tenant, invoiceId);
  return signalled
    ? { success: true }
    : { success: false, error: 'Auto-pay is not waiting on this invoice; no active workflow received the charge request.' };
}

export async function getPaymentService(tenantId: string): Promise<any | null> {
  if (!isEnterpriseBuild()) return null;

  try {
    const ee = await loadEnterprisePayments();
    if (!ee?.PaymentService) return null;
    return await ee.PaymentService.create(tenantId);
  } catch (error) {
    if (error instanceof PaymentLinkError) {
      throw error;
    }
    logger.error('[billing/paymentActions] PaymentService initialization failed', { tenantId, error });
    throw new PaymentLinkError(
      'payment_link_creation_failed',
      'Payment service failed to initialize',
      { cause: error }
    );
  }
}

/**
 * Runs a payment-service call through the billing action boundary. Any
 * non-`PaymentLinkError` failure (provider, link-creation, or status) is
 * rethrown as a `PaymentLinkError` with the original exception preserved as
 * `cause` for server logs and tests; existing `PaymentLinkError`s pass through
 * untouched. The cause is never serialized to the browser.
 */
async function runPaymentServiceCall(operation: string, fn: () => Promise<any>): Promise<any> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PaymentLinkError) {
      throw error;
    }
    logger.error(`[billing/paymentActions] ${operation}`, { error });
    throw new PaymentLinkError('payment_link_creation_failed', operation, { cause: error });
  }
}

/**
 * Returns the payment service when a provider is enabled for the tenant,
 * or null when payments are intentionally absent (CE build or no enabled
 * provider). EE initialization/link-creation failures surface as a
 * `PaymentLinkError` with the original cause preserved.
 */
async function getConfiguredPaymentService(tenantId: string): Promise<{ service: any } | null> {
  const paymentService = await getPaymentService(tenantId);
  if (!paymentService) return null;

  const hasProvider = await runPaymentServiceCall('Failed to check payment provider', () =>
    paymentService.hasEnabledProvider()
  );
  if (!hasProvider) return null;

  return { service: paymentService };
}

async function getAuthenticatedTenantId(): Promise<string | null> {
  const currentUser = await getCurrentUserAsync();
  if (!currentUser) {
    return null;
  }
  return currentUser.tenant;
}

// LEVERAGE: friction enabled-provider-resolution — hasEnabledPaymentProvider duplicates the
// getConfiguredPaymentService flow (tenant -> service -> provider-check); delegate to it.
export async function hasEnabledPaymentProvider(): Promise<boolean> {
  const tenantId = await getAuthenticatedTenantId();
  if (!tenantId) return false;
  const paymentService = await getPaymentService(tenantId);
  if (!paymentService) return false;

  return runPaymentServiceCall('Failed to check payment provider', () =>
    paymentService.hasEnabledProvider()
  );
}

/**
 * Resolves an AlgaPay-owned invoice's stored hosted payment link before any
 * direct EE provider check runs so Essentials (CE) and no-public-origin
 * deployments work identically without ever creating a direct Stripe session.
 *
 * Enforces tenant-scoped invoice loading, invoice link eligibility, and
 * client-portal ownership (`user_type === 'client'`) so direct `'use server'`
 * calls can never disclose a `hosted_url` for an ineligible or another client's
 * invoice.
 */
async function resolveAlgaPayPaymentLink(
  tenantId: string,
  invoiceId: string,
  options: { currentUser?: IUserWithRoles | null; throwOnPending: boolean; allowDirectCheckoutRecovery?: boolean },
): Promise<{ handled: false; algaPayEnabled?: boolean; verifiedBalanceDue?: number } | { handled: true; result: PaymentLinkResult | null }> {
  const { knex } = await createTenantKnex(tenantId);
  const db = tenantDb(knex, tenantId);
  const invoice = await db
    .table('invoices')
    .where({ invoice_id: invoiceId })
    .first<
      (InvoiceLinkEligibilityFields & { client_id?: string | null; billing_profile_id?: string | null }) | undefined
    >(
      'invoice_id',
      'client_id',
      'billing_profile_id',
      'status',
      'finalized_at',
      'invoice_type',
      'total_amount',
      'credit_applied',
      'payment_method',
      'invoice_number_source',
    );

  if (!invoice) {
    const algaPayEnabled = await isAlgaPayFlagEnabled({
      tenantId,
      userId: options.currentUser?.user_id,
    });
    if (algaPayEnabled) return { handled: true, result: null };
    // Preserve legacy direct behavior for nondelegated invoices.
    const { owner } = await resolveInvoiceCollectionOwner({
      tenantId,
      invoiceId,
      knex,
      skipProviderProbe: true,
      verifyDelegatedCheckout: true,
    });
    return owner === 'direct' ? { handled: false } : { handled: true, result: null };
  }

  // Enforce caller authorization before disclosing any hosted payment link:
  // client-portal callers may only access invoices belonging to their own client,
  // and internal MSP callers must hold `billing:read`.
  if (options.currentUser) {
    if (options.currentUser.user_type === 'client') {
      const clientId = await getClientIdFromPortalUser(knex, options.currentUser, tenantId);
      if (!clientId || invoice.client_id !== clientId) {
        return { handled: true, result: null };
      }
      const permittedProfiles = await getPermittedBillingProfileIdsForPortalUser(
        knex,
        tenantId,
        options.currentUser,
        clientId,
      );
      if (permittedProfiles) {
        const effectiveProfileId = await resolveEffectiveInvoiceBillingProfileId(
          knex,
          tenantId,
          invoice,
        );
        if (!effectiveProfileId || !permittedProfiles.has(effectiveProfileId)) {
          return { handled: true, result: null };
        }
      }
    } else if (!(await hasPermission(options.currentUser, 'billing', 'read'))) {
      return { handled: true, result: null };
    }
  }

  // Ineligible invoices (draft, paid, cancelled, void, credit note, nothing due)
  // never receive a payment link.
  if (!isInvoiceLinkEligible(invoice)) {
    return { handled: true, result: null };
  }

  const algaPayEnabled = await isAlgaPayFlagEnabled({
    tenantId,
    userId: options.currentUser?.user_id,
  });
  const { owner, reason, verifiedBalanceDue } = await resolveInvoiceCollectionOwner({
    tenantId,
    invoiceId,
    invoice,
    knex,
    skipProviderProbe: true,
    failClosedOnDirectLookupError: algaPayEnabled,
    verifyDelegatedCheckout: true,
    allowDirectCheckoutRecovery: options.allowDirectCheckoutRecovery,
  });
  if (reason === 'algapay-collection-conflict' || reason === 'provider-error') {
    if (options.throwOnPending) {
      throw new PaymentLinkError(
        'payment_link_creation_failed',
        'We could not start the payment. Please try again.',
      );
    }
    return { handled: true, result: null };
  }
  if (owner !== 'algapay') {
    // Unknown or held collection never falls through to direct checkout; the flag
    // additionally requires an affirmative direct owner.
    if (owner !== 'direct' && (algaPayEnabled || owner !== 'offline')) return { handled: true, result: null };
    return { handled: false, algaPayEnabled, verifiedBalanceDue };
  }
  if (!algaPayEnabled) {
    return { handled: true, result: null };
  }
  const lookup = await lookupAlgaPayInvoiceHostedLink(tenantId, invoiceId, knex);
  if (lookup.status === 'ready') {
    return {
      handled: true,
      result: {
        paymentLinkId: lookup.delegationId,
        externalLinkId: lookup.remoteRequestId ?? lookup.delegationId,
        url: lookup.url,
        ...(lookup.authorityExpiresAt ? { expiresAt: lookup.authorityExpiresAt } : {}),
        provider: ALGAPAY_PROVIDER,
      },
    };
  }
  if (lookup.status === 'unavailable' && lookup.reason === 'payment_pending') {
    if (options.throwOnPending) {
      throw new PaymentLinkError(
        'algapay_payment_pending',
        'A payment is already processing for this invoice.',
      );
    }
    return { handled: true, result: null };
  }
  if (lookup.status === 'unavailable' && lookup.reason === 'nothing_due') {
    return { handled: true, result: null };
  }
  if (
    lookup.status === 'unavailable' &&
    (lookup.reason === 'balance_refresh_pending' || lookup.reason === 'reconciliation_required')
  ) {
    if (options.throwOnPending) {
      throw new PaymentLinkError(
        'algapay_provisioning_pending',
        'Your payment link is being refreshed for the current amount due. Please try again in a moment.',
      );
    }
    return { handled: true, result: null };
  }
  if (lookup.status === 'pending' && options.throwOnPending) {
    throw new PaymentLinkError(
      'algapay_provisioning_pending',
      'Your payment link is still being prepared. Please try again in a moment.',
    );
  }
  return { handled: true, result: null };
}

export async function getOrCreateInvoicePaymentLink(
  invoiceId: string
): Promise<PaymentLinkResult | null> {
  const currentUser = await getCurrentUserAsync();
  if (!currentUser) return null;

  const algaPay = await resolveAlgaPayPaymentLink(currentUser.tenant, invoiceId, {
    currentUser,
    throwOnPending: true,
    allowDirectCheckoutRecovery: true,
  });
  if (algaPay.handled === true) {
    return algaPay.result;
  }

  const configured = await getConfiguredPaymentService(currentUser.tenant);
  if (!configured) return null;

  return runPaymentServiceCall('Failed to create payment link', () =>
    algaPay.algaPayEnabled || algaPay.verifiedBalanceDue !== undefined
      ? configured.service.getOrCreatePaymentLink(invoiceId, { verifyCollection: true })
      : configured.service.getOrCreatePaymentLink(invoiceId)
  );
}

export async function getOrCreateInvoicePaymentLinkUrl(
  invoiceId: string
): Promise<string | null> {
  const link = await getOrCreateInvoicePaymentLink(invoiceId);
  return link?.url || null;
}

export async function getInvoicePaymentStatus(
  invoiceId: string
): Promise<PaymentDetails | null> {
  const tenantId = await getAuthenticatedTenantId();
  if (!tenantId) return null;
  const configured = await getConfiguredPaymentService(tenantId);
  if (!configured) return null;

  return runPaymentServiceCall('Failed to get payment status', () =>
    configured.service.getInvoicePaymentStatus(invoiceId)
  );
}

export async function getActiveInvoicePaymentLinkUrl(
  invoiceId: string
): Promise<string | null> {
  const currentUser = await getCurrentUserAsync();
  if (!currentUser) return null;

  const algaPay = await resolveAlgaPayPaymentLink(currentUser.tenant, invoiceId, {
    currentUser,
    throwOnPending: false,
  });
  if (algaPay.handled === true) {
    return algaPay.result?.url ?? null;
  }

  const configured = await getConfiguredPaymentService(currentUser.tenant);
  if (!configured) return null;

  const link = await runPaymentServiceCall('Failed to get active payment link', () =>
    algaPay.algaPayEnabled || algaPay.verifiedBalanceDue !== undefined
      ? configured.service.getActivePaymentLink(invoiceId, { verifyCollection: true })
      : configured.service.getActivePaymentLink(invoiceId)
  );
  if (algaPay.verifiedBalanceDue !== undefined && Number(link?.amount) !== algaPay.verifiedBalanceDue) {
    return null;
  }
  return link?.url || null;
}

export async function getInvoicePaymentLinkUrlForEmail(
  tenantId: string,
  invoiceId: string
): Promise<string | null> {
  const algaPay = await resolveAlgaPayPaymentLink(tenantId, invoiceId, {
    throwOnPending: false,
  });
  if (algaPay.handled === true) {
    return algaPay.result?.url ?? null;
  }

  const configured = await getConfiguredPaymentService(tenantId);
  if (!configured) return null;

  const settings = await runPaymentServiceCall('Failed to get payment settings', () =>
    configured.service.getPaymentSettings()
  );
  if (!settings?.paymentLinksInEmails) return null;

  const link = await runPaymentServiceCall('Failed to create payment link', () =>
    algaPay.algaPayEnabled || algaPay.verifiedBalanceDue !== undefined
      ? configured.service.getOrCreatePaymentLink(invoiceId, { verifyCollection: true })
      : configured.service.getOrCreatePaymentLink(invoiceId)
  );
  return link?.url || null;
}

/**
 * Best-effort retirement of active payment links for an invoice that has
 * reached a terminal status (paid/cancelled). Real callers (the portal Pay Now
 * action and the invoice-email link context) invoke this before returning their
 * stable terminal-status outcome so an old Checkout session is expired at the
 * provider. Provider failures never degrade the caller's response: they are
 * logged and leave the links DB-blocked (`expire_pending`) for a later retry.
 */
export async function expireInvoicePaymentLinksForTerminalStatus(
  tenantId: string,
  invoiceId: string,
  status: string
): Promise<void> {
  try {
    const configured = await getConfiguredPaymentService(tenantId);
    if (!configured) return;
    await configured.service.expireActiveLinksForInvoice(invoiceId, 'invoice_not_payable', status);
  } catch (error) {
    logger.error('[billing/paymentActions] Failed to retire payment links for terminal invoice', {
      tenantId,
      invoiceId,
      status,
      error,
    });
  }
}
