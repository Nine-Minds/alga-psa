/**
 * Queues the `commit` of a finalizing provider invoice, inside the finalize
 * transaction so the two stand or fall together. No provider call happens here.
 */
import type { Knex } from 'knex';
import { getTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import {
  cancelUnneededTaxCalculations,
  enqueueTaxProviderOperation,
} from '../../repositories/taxProviderOperationRepository';

export interface TaxProviderCommitPayload {
  /** The document version that was finalized; only it may be marked committed. */
  inputVersion: number;
}

/** The caller holds the invoice row lock and has passed the gate under it. */
export async function queueTaxProviderCommit(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<void> {
  const document = await getTaxProviderDocument(trx, tenant, invoiceId);
  if (!document) throw new Error(`Invoice ${invoiceId} has no tax provider document to commit`);

  // The tax is current, so a calculation still queued or stopped has no work
  // left, and the queue would not run the commit past it.
  await cancelUnneededTaxCalculations(trx, tenant, invoiceId);
  const payload: TaxProviderCommitPayload = { inputVersion: document.inputVersion };
  await enqueueTaxProviderOperation(trx, tenant, {
    invoiceId,
    provider: document.provider,
    documentCode: document.documentCode,
    operation: 'commit',
    payload: { ...payload },
  });
}
