'use server';

import type { PaymentDetails, PaymentLinkResult } from '@alga-psa/types';
import { getCurrentUserAsync } from '../lib/authHelpers';
import { PaymentLinkError } from './paymentLinkError';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { isClientUserType } from '@alga-psa/types';
import { findAuthorizedInvoice, hasMspInvoicePermission } from '../lib/invoiceAuthorization';
import { getConfiguredPaymentService, runPaymentServiceCall } from '../lib/payments/paymentServiceInternal';
import {
  getClientIdFromPortalUser,
  getPermittedBillingProfileIdsForPortalUser,
  resolveEffectiveInvoiceBillingProfileId,
} from '../lib/clientPortalAccess';
import { isEnterpriseBuild } from '../services/enterprisePaymentsBridge';
import { resolveInvoiceCollectionOwner } from '../services/invoiceCollectionOwner';
import {
  isAlgaPayFlagEnabled,
  lookupAlgaPayInvoiceHostedLink,
} from '../services/algapay/hostedLinkResolver';
import { ALGAPAY_PROVIDER } from '../services/algapay/types';
import {
  isInvoiceLinkEligible,
} from '../lib/payments/invoiceLinkEligibility';
import { getInvoiceAutopayContextsForTenant, chargeInvoiceWithAutopayNow, type InvoiceAutopayContext } from '../services/autopayBridge';

export type { PaymentLinkErrorCode } from './paymentLinkError';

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
  if (isClientUserType(user.user_type)) {
    const clientId = await getClientIdFromPortalUser(knex, user, tenantId);
    if (!clientId) return {};
    const permittedProfiles = await getPermittedBillingProfileIdsForPortalUser(
      knex,
      tenantId,
      user,
      clientId,
    );
    const rows = await tenantDb(knex, tenantId)
      .table('invoices')
      .where({ client_id: clientId })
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
  } else if (!await hasMspInvoicePermission(user, tenantId, ['billing', 'read'])) {
    return {};
  }
  return getInvoiceAutopayContextsForTenant(tenantId, permittedInvoiceIds);
}

export async function chargeInvoiceAutopayNow(invoiceId: string): Promise<{ success: boolean; error?: string }> {
  const user = await getCurrentUserAsync();
  if (!user || !await hasMspInvoicePermission(user, user.tenant, ['billing', 'update'])) {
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

export async function hasEnabledPaymentProvider(): Promise<boolean> {
  const user = await getCurrentUserAsync();
  if (!user || !await hasMspInvoicePermission(user, user.tenant, ['billing', 'read'])) return false;
  return Boolean(await getConfiguredPaymentService(user.tenant));
}

async function getAuthorizedPaymentInvoice(invoiceId: string) {
  const user = await getCurrentUserAsync();
  if (!user) return null;
  const { knex } = await createTenantKnex(user.tenant);
  const invoice = await findAuthorizedInvoice(knex, user, user.tenant, invoiceId, ['billing', 'read']);
  return invoice ? { user, knex, invoice } : null;
}

/** Resolve the hosted link before probing direct EE providers. */
async function resolveAlgaPayPaymentLink(
  { user, knex, invoice }: NonNullable<Awaited<ReturnType<typeof getAuthorizedPaymentInvoice>>>,
  options: { throwOnPending: boolean; allowDirectCheckoutRecovery?: boolean },
): Promise<{ handled: false; algaPayEnabled?: boolean; verifiedBalanceDue?: number } | { handled: true; result: PaymentLinkResult | null }> {
  const tenantId = user.tenant;
  const invoiceId = invoice.invoice_id;
  // Ineligible invoices (draft, paid, cancelled, void, credit note, nothing due)
  // never receive a payment link.
  if (!isInvoiceLinkEligible(invoice)) {
    return { handled: true, result: null };
  }

  const algaPayEnabled = await isAlgaPayFlagEnabled({
    tenantId,
    userId: user.user_id,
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
  const authorized = await getAuthorizedPaymentInvoice(invoiceId);
  if (!authorized) return null;

  const algaPay = await resolveAlgaPayPaymentLink(authorized, {
    throwOnPending: true,
    allowDirectCheckoutRecovery: true,
  });
  if (algaPay.handled === true) {
    return algaPay.result;
  }

  const configured = await getConfiguredPaymentService(authorized.user.tenant);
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
  const authorized = await getAuthorizedPaymentInvoice(invoiceId);
  if (!authorized) return null;
  const configured = await getConfiguredPaymentService(authorized.user.tenant);
  if (!configured) return null;

  return runPaymentServiceCall('Failed to get payment status', () =>
    configured.service.getInvoicePaymentStatus(invoiceId)
  );
}

export async function getActiveInvoicePaymentLinkUrl(
  invoiceId: string
): Promise<string | null> {
  const authorized = await getAuthorizedPaymentInvoice(invoiceId);
  if (!authorized) return null;

  const algaPay = await resolveAlgaPayPaymentLink(authorized, { throwOnPending: false });
  if (algaPay.handled === true) {
    return algaPay.result?.url ?? null;
  }

  const configured = await getConfiguredPaymentService(authorized.user.tenant);
  if (!configured) return null;

  const link = await runPaymentServiceCall<{ url: string; amount?: number } | null>('Failed to get active payment link', () =>
    algaPay.algaPayEnabled || algaPay.verifiedBalanceDue !== undefined
      ? configured.service.getActivePaymentLink(invoiceId, { verifyCollection: true })
      : configured.service.getActivePaymentLink(invoiceId)
  );
  if (algaPay.verifiedBalanceDue !== undefined && Number(link?.amount) !== algaPay.verifiedBalanceDue) {
    return null;
  }
  return link?.url || null;
}
