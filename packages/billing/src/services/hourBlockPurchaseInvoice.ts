import { resolveTaxProviderStamp } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { invoiceTermSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { resolveInvoiceDates, type InvoiceBillingTerms } from '../lib/billing/invoiceDueDate';
import { calculateTaxAfterCommit } from '../lib/tax-provider/calculateAfterCommit';
import * as invoiceService from './invoiceService';
import { createPendingHourBlockForInvoiceCharge } from './pendingHourBlockService';
import { TaxService } from './taxService';

type DbRow = Record<string, any>;

export interface CreateHourBlockPurchaseInvoiceInternalInput {
  trx: Knex.Transaction;
  tenant: string;
  clientId: string;
  serviceId: string;
  hours: number;
  hourlyRate: number;
  expirationDate?: string | Date | null;
  scopeServiceIds?: string[];
  notes?: string | null;
  client: DbRow;
  service: DbRow;
  currencyCode: string;
  dueDate?: string;
  billingTerms?: InvoiceBillingTerms;
  /**
   * Invoice date (YYYY-MM-DD) the due date was derived from. When absent, the
   * tenant-local today is resolved inside the transaction.
   */
  invoiceDate?: string;
  taxSource: unknown;
  invoiceNumber: string;
  createdBy: string | null;
  replenishmentBucketUsageId?: string | null;
}

/**
 * Shared invoice-backed hour-block core. Authenticated purchase actions and
 * system replenishment both use this so the pending-block lifecycle, tax,
 * source-line linkage, and audit inputs cannot drift apart.
 */
export async function createHourBlockPurchaseInvoiceInternal(
  input: CreateHourBlockPurchaseInvoiceInternalInput,
): Promise<{ invoiceId: string; blockId: string; invoiceNumber: string }> {
  const {
    trx,
    tenant,
    clientId,
    serviceId,
    hours,
    hourlyRate,
    expirationDate,
    scopeServiceIds,
    notes,
    client,
    service,
    currencyCode,
    dueDate,
    invoiceDate,
    taxSource,
    invoiceNumber,
    createdBy,
    replenishmentBucketUsageId,
  } = input;
  const sessionLike = { user: { id: createdBy } };
  const invoiceId = uuidv4();
  const totalMinutes = Math.round(hours * 60);
  const purchaseAmount = Math.round(hours * hourlyRate);
  const {
    invoiceDate: resolvedInvoiceDate,
    dueDate: resolvedDueDate,
    billingTerms: resolvedBillingTerms,
  } = await resolveInvoiceDates(trx, tenant, {
    invoiceDate,
    dueDate,
    clientId,
    billingTerms: input.billingTerms,
  });
  const invoice = {
    invoice_id: invoiceId,
    tenant,
    client_id: clientId,
    ...(resolvedBillingTerms
      ? {
          billing_profile_id: resolvedBillingTerms.billingProfileId,
          payment_method: resolvedBillingTerms.paymentMethod,
        }
      : {}),
    invoice_date: resolvedInvoiceDate,
    ...(resolvedBillingTerms
      ? invoiceTermSnapshot(resolvedBillingTerms, dueDate ? resolvedDueDate : undefined)
      : { due_date: resolvedDueDate }),
    invoice_number: invoiceNumber,
    status: 'draft',
    currency_code: currencyCode,
    subtotal: 0,
    tax: 0,
    total_amount: 0,
    credit_applied: 0,
    is_manual: true,
    is_prepayment: false,
    credit_expiration_date: null,
    tax_source: taxSource,
    ...(await resolveTaxProviderStamp(trx, tenant, clientId, taxSource as string)),
  };
  await tenantDb(trx, tenant).table('invoices').insert(invoice);

  await invoiceService.persistManualInvoiceCharges(
    trx,
    invoiceId,
    [{
      service_id: serviceId,
      quantity: hours,
      rate: hourlyRate,
      description: `Prepaid hour block — ${service.service_name}`,
      is_discount: false,
    }],
    client,
    sessionLike as any,
    tenant,
  );

  await invoiceService.calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
  await calculateTaxAfterCommit(trx, tenant, invoiceId);
  await invoiceService.updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, invoiceNumber);

  const purchaseLine = await tenantDb(trx, tenant).table('invoice_charges')
    .where({ invoice_id: invoiceId, tenant, service_id: serviceId })
    .first();
  if (!purchaseLine) throw new Error('Purchase invoice line not found after creation');

  const { blockId } = await createPendingHourBlockForInvoiceCharge(trx, {
    tenant,
    clientId,
    serviceId,
    minutes: totalMinutes,
    hourlyRate,
    purchaseAmount,
    currencyCode,
    invoiceId,
    invoiceChargeId: purchaseLine.item_id,
    expirationDate,
    scopeServiceIds,
    sourceType: 'purchase',
    replenishmentBucketUsageId,
    createdBy,
    notes,
  });
  return { invoiceId, blockId, invoiceNumber };
}
