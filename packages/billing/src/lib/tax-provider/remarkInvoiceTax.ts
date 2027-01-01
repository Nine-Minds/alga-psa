/**
 * For draft edits that change a tax input (invoice date, billing profile)
 * without recalculating the invoice's lines.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isTaxProviderInvoice, markInvoiceTaxPending } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { reconcileInvoiceAdjustmentTransaction, recomputeInvoiceHeaderTotals } from '../../services/invoiceService';
import { captureDraftInvoiceMarketplaceEvidenceSnapshotBridge } from '../../services/enterpriseMarketplaceBridge';
import { calculateTaxAfterCommit } from './calculateAfterCommit';

/**
 * Puts a provider draft back to "not calculated": lines, header totals and
 * ledger. The caller holds the invoice row lock, has checked that the row is a
 * provider draft, and runs the after-commit step.
 */
export async function restateProviderDraftPending(
  trx: Knex.Transaction,
  tenant: string,
  invoice: any,
): Promise<void> {
  const invoiceId: string = invoice.invoice_id;
  await markInvoiceTaxPending(trx, tenant, { invoiceId, provider: invoice.tax_provider });
  const totals = await recomputeInvoiceHeaderTotals(trx, invoiceId, tenant);
  await reconcileInvoiceAdjustmentTransaction(trx, tenant, invoice, totals.total_amount);
  await captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(trx, tenant, {
    invoiceId,
    invoice: { ...invoice, ...totals },
  });
}

/** Does nothing unless the invoice is a tax provider draft. */
export async function remarkProviderInvoiceTax(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
  if (!invoice || invoice.status !== 'draft' || invoice.finalized_at || !isTaxProviderInvoice(invoice)) return;

  await restateProviderDraftPending(trx, tenant, invoice);
  await calculateTaxAfterCommit(trx, tenant, invoiceId);
}
