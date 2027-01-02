import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { PaymentLinkError } from '../../actions/paymentLinkError';
import { isEnterpriseBuild, loadEnterprisePaymentsModule } from '../../services/enterprisePaymentsBridge';

async function loadEnterprisePayments() {
  try {
    return await loadEnterprisePaymentsModule();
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
export async function runPaymentServiceCall<T>(operation: string, fn: () => Promise<T>): Promise<T> {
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
export async function getConfiguredPaymentService(tenantId: string): Promise<{ service: any } | null> {
  const paymentService = await getPaymentService(tenantId);
  if (!paymentService) return null;

  const hasProvider = await runPaymentServiceCall('Failed to check payment provider', () =>
    paymentService.hasEnabledProvider()
  );
  if (!hasProvider) return null;

  return { service: paymentService };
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
  if (status !== 'paid' && status !== 'cancelled') return;
  try {
    const { knex } = await createTenantKnex(tenantId);
    const invoice = await tenantDb(knex, tenantId).table('invoices')
      .where({ invoice_id: invoiceId })
      .first('status');
    if (invoice?.status !== status) return;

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
