import type { Knex } from 'knex';
import { algapayAdjustmentTables, tenantDb } from '@alga-psa/db';
import { numberCreditNote } from '../../lib/negativeInvoiceCredit';
import { queueTaxProviderRefund } from '../../lib/tax-provider/queueRefund';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { minor, sumMinor } from './adjustmentQuoteCalculation';
import type { MatchedRefund } from './adjustmentRefundEvidence';

export async function postConsumedRefundCorrection(
  trx: Knex.Transaction,
  tenant: string,
  { adjustment, attempt }: MatchedRefund,
  amount: number,
  now: Date,
) {
  const ledger = algapayAdjustmentTables(trx, tenant);
  const db = tenantDb(trx, tenant);
  const adjustment_id = adjustment.adjustment_id;
  const sourceInvoiceId = adjustment.source_invoice_id;
  const source = await db.table('invoices')
    .where({ invoice_id: sourceInvoiceId })
    .first('tax_provider', 'tax_source') as { tax_provider?: string | null; tax_source?: string | null } | undefined;
  const sourceUsesTaxProvider = isTaxProviderInvoice(source);
  const allocations = await ledger.componentAllocations().findMany({ adjustment_id, leg_id: attempt.leg_id });
  const components = await ledger.components().findMany({ adjustment_id });
  const sourceItems = new Map(components.map(component => [component.component_id, component.source_item_id]));
  const charges = await db.table('invoice_charges').where({ invoice_id: sourceInvoiceId })
    .whereIn('item_id', [...sourceItems.values()])
    .select(
      ...(sourceUsesTaxProvider
        ? ['item_id', 'description', 'service_id', 'tax_treatment', 'location_id', 'is_taxable', 'tax_region']
        : ['item_id', 'description', 'service_id', 'tax_treatment']),
    );
  const chargesById = new Map(charges.map(charge => [charge.item_id, charge]));
  const lines = allocations.map(part => {
    const itemId = sourceItems.get(part.component_id);
    const original = itemId && chargesById.get(itemId);
    const base = minor(part.discounted_base_minor, 'cash correction base');
    const gross = minor(part.gross_minor, 'cash correction gross');
    const tax = minor(part.tax_minor, 'cash correction tax');
    if (!original || base + tax !== gross ||
      sumMinor(part.tax_components.map(component => minor(component.amount, 'cash correction tax component'))) !== tax) {
      throw new Error('Cash correction does not reconcile to its original invoice charge');
    }
    return {
      description: original.description,
      service_id: part.accounting_dimensions.adjustmentItemId ?? original.service_id,
      tax_treatment: original.tax_treatment,
      ...(sourceUsesTaxProvider
        ? {
          location_id: original.location_id ?? null,
          is_taxable: original.is_taxable,
          tax_region: original.tax_region ?? null,
        }
        : {}),
      quantity: 1,
      unit_price: -base,
      net_amount: -base,
      tax_amount: -tax,
      total_price: -gross,
      is_manual: true,
    };
  });
  if (sumMinor(lines.map(line => -line.total_price)) !== amount) {
    throw new Error('Cash correction components do not reconcile to the confirmed refund');
  }

  const date = now.toISOString().slice(0, 10);
  const ownership = {
    tenant,
    client_id: adjustment.client_id,
    billing_profile_id: adjustment.billing_profile_id,
    currency_code: adjustment.currency_code,
  };
  const [note] = await db.table('invoices').insert({
    ...ownership,
    ...await numberCreditNote(trx, tenant),
    ...(sourceUsesTaxProvider ? { tax_provider: source?.tax_provider, tax_source: 'internal' } : {}),
    total_amount: -amount,
    subtotal: lines.reduce((total, line) => total + line.net_amount, 0),
    tax: lines.reduce((total, line) => total + line.tax_amount, 0),
    status: 'sent',
    is_manual: true,
    finalized_at: date,
    invoice_date: date,
    due_date: date,
  }).returning(['invoice_id', 'invoice_number']);
  await db.table('invoice_charges').insert(lines.map(line => ({ ...line, tenant, invoice_id: note.invoice_id })));

  // This correction is already spent on the source invoice. There is no
  // issuance or tracking row for FIFO, expiry, transfer or restoration.
  const [transaction] = await db.table('transactions').insert({
    ...ownership,
    invoice_id: sourceInvoiceId,
    amount: -amount,
    type: 'price_adjustment',
    status: 'completed',
    description: `Cash refund price correction ${note.invoice_number}`,
    created_at: now,
    metadata: {
      algapay_consumed_credit_note_id: note.invoice_id,
      algapay_adjustment_leg_id: attempt.leg_id,
      components: allocations.map(part => ({
        component_id: part.component_id,
        source_item_id: sourceItems.get(part.component_id),
        gross_minor: Number(part.gross_minor),
        discount_minor: Number(part.discount_minor),
        discounted_base_minor: Number(part.discounted_base_minor),
        tax_minor: Number(part.tax_minor),
        tax_components: part.tax_components,
        accounting_dimensions: part.accounting_dimensions,
      })),
    },
  }).returning('transaction_id');
  const [allocation] = await db.table('credit_allocations').insert({
    tenant,
    invoice_id: sourceInvoiceId,
    billing_profile_id: adjustment.billing_profile_id,
    transaction_id: transaction.transaction_id,
    amount,
    created_at: now,
  }).returning('allocation_id');
  await db.table('invoices').where({ invoice_id: sourceInvoiceId }).update({
    credit_applied: trx.raw('COALESCE(credit_applied, 0) + ?', [amount]),
    updated_at: now,
  });

  // The effect's credit_note_invoice_id is reserved for issuance, so the spent
  // note has its own column. The transaction metadata names it too.
  const [effect] = await ledger.effects().insert({
    adjustment_id,
    leg_id: attempt.leg_id,
    attempt_id: attempt.attempt_id,
    source_effect_key: attempt.leg_id,
    effect_kind: 'consumed_adjustment',
    transaction_id: transaction.transaction_id,
    credit_allocation_id: allocation.allocation_id,
    consumed_credit_note_invoice_id: note.invoice_id,
    amount_minor: amount,
    posted_at: now,
  });

  if (sourceUsesTaxProvider) {
    await queueTaxProviderRefund(trx, tenant, note.invoice_id, {
      originalInvoiceId: sourceInvoiceId,
    });
  }

  return { effect, noteInvoiceId: note.invoice_id as string };
}
