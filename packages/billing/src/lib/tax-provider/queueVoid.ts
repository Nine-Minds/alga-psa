/**
 * Queues the `void` of a voided or deleted provider invoice (or cancels queued
 * work for a deleted draft), inside the caller's transaction so the two stand
 * or fall together. No provider call happens here.
 */
import type { Knex } from 'knex';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { getTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import {
  cancelTaxProviderOperationsForInvoice,
  cancelUnneededTaxCalculations,
  enqueueTaxProviderOperation,
} from '../../repositories/taxProviderOperationRepository';
import type { TaxProviderVoidInput } from './types';

export interface TaxProviderVoidPayload {
  reason: TaxProviderVoidInput['reason'];
  invoiceNumber?: string | null;
  clientId?: string | null;
}

export interface QueueTaxProviderVoidInput {
  invoiceId: string;
  reason: TaxProviderVoidInput['reason'];
  invoiceNumber?: string | null;
  clientId?: string | null;
}

/**
 * The caller holds the invoice row lock. Affects only invoices that have a
 * provider document. Waiting or stopped calculations are cancelled so they
 * cannot hold back the void, while every commit (and any running operation)
 * stays ahead of it.
 */
export async function queueTaxProviderVoid(
  trx: Knex.Transaction,
  tenant: string,
  input: QueueTaxProviderVoidInput,
): Promise<void> {
  const document = await getTaxProviderDocument(trx, tenant, input.invoiceId);
  if (!document) return;

  await cancelUnneededTaxCalculations(trx, tenant, input.invoiceId);
  const payload: TaxProviderVoidPayload = {
    reason: input.reason,
    invoiceNumber: input.invoiceNumber ?? null,
    clientId: input.clientId ?? null,
  };
  await enqueueTaxProviderOperation(trx, tenant, {
    invoiceId: input.invoiceId,
    provider: document.provider,
    documentCode: document.documentCode,
    operation: 'void',
    payload: { ...payload },
  });
}

export interface DeletedTaxProviderInvoice {
  invoice_id: string;
  finalized_at?: string | Date | null;
  invoice_number?: string | null;
  client_id?: string | null;
  tax_provider?: string | null;
  tax_source?: string | null;
}

/**
 * Handles a provider invoice being deleted under its row lock, before the
 * invoice row (and its cascading tax_provider_documents row) is removed.
 * Finalized invoices queue a self-contained void; drafts cancel pending and
 * stopped operations without queuing a void.
 */
export async function handleDeletedTaxProviderInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoice: DeletedTaxProviderInvoice,
): Promise<void> {
  if (!isTaxProviderInvoice(invoice)) return;

  if (invoice.finalized_at) {
    await queueTaxProviderVoid(trx, tenant, {
      invoiceId: invoice.invoice_id,
      reason: 'deleted',
      invoiceNumber: invoice.invoice_number ?? null,
      clientId: invoice.client_id ?? null,
    });
    return;
  }

  await cancelTaxProviderOperationsForInvoice(trx, tenant, invoice.invoice_id);
}
