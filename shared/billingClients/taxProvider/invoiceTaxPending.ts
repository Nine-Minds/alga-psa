/**
 * The "tax not calculated yet" state of a tax provider invoice, written inside
 * the transaction that saved the draft.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { markTaxProviderDocumentPending } from './documentRepository';
import { enqueueTaxProviderOperation } from './operationRepository';

/**
 * Whether the invoice's tax belongs to a provider. An invoice delegated to the
 * accounting package does not, even if it carries a provider stamp.
 */
export function isTaxProviderInvoice(
  invoice: { tax_provider?: string | null; tax_source?: string | null } | null | undefined,
): boolean {
  return Boolean(invoice?.tax_provider) && (invoice?.tax_source || 'internal') === 'internal';
}

/**
 * Bumps the document version, queues a calculation and clears every tax figure
 * on the invoice's lines, so an old answer cannot be read as this draft's. The
 * zeros mean "not calculated"; the document status says so. Header totals and
 * the ledger are the caller's, as they are after any tax calculation.
 */
export async function markInvoiceTaxPending(
  trx: Knex.Transaction,
  tenant: string,
  invoice: { invoiceId: string; provider: string },
): Promise<void> {
  const { invoiceId, provider } = invoice;
  const db = tenantDb(trx, tenant);
  // The invoice id is stable while a draft's number and contents change.
  const document = { invoiceId, provider, documentCode: invoiceId };

  // First: it locks the document row, which a concurrent write-back also takes.
  await markTaxProviderDocumentPending(trx, tenant, document);
  await enqueueTaxProviderOperation(trx, tenant, { ...document, operation: 'calculate' });
  await db.table('tax_provider_line_results').where({ invoice_id: invoiceId }).del();

  const items: Array<{ item_id: string; net_amount: unknown }> = await db.table('invoice_charges')
    .where({ invoice_id: invoiceId })
    .select('item_id', 'net_amount');
  for (const item of items) {
    await db.table('invoice_charges')
      .where({ item_id: item.item_id })
      .update({ tax_amount: 0, tax_rate: 0, total_price: Number(item.net_amount || 0) });
  }

  const details: Array<{ item_detail_id: string }> = items.length
    ? await db.table('invoice_charge_details')
      .whereIn('item_id', items.map((item) => item.item_id))
      .select('item_detail_id')
    : [];
  if (details.length) {
    await db.table('invoice_charge_fixed_details')
      .whereIn('item_detail_id', details.map((detail) => detail.item_detail_id))
      .update({ tax_amount: 0, tax_rate: 0 });
  }
}

/**
 * Line tax intent for a quote converted to a provider invoice. A quote line is
 * saved non-taxable both when someone unticks it and when its service merely has
 * no Alga tax rate, so the flag is a deliberate choice only where a missing rate
 * cannot explain it: the service has a rate, or there is no service.
 */
export async function providerQuoteLineTaxResolver(
  knex: Knex | Knex.Transaction,
  tenant: string,
  lines: ReadonlyArray<{ service_id?: string | null }>,
): Promise<(line: { service_id?: string | null; is_taxable?: boolean | null }) => {
  is_taxable: boolean;
  tax_treatment: 'taxable' | 'non_taxable';
}> {
  const serviceIds = [...new Set(lines.flatMap((line) => line.service_id ?? []))];
  const rows: Array<{ service_id: string; tax_rate_id: string | null }> = serviceIds.length
    ? await tenantDb(knex, tenant).table('service_catalog')
      .whereIn('service_id', serviceIds)
      .select('service_id', 'tax_rate_id')
    : [];
  const unrated = new Set(rows.filter((row) => !row.tax_rate_id).map((row) => row.service_id));
  return (line) => {
    const taxable = line.is_taxable !== false || Boolean(line.service_id && unrated.has(line.service_id));
    return { is_taxable: taxable, tax_treatment: taxable ? 'taxable' : 'non_taxable' };
  };
}
