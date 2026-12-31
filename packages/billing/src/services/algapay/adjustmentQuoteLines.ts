import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { AdjustmentSourceLine } from '../../lib/invoiceAdjustmentAllocation';
import { minor, requireEvidence, sumMinor } from './adjustmentQuoteCalculation';

export async function readFinalizedAdjustmentLines(
  trx: Knex.Transaction, tenant: string, invoice: {
    invoice_id: string;
    currency_code: string;
    billing_profile_id: string;
    tax_source: string | null;
    gross: number;
    tax: number;
  },
): Promise<AdjustmentSourceLine[]> {
  const db = tenantDb(trx, tenant);
  const charges = await db.table('invoice_charges').where({ invoice_id: invoice.invoice_id }).orderBy('item_id');
  const detailsQuery = db.table('invoice_charge_details as d').whereIn('d.item_id', charges.map(row => row.item_id));
  db.tenantJoin(detailsQuery, 'invoice_charge_fixed_details as f', 'd.item_detail_id', 'f.item_detail_id');
  const fixedDetails = await detailsQuery.select('d.item_id', 'f.is_taxable', 'f.tax_region', 'f.tax_rate', 'f.tax_amount');
  const sale = charges.filter(row => !row.is_discount);
  const discounts = new Map<string, number>();
  for (const row of charges) {
    requireEvidence(!row.billing_profile_id || row.billing_profile_id === invoice.billing_profile_id,
      'Resolve a finalized line with a different billing profile.');
    if (!row.is_discount) continue;
    const revenue = minor(row.net_amount, 'discount', Number.MIN_SAFE_INTEGER);
    requireEvidence(revenue <= 0 && minor(row.tax_amount, 'discount tax') === 0
      && minor(row.external_tax_amount ?? 0, 'external discount tax') === 0
      && minor(row.total_price, 'discount gross', Number.MIN_SAFE_INTEGER) === revenue,
    'Resolve the source of a signed invoice discount or credit.');
    if (!revenue) continue;
    const targets = sale.filter(line => row.applies_to_item_id ? line.item_id === row.applies_to_item_id
      : !row.applies_to_service_id || line.service_id === row.applies_to_service_id);
    requireEvidence(targets.length === 1, 'Resolve how the original discount was allocated to invoice lines.');
    const itemId = targets[0].item_id;
    discounts.set(itemId, sumMinor([discounts.get(itemId) ?? 0, -revenue]));
  }

  const external = invoice.tax_source === 'external';
  const lines = sale.map((row): AdjustmentSourceLine => {
    const discount = discounts.get(row.item_id) ?? 0;
    const tax = minor(external ? row.external_tax_amount : row.tax_amount, 'finalized line tax');
    const net = minor(row.net_amount, 'finalized line base');
    const revenue = minor(net - discount, 'discounted line base');
    requireEvidence(external || minor(row.total_price, 'finalized line gross') === sumMinor([net, tax]),
      'Reconcile the original gross, tax and discounted base.');

    const taxable = row.tax_treatment === 'taxable' || (row.tax_treatment == null && row.is_taxable === true);
    const exempt = row.tax_treatment === 'non_taxable' || (row.tax_treatment == null && row.is_taxable === false);
    const taxComponents = new Map<string, { taxId: string; amount: number; rate?: string }>();
    let known = false;
    if (external) {
      if (row.external_tax_code && (taxable || tax > 0)) {
        const taxId = `external:${row.external_tax_code}`;
        taxComponents.set(taxId, { taxId, amount: tax, rate: row.external_tax_rate?.toString() });
        known = true;
      }
    } else {
      // Internal posting persists the applied region/rate and its amount,
      // including separate fixed-member tax where available. Current tax
      // configuration cannot safely supply a historical component.
      const members = fixedDetails.filter(detail => detail.item_id === row.item_id);
      const taxRows = members.length ? members : [row];
      known = taxRows.every(detail => {
        const amount = minor(detail.tax_amount, 'original tax component');
        if (amount === 0 && (detail.is_taxable === false || (!members.length && exempt))) return true;
        if (!detail.tax_region || detail.tax_rate == null) return false;
        const rate = String(detail.tax_rate);
        const taxId = `internal:${detail.tax_region}:${rate}`;
        taxComponents.set(taxId, { taxId, rate, amount: sumMinor([taxComponents.get(taxId)?.amount ?? 0, amount]) });
        return true;
      }) && sumMinor([...taxComponents.values()].map(component => component.amount)) === tax;
    }
    const taxes = known ? [...taxComponents.values()].sort((a, b) => a.taxId.localeCompare(b.taxId))
      : tax > 0 ? [{ taxId: `unresolved:${row.item_id}`, amount: tax }] : [];
    const taxTreatment = known && taxes.length ? 'taxable' : exempt && tax === 0 ? 'exempt' : 'unknown';
    return {
      lineId: row.item_id, currency: invoice.currency_code, quantity: String(row.quantity),
      gross: sumMinor([revenue, tax]), revenue, discount, taxes, taxTreatment,
      // Stored net_amount is exclusive of tax. Gross is the persisted net
      // basis plus the original tax, including on imported external invoices.
      pricing: 'exclusive', ...(row.service_id && { serviceId: row.service_id }),
      dimensions: {
        ...(row.location_id && { locationId: row.location_id }),
        ...(row.client_contract_id && { clientContractId: row.client_contract_id }),
        ...(row.so_line_id && { salesOrderLineId: row.so_line_id }),
      },
    };
  });
  requireEvidence(lines.length > 0 && sumMinor(lines.map(line => line.gross)) === invoice.gross
    && sumMinor(lines.flatMap(line => line.taxes.map(tax => tax.amount))) === invoice.tax,
  'Reconcile the finalized invoice total with its original line and tax amounts.');
  return lines;
}
