/**
 * Queues the `refund` of a finalizing provider credit note, inside the caller's
 * transaction so the two stand or fall together. No provider call happens here.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { prepareTaxProviderRefundDocument } from '../../repositories/taxProviderDocumentRepository';
import {
  cancelUnneededTaxCalculations,
  enqueueTaxProviderOperation,
} from '../../repositories/taxProviderOperationRepository';
import { buildTaxableRefundDocument } from './buildTaxableRefundDocument';
import type { TaxProviderRefundInput } from './types';

export interface TaxProviderRefundPayload {
  /** The document version that was finalized; only it may be marked committed. */
  inputVersion: number;
  /** The full refund input so retries and post-delete runs send the same request. */
  refundInput: TaxProviderRefundInput;
}

export interface QueueTaxProviderRefundOptions {
  /** Optional linked original invoice id, overriding automatic link lookup. */
  originalInvoiceId?: string | null;
}

/**
 * Runs inside the credit note's finalization transaction: cancels unneeded draft
 * calculations, records the refund document code and tax-date provenance on
 * `tax_provider_documents`, and enqueues the `refund` operation with its full
 * deterministic payload.
 */
export async function queueTaxProviderRefund(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  options: QueueTaxProviderRefundOptions = {},
): Promise<void> {
  if (!trx.isTransaction) {
    throw new Error('queueTaxProviderRefund requires a transaction');
  }

  const invoice = await tenantDb(trx, tenant)
    .table('invoices')
    .where({ invoice_id: invoiceId })
    .first('tax_provider', 'tax_source') as { tax_provider?: string | null; tax_source?: string | null } | undefined;
  if (!invoice || !isTaxProviderInvoice(invoice)) {
    throw new Error(`Invoice ${invoiceId} is not a tax provider invoice`);
  }
  const provider = invoice.tax_provider as string;

  await cancelUnneededTaxCalculations(trx, tenant, invoiceId);
  const refundInput = await buildTaxableRefundDocument(trx, tenant, invoiceId, {
    originalInvoiceId: options.originalInvoiceId,
  });

  const document = await prepareTaxProviderRefundDocument(trx, tenant, {
    invoiceId,
    provider,
    documentCode: refundInput.documentCode,
    taxDate: refundInput.taxDate,
    taxDateSource: refundInput.taxDateSource,
    originalDocumentCode: refundInput.originalDocumentCode,
  });

  const payload: TaxProviderRefundPayload = {
    inputVersion: document.inputVersion,
    refundInput,
  };
  await enqueueTaxProviderOperation(trx, tenant, {
    invoiceId,
    provider,
    documentCode: refundInput.documentCode,
    operation: 'refund',
    payload: { ...payload },
  });
}
