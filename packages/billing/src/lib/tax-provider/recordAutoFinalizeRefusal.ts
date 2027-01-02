/**
 * Records, in the invoice's history, why an unattended finalize left a provider
 * invoice as a draft. Nobody was there to see the error, so this is where the
 * reason is shown.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction, writeInvoiceAudit } from '@alga-psa/db';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { ExpectedInvoiceActionError } from '../invoiceDeletionErrors';

/**
 * Writes nothing unless the invoice is still an unfinalized provider draft.
 * Never throws: the invoice is saved and the caller has its own outcome to report.
 */
export async function recordAutoFinalizeRefusal(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  userId: string | null,
  error: unknown,
): Promise<void> {
  const reason = error instanceof ExpectedInvoiceActionError
    ? error.message
    : 'Automatic finalization failed. Finalize the invoice manually.';
  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const invoice = await tenantDb(trx, tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .first('invoice_number', 'status', 'finalized_at', 'tax_provider', 'tax_source');
      if (!invoice || invoice.finalized_at || !isTaxProviderInvoice(invoice)) return;
      const state = { status: invoice.status, finalized_at: null };
      await writeInvoiceAudit(trx, tenant, 'invoice_auto_finalize_refused', {
        invoiceId,
        userId,
        invoiceNumber: invoice.invoice_number,
        before: state,
        after: state,
        extraDetails: { reason },
      });
    });
  } catch (auditError) {
    console.error(`[recordAutoFinalizeRefusal] Could not record why invoice ${invoiceId} is a draft`, auditError);
  }
}
