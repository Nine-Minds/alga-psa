'use server';

import logger from '@alga-psa/core/logger';
import { algapayTables, createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { isInvoiceLinkEligible } from './invoiceEmailLinkContext';
import { isNumberPendingExternal } from '../services/accountingSync/invoiceNumberSource';
import { buildDurablePaymentUrl } from '../lib/payments/invoicePaymentUrls';
import { getPaymentService } from '../lib/payments/paymentServiceInternal';
import { resolveInitialInvoiceEmailBalance } from '../services/algapay/invoiceDeliveryService';
import { hasProcessingBankDebit } from '../services/directCollectionState';
import { resolveInvoiceCollectionOwner } from '../services/invoiceCollectionOwner';
import { isAlgaPayConfigured } from '../services/algapay/connectionConfig';
import {
  isAlgaPayFlagEnabled,
  lookupAlgaPayInvoiceHostedLink,
} from '../services/algapay/hostedLinkResolver';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
  registerAlgaPayPublishHandlers,
} from '../services/algapay/publishHandlers';
import { createServerAlgaPayOutboundSyncEngine } from '../services/algapay/outboundServerFactory';
import { createAlgaPaySyncHandlerRegistry } from '../services/algapay/syncRegistryCore';

export type InvoicePaymentLinkRefusalReason =
  | 'invoice-not-found'
  | 'invoice-voided'
  | 'invoice-paid'
  | 'invoice-not-finalized'
  | 'invoice-number-pending'
  | 'credit-note'
  | 'nothing-due'
  | 'offline-payment-method'
  | 'online-payments-off'
  | 'algapay-provisioning-pending'
  | 'algapay-payment-pending'
  | 'stripe-checkout-pending'
  | 'algapay-authority-expired'
  | 'algapay-withdrawal-pending'
  | 'algapay-reconciliation-required'
  | 'algapay-balance-refresh-pending'
  | 'no-public-origin'
  | 'link-unavailable';

export type InvoicePaymentLinkResult =
  | { url: string }
  | { reason: InvoicePaymentLinkRefusalReason; message: string };

const REFUSAL_MESSAGES: Record<InvoicePaymentLinkRefusalReason, string> = {
  'invoice-not-found': 'This invoice could not be found.',
  'invoice-voided': 'This invoice has been voided, so it has no payment link.',
  'invoice-paid': 'This invoice is already paid, so it has no payment link.',
  'invoice-not-finalized': 'This invoice has not been finalized yet, so it has no payment link.',
  'invoice-number-pending': 'This invoice is waiting for its invoice number from Xero. Export it to Xero before sharing a payment link.',
  'credit-note': 'A credit note has nothing to pay, so it has no payment link.',
  'nothing-due': 'This invoice has no balance due, so it has no payment link.',
  'offline-payment-method': 'This invoice is billed by a method that is not paid online, so it has no payment link.',
  'online-payments-off': 'Online payments are not enabled for this account, so there is no payment link.',
  'algapay-provisioning-pending': 'The AlgaPay payment link is still being prepared. Please retry in a moment.',
  'stripe-checkout-pending': 'Stripe Checkout is awaiting closure or payment posting for this invoice.',
  'algapay-payment-pending': 'A payment is currently processing for this invoice, so no new payment link is available.',
  'algapay-authority-expired': 'AlgaPay collection authority for this invoice has expired. Reconcile and renew collection authority before sharing a payment link.',
  'algapay-withdrawal-pending': 'AlgaPay collection withdrawal is pending for this invoice, so no active payment link is available.',
  'algapay-reconciliation-required': 'This AlgaPay invoice requires balance reconciliation before a payment link can be shared.',
  'algapay-balance-refresh-pending': 'The amount due changed and the AlgaPay payment link is being refreshed. Please retry in a moment.',
  'link-unavailable': 'The payment link could not be created right now. Please try again.',
  'no-public-origin': 'No public web address is configured for the client portal, so a payment link cannot be built.',
};

function refuse(reason: InvoicePaymentLinkRefusalReason): InvoicePaymentLinkResult {
  return { reason, message: REFUSAL_MESSAGES[reason] };
}

/**
 * The durable `/pay/<token>` URL an invoice email would carry, for the MSP to
 * copy. Same eligibility predicates, URL builder, token type and tenant
 * lifetime as `getInvoiceEmailLinkContext`; an ineligible invoice gets a reason
 * and never a URL.
 */
export const getInvoicePaymentLinkAction = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
): Promise<InvoicePaymentLinkResult | { readonly permissionError: string }> => {
  // Handing out a payable link is what sending the invoice email does, so it
  // takes the same permission as sending.
  if (!await hasPermission(user, 'billing', 'create')) {
    return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
  }

  const { knex } = await createTenantKnex();
  const invoice = await tenantDb(knex, tenant).table('invoices')
    .where({ invoice_id: invoiceId })
    .first();
  if (!invoice) return refuse('invoice-not-found');

  const eligibilityFields = {
    invoice_id: invoice.invoice_id,
    status: invoice.status,
    finalized_at: invoice.finalized_at,
    invoice_type: invoice.invoice_type,
    total_amount: invoice.total_amount,
    credit_applied: invoice.credit_applied,
    payment_method: invoice.payment_method ?? null,
    invoice_number_source: invoice.invoice_number_source ?? null,
  };

  if (!isInvoiceLinkEligible(eligibilityFields)) {
    // Eligibility is decided above; the checks below only name the reason.
    const status = String(invoice.status ?? '').toLowerCase();
    if (status === 'cancelled') return refuse('invoice-voided');
    if (status === 'paid') return refuse('invoice-paid');
    if (invoice.invoice_type === 'credit_note') return refuse('credit-note');
    if (status === 'draft' || !invoice.finalized_at) return refuse('invoice-not-finalized');
    if (isNumberPendingExternal(eligibilityFields)) return refuse('invoice-number-pending');
    return refuse('nothing-due');
  }
  try {
    const algaPayEnabled = await isAlgaPayFlagEnabled({
      tenantId: tenant,
      userId: user.user_id,
    });
    const resolution = await resolveInvoiceCollectionOwner({
      tenantId: tenant,
      invoiceId: invoice.invoice_id,
      invoice: eligibilityFields,
      knex,
      deps: { getPaymentService },
      failClosedOnDirectLookupError: algaPayEnabled,
      verifyDelegatedCheckout: true,
    });
    if (resolution.initialCreditResolved) {
      const balance = await resolveInitialInvoiceEmailBalance(knex, tenant, invoiceId);
      if (balance.held === true) return refuse(balance.reason === 'stripe-checkout-pending' ? balance.reason : 'algapay-provisioning-pending');
      if (balance.balanceDueMinor === 0) return refuse('nothing-due');
    }
    if (resolution.owner === 'offline') return refuse('offline-payment-method');
    if (resolution.owner === 'algapay') {
      if (!algaPayEnabled) {
        return refuse('online-payments-off');
      }
      const lookup = await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoice_id, knex);
      if (lookup.status === 'ready') {
        return { url: lookup.url };
      }
      if (lookup.status === 'pending') {
        return refuse('algapay-provisioning-pending');
      }
      if (lookup.status === 'unavailable') {
        if (lookup.reason === 'payment_pending') return refuse('algapay-payment-pending');
        if (lookup.reason === 'authority_expired') return refuse('algapay-authority-expired');
        if (lookup.reason === 'withdraw_pending') return refuse('algapay-withdrawal-pending');
        if (lookup.reason === 'reconciliation_required') return refuse('algapay-reconciliation-required');
        if (lookup.reason === 'balance_refresh_pending') return refuse('algapay-balance-refresh-pending');
        if (lookup.reason === 'nothing_due') return refuse('nothing-due');
      }
      return refuse('link-unavailable');
    }
    // An initialisation/probe failure surfaces as link-unavailable, as before.
    if (resolution.providerError) throw resolution.providerError;
    if (resolution.reason === 'algapay-collection-conflict') {
      return refuse(await hasProcessingBankDebit(knex, tenant, invoice.invoice_id) ? 'algapay-payment-pending' : 'link-unavailable');
    }
    const paymentService = resolution.paymentService;
    if (resolution.owner !== 'direct' || !paymentService) {
      return refuse('online-payments-off');
    }
    const settings = await paymentService.getPaymentSettings();
    const url = await buildDurablePaymentUrl(tenant, invoice.invoice_id, settings.paymentLinkExpirationHours);
    return url ? { url } : refuse('no-public-origin');
  } catch (error) {
    logger.error('[invoicePaymentLinkActions] Failed to build payment link', { tenant, invoiceId, error });
    return refuse('link-unavailable');
  }
});

/**
 * Permission- and flag-gated retry action for an AlgaPay-delegated invoice whose
 * hosted payment link is still provisioning. Nudges any pending publish command in
 * `algapay_command_outbox` and dispatches one bounded outbox pass, then re-reads
 * the stored `hosted_url` without ever substituting a direct Stripe Checkout session.
 */
export const retryAlgaPayInvoicePaymentLinkAction = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
): Promise<InvoicePaymentLinkResult | { readonly permissionError: string }> => {
  if (!await hasPermission(user, 'billing', 'create')) {
    return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
  }

  const algaPayEnabled = await isAlgaPayFlagEnabled({
    tenantId: tenant,
    userId: user.user_id,
  });
  if (!algaPayEnabled) {
    return refuse('online-payments-off');
  }

  const { knex } = await createTenantKnex();
  const invoice = await tenantDb(knex, tenant).table('invoices')
    .where({ invoice_id: invoiceId })
    .first();
  if (!invoice) return refuse('invoice-not-found');

  const eligibilityFields = {
    invoice_id: invoice.invoice_id,
    status: invoice.status,
    finalized_at: invoice.finalized_at,
    invoice_type: invoice.invoice_type,
    total_amount: invoice.total_amount,
    credit_applied: invoice.credit_applied,
    payment_method: invoice.payment_method ?? null,
    invoice_number_source: invoice.invoice_number_source ?? null,
  };

  if (!isInvoiceLinkEligible(eligibilityFields)) {
    const status = String(invoice.status ?? '').toLowerCase();
    if (status === 'cancelled') return refuse('invoice-voided');
    if (status === 'paid') return refuse('invoice-paid');
    if (invoice.invoice_type === 'credit_note') return refuse('credit-note');
    if (status === 'draft' || !invoice.finalized_at) return refuse('invoice-not-finalized');
    if (isNumberPendingExternal(eligibilityFields)) return refuse('invoice-number-pending');
    return refuse('nothing-due');
  }

  try {
    const resolution = await resolveInvoiceCollectionOwner({
      tenantId: tenant,
      invoiceId: invoice.invoice_id,
      invoice: eligibilityFields,
      knex,
      skipProviderProbe: true,
      failClosedOnDirectLookupError: true,
    });
    if (resolution.owner === 'offline') return refuse('offline-payment-method');
    if (resolution.reason === 'provider-error' || resolution.reason === 'algapay-collection-conflict') {
      return refuse('link-unavailable');
    }
    if (resolution.owner !== 'algapay') return refuse('online-payments-off');

    const initial = await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoice_id, knex);
    if (initial.status === 'ready') {
      return { url: initial.url };
    }
    if (initial.status === 'unavailable') {
      if (initial.reason === 'payment_pending') return refuse('algapay-payment-pending');
      if (initial.reason === 'authority_expired') return refuse('algapay-authority-expired');
      if (initial.reason === 'withdraw_pending') return refuse('algapay-withdrawal-pending');
      if (initial.reason === 'reconciliation_required') return refuse('algapay-reconciliation-required');
      if (initial.reason === 'balance_refresh_pending') return refuse('algapay-balance-refresh-pending');
      if (initial.reason === 'nothing_due') return refuse('nothing-due');
    }
    if (initial.status !== 'pending') {
      return refuse('link-unavailable');
    }

    if (isAlgaPayConfigured()) {
      const now = new Date();
      await algapayTables(knex, tenant)
        .commandOutbox()
        .where({
          connection_id: initial.connectionId,
          delegation_id: initial.delegationId,
          operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
          status: 'pending',
        })
        .update({ next_attempt_at: now, updated_at: now } as never);

      const registry = createAlgaPaySyncHandlerRegistry();
      registerAlgaPayPublishHandlers(registry);
      const engine = await createServerAlgaPayOutboundSyncEngine({ tenant, registry });
      await engine.dispatchOutbox(tenant, initial.connectionId, {
        limit: 5,
        operations: [ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH],
      });
    }

    const currentOwner = await resolveInvoiceCollectionOwner({
      tenantId: tenant,
      invoiceId: invoice.invoice_id,
      knex,
      skipProviderProbe: true,
      failClosedOnDirectLookupError: true,
    });
    if (currentOwner.owner !== 'algapay') return refuse('link-unavailable');
    const refreshed = await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoice_id, knex);
    if (refreshed.status === 'ready') {
      return { url: refreshed.url };
    }
    return refuse('algapay-provisioning-pending');
  } catch (error) {
    logger.error('[invoicePaymentLinkActions] Failed to retry AlgaPay payment link provisioning', {
      tenant,
      invoiceId,
      error,
    });
    return refuse('algapay-provisioning-pending');
  }
});
