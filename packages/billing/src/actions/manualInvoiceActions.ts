'use server'

import { v4 as uuidv4 } from 'uuid';
import { generateInvoiceNumber } from './invoiceGeneration';
import { InvoiceViewModel, DiscountType, ManualInvoiceSourceLink } from '@alga-psa/types';
import { TaxService } from '../services/taxService';
import { BillingEngine } from '../lib/billing/billingEngine';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import * as invoiceService from '../services/invoiceService';
import { calculateTaxAfterCommit, inCommitHookTransaction, rereadAfterTaxAttempt } from '../lib/tax-provider/calculateAfterCommit';
import Invoice from '../models/invoice';
import { withAuth } from '@alga-psa/auth';
import { getSession } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getAnalyticsAsync } from '../lib/authHelpers';

import { tenantDb, resolveTenantToday } from '@alga-psa/db';
import { getInitialInvoiceTaxSource } from './taxSourceActions';
import { resolveTaxProviderStamp } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import { enqueueInvoiceAutoExport } from '../services/accountingSync/syncProducers';
import { z } from 'zod';
import { InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { invoiceTermSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { resolveInvoiceDates } from '../lib/billing/invoiceDueDate';
import { resolveManualInvoiceCurrency } from '../lib/billing/resolveManualInvoiceCurrency';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import logger from '@alga-psa/core/logger';
import { findLinkedReopenRefusal } from '../lib/algapayLinkedRecords';
import {
  ManualInvoiceError,
  type ManualInvoiceErrorCode,
  type ManualInvoiceFailure,
} from '../errors/manualInvoiceErrors';

export interface ManualInvoiceItem { // Add export
  service_id: string;
  quantity: number;
  description: string;
  rate: number;
  /** Per-line profile override; defaults to the invoice's billing profile. */
  billing_profile_id?: string | null;
  is_discount?: boolean;
  discount_type?: DiscountType;
  applies_to_item_id?: string;
  applies_to_service_id?: string; // Reference a service instead of an item
  tenant?: string; // Make tenant optional to avoid breaking existing code
  /** Sales-order line this charge bills (reconciliation backlink — F047). */
  so_line_id?: string | null;
  /** Per-line tax override (SO lines carry their own tax_rate_id — F045). */
  tax_rate_id?: string | null;
  /** Ticket source record this line claims (quick-invoice-a-ticket). */
  source_link?: ManualInvoiceSourceLink;
}

interface ManualInvoiceRequest {
  clientId: string;
  /**
   * Which of the client's billing profiles this invoice bills. Omitted means
   * the client's default profile, so a client nobody has segmented keeps the
   * behaviour it had before profiles existed.
   */
  billingProfileId?: string | null;
  paymentTermId?: string | null;
  dueDate?: string;
  invoiceNumber?: string;
  items: ManualInvoiceItem[];
  expirationDate?: string; // Add expiration date for prepayments
  isPrepayment?: boolean;
  currency_code?: string;
  /** Support ticket this manual invoice is raised from (quick-invoice-a-ticket). */
  ticket_id?: string;
}

export type ManualInvoiceResult =
  | { success: true; invoice: InvoiceViewModel }
  | ManualInvoiceFailure;

export type ManualInvoiceUpdateResult =
  | { success: true; invoice: InvoiceViewModel }
  | ManualInvoiceFailure
  | { success: false; error: string };

interface ManualInvoiceLogContext {
  tenant: string;
  clientId: string;
  userId: string;
}

function handledManualInvoiceFailure(
  code: Exclude<ManualInvoiceErrorCode, 'UNEXPECTED'>,
  message: string,
  context: ManualInvoiceLogContext,
  params: Record<string, string> = {},
  action = 'generateManualInvoice',
): ManualInvoiceFailure {
  logger.warn(`[${action}] ${code}`, {
    ...context,
    ...params,
  });

  return {
    success: false,
    code,
    params,
    message,
    error: message,
  };
}

function unexpectedManualInvoiceFailure(
  error: unknown,
  context: ManualInvoiceLogContext,
  action = 'generateManualInvoice',
  message = 'Unexpected error generating invoice',
): ManualInvoiceFailure {
  const ref = crypto.randomUUID().slice(0, 8);
  logger.error(`[${action}] UNEXPECTED`, {
    ...context,
    ref,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });

  return {
    success: false,
    code: 'UNEXPECTED',
    params: { ref },
    message,
    error: message,
    ref,
  };
}

function isInvoiceNumberConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const databaseError = error as { code?: string; constraint?: string };
  return databaseError.code === '23505' &&
    databaseError.constraint === 'unique_invoice_number_per_tenant';
}

/**
 * Whether the manual-invoice form should warn that the selected client (and
 * profile) has no address to email the invoice to. Advisory: generation no
 * longer refuses; sending and payment links do.
 */
export const getClientBillingEmailStatus = withAuth(async (
  _user,
  { tenant },
  clientId: string,
  billingProfileId?: string | null,
): Promise<{ hasBillingEmail: boolean }> => {
  const { knex } = await invoiceService.validateSessionAndTenant();
  const client = await invoiceService.getClientDetails(knex, tenant, clientId);
  const validation = await invoiceService.validateClientBillingEmail(
    knex,
    tenant,
    clientId,
    client.client_name,
    billingProfileId?.trim() || null,
  );
  return { hasBillingEmail: validation.valid };
});

export const generateManualInvoice = withAuth(async (
  user,
  { tenant },
  request: ManualInvoiceRequest
): Promise<ManualInvoiceResult> => {
  const { clientId, items, expirationDate, isPrepayment } = request;
  const context: ManualInvoiceLogContext = {
    tenant,
    clientId,
    userId: user.user_id,
  };

  try {
    if (!await hasPermission(user, 'billing', 'create')) {
      return handledManualInvoiceFailure(
        'PERMISSION_DENIED',
        'Permission denied: billing create required',
        context,
      );
    }

    const { session, knex } = await invoiceService.validateSessionAndTenant();
    context.userId = session.user.id;
    const client = await invoiceService.getClientDetails(knex, tenant, clientId);

    const currencyCode = await resolveManualInvoiceCurrency(
      knex,
      tenant,
      client.default_currency_code,
      request.currency_code,
    );

    // Which profile this invoice bills (F095). The pick is validated against the
    // client so a profile that moved in with a merged client can never be billed
    // under the wrong customer. No pick leaves the invoice unattributed and its
    // charges falling through to the client default, exactly as before.
    const billingProfileId = request.billingProfileId?.trim() || null;
    if (billingProfileId) {
      const profile = await tenantDb(knex, tenant).table('client_billing_profiles')
        .where({ billing_profile_id: billingProfileId })
        .first('client_id', 'is_active');
      if (!profile || profile.client_id !== clientId || profile.is_active === false) {
        return handledManualInvoiceFailure(
          'BILLING_PROFILE_NOT_FOUND',
          'The selected billing profile is not available for this client',
          context,
          { billingProfileId },
        );
      }
    }

    const invoiceNumber = request.invoiceNumber?.trim() || await generateInvoiceNumber();
    const invoiceId = uuidv4();
    const taxSource = await getInitialInvoiceTaxSource(clientId);
    if (isActionMessageError(taxSource) || isActionPermissionError(taxSource)) {
      throw new Error(getErrorMessage(taxSource));
    }

    const taxProviderStamp = await resolveTaxProviderStamp(knex, tenant, clientId, taxSource);

    const invoice = {
      invoice_id: invoiceId,
      tenant,
      client_id: clientId,
      billing_profile_id: billingProfileId,
      invoice_number: invoiceNumber,
      status: 'draft',
      currency_code: currencyCode,
      subtotal: 0,
      tax: 0,
      total_amount: 0,
      credit_applied: 0,
      is_manual: true,
      is_prepayment: isPrepayment || false,
      // Finalization issues the prepayment credit and reads its expiration
      // from here; when null, the client/default settings decide.
      credit_expiration_date: isPrepayment && expirationDate
        ? new Date(expirationDate).toISOString()
        : null,
      tax_source: taxSource,
      ...taxProviderStamp,
      ticket_id: request.ticket_id ?? null,
    };

    const result = await knex.transaction(async (trx) => {
      const parsedDueDate = z.iso.date().optional().parse(request.dueDate);
      const { invoiceDate, dueDate, billingTerms } = await resolveInvoiceDates(trx, tenant, {
        dueDate: parsedDueDate,
        clientId,
        billingProfileId,
        paymentTermId: request.paymentTermId,
      });
      await tenantDb(trx, tenant).table('invoices').insert({
        ...invoice,
        invoice_date: invoiceDate,
        ...invoiceTermSnapshot(billingTerms!, parsedDueDate ? dueDate : undefined),
        payment_method: billingTerms!.paymentMethod,
      });
      await invoiceService.persistManualInvoiceCharges(
        trx,
        invoiceId,
        billingProfileId
          ? items.map((item) => ({
            ...item,
            billing_profile_id: item.billing_profile_id ?? billingProfileId,
          }))
          : items,
        client,
        session,
        tenant,
      );

      const taxService = new TaxService();
      await invoiceService.calculateAndDistributeTax(
        trx,
        invoiceId,
        client,
        taxService,
        tenant,
      );
      await invoiceService.updateInvoiceTotalsAndRecordTransaction(
        trx,
        invoiceId,
        client,
        tenant,
        invoiceNumber,
        isPrepayment && expirationDate ? expirationDate : undefined,
      );

      const createdInvoice = await Invoice.getFullInvoiceById(trx, tenant, invoiceId);
      const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
      analytics.capture(AnalyticsEvents.INVOICE_GENERATED, {
        invoice_id: invoiceId,
        invoice_number: invoiceNumber,
        client_id: clientId,
        subtotal: createdInvoice.subtotal,
        tax: createdInvoice.tax,
        total_amount: createdInvoice.total_amount,
        item_count: createdInvoice.invoice_charges.length,
        is_manual: true,
        is_prepayment: isPrepayment || false,
      }, session.user.id);

      return {
        success: true as const,
        invoice: createdInvoice,
      };
    });

    const taxAttempt = await calculateTaxAfterCommit(knex, tenant, invoiceId);
    result.invoice = await rereadAfterTaxAttempt(taxAttempt, result.invoice, () =>
      Invoice.getFullInvoiceById(knex, tenant, invoiceId));

    // A delegated-tax draft is ready for the provider as soon as its charges
    // are persisted; enqueue now so the next scheduled cycle exports it without
    // a manual Sync Now. Fire-and-forget: never breaks invoice creation.
    if (result.success) {
      await enqueueInvoiceAutoExport(knex, tenant, result.invoice.invoice_id, { trigger: 'tax_pending' });
    }

    return result;
  } catch (error) {
    if (error instanceof InvalidPaymentTermError) {
      return handledManualInvoiceFailure('INVALID_PAYMENT_TERM', error.message, context);
    }

    if (error instanceof ManualInvoiceError) {
      return handledManualInvoiceFailure(
        error.code,
        error.message,
        context,
        error.params,
      );
    }

    if (isInvoiceNumberConflict(error)) {
      return handledManualInvoiceFailure(
        'INVOICE_NUMBER_CONFLICT',
        'Invoice number must be unique',
        context,
      );
    }

    return unexpectedManualInvoiceFailure(error, context);
  }
});

export const updateManualInvoice = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
  request: ManualInvoiceRequest
): Promise<ManualInvoiceUpdateResult> => {
  if (!await hasPermission(user, 'billing', 'update')) {
    return { success: false, error: 'Permission denied: billing update required' };
  }

  const { session, knex } = await invoiceService.validateSessionAndTenant();
  const { clientId, items } = request;

  // Verify invoice exists and is manual
  const existingInvoice = await tenantDb(knex, tenant).table('invoices')
    .where({
      invoice_id: invoiceId,
      is_manual: true,
      tenant
    })
    .first();

  if (!existingInvoice) {
    return { success: false, error: 'Manual invoice not found. It may have been updated or deleted. Please refresh and try again.' };
  }

  // Get client details
  const client = await invoiceService.getClientDetails(knex, tenant, clientId);
  const currentDate = (await resolveTenantToday(knex, tenant)).toString();
  const billingEngine = new BillingEngine();

  // Replace the charges and recalculate in one transaction: if tax cannot be
  // calculated, the invoice keeps its original charges and totals.
  // The commit hooks run before this resolves, so the tax provider has been asked
  // by the time the invoice is read back.
  try {
    const refusal = await inCommitHookTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, tenant);

      await tenantDb(trx, tenant).table('invoices').where({ invoice_id: invoiceId }).forUpdate().first('invoice_id');
      // Refund notes are fixed records; a source invoice's charges are referenced
      // by its adjustment, so replacing them would fail on the foreign key.
      const linkedRefusal = await findLinkedReopenRefusal(trx, tenant, invoiceId);
      if (linkedRefusal) return linkedRefusal.message;

      // Delete existing items
      await tenantDb(trx, tenant).table('invoice_charges')
        .where({
          invoice_id: invoiceId,
          tenant
        })
        .delete();

      // Insert new items using the dedicated manual service function
      await invoiceService.persistManualInvoiceCharges(
        trx,
        invoiceId,
        items, // Assuming items match ManualInvoiceItemInput structure
        client,
        session,
        tenant
      );

      // Update invoice updated_at timestamp and currency if provided
      await tenantDb(trx, tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .update({
          updated_at: currentDate,
          ...(request.currency_code ? { currency_code: request.currency_code } : {})
        });

      // Recalculate the entire invoice
      await billingEngine.recalculateInvoice(invoiceId, trx, tenant);
    });
    if (refusal) {
      return { success: false, error: refusal };
    }
  } catch (error) {
    const context = { tenant, clientId, userId: session.user.id };
    return error instanceof ManualInvoiceError
      ? handledManualInvoiceFailure(error.code, error.message, context, error.params, 'updateManualInvoice')
      : unexpectedManualInvoiceFailure(error, context, 'updateManualInvoice', 'Unexpected error updating invoice');
  }

  return {
    success: true,
    invoice: await Invoice.getFullInvoiceById(knex, tenant, invoiceId),
  };
});
