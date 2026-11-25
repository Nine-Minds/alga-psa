import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AccountingExportLine, InvoiceBundlePresentation } from '@alga-psa/types';
import { applyContractChangeDescriptionSources } from '../lib/billing/contractChangeInvoiceProjection';

type Charge = {
  item_id: string; service_id?: string | null; is_manual?: boolean | null; is_discount?: boolean | null;
  net_amount?: number | string | null; tax_amount?: number | string | null; description?: string | null;
  adjustment_source_kind?: string | null; invoice_id?: string | null;
};

/** Human label for the invoice a mismatched parent sits on; failure path only. */
async function describeInvoiceForCharge(
  db: ReturnType<typeof tenantDb>, charge: Charge,
): Promise<string> {
  try {
    const invoiceId = charge.invoice_id
      ?? (await db.table('invoice_charges').where({ item_id: charge.item_id }).select('invoice_id').first())?.invoice_id;
    if (!invoiceId) return 'unknown';
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).select('invoice_number').first();
    return (invoice?.invoice_number as string | undefined) ?? String(invoiceId);
  } catch {
    return 'unknown';
  }
}

/** Recurring-seat (per-unit) members are separate sales, so they export under
 * their service name; bundle members keep the line-level text. An explicit
 * contract-line invoice description always wins.
 */
function resolveChildDescription(
  parent: Charge,
  child: { pricing_basis?: string | null; invoice_line_description?: string | null; service_name?: string | null },
): string | null | undefined {
  if (child.invoice_line_description?.trim()) return parent.description;
  if (child.pricing_basis === 'unit' && child.service_name?.trim()) return child.service_name;
  return parent.description;
}

/** Expand only canonical fixed-plan parents, using persisted allocations, never rates.
 * Export batch line identity stays the parent; detail identity identifies remote splits.
 * Ordinary generated/manual charges with missing services remain validation errors.
 */
export async function expandAccountingExportCharges<T extends Charge>(
  knex: Knex, tenant: string, charges: Map<string, T>, lines: AccountingExportLine[],
): Promise<{ charges: Map<string, T>; lines: AccountingExportLine[] }> {
  // A missing parent net amount is an accounting readiness error, not a value
  // to coerce to zero while checking allocation totals. Leave it unexpanded so
  // validation can report the more useful per-line missing-net-amount error.
  const db = tenantDb(knex, tenant);
  let expanded = new Map(charges);
  const hasLegacyAdjustments = typeof knex.schema?.hasTable === 'function'
    && await knex.schema.hasTable('contract_recurring_unit_adjustments');
  const hasSegmentAdjustments = typeof knex.schema?.hasTable === 'function'
    && await knex.schema.hasTable('contract_recurring_unit_adjustment_segments');
  if (hasLegacyAdjustments || hasSegmentAdjustments) {
    const sourceIds = [...charges.values()]
      .filter((charge) => charge.adjustment_source_kind === 'contract_change')
      .map((charge) => charge.item_id);
    if (sourceIds.length) {
      const legacySources = hasLegacyAdjustments
        ? await (() => {
            const sourceQuery = db.table('invoice_charges as c');
            db.tenantJoin(sourceQuery, 'contract_recurring_unit_adjustments as a', 'a.settled_charge_id', 'c.item_id');
            db.tenantJoin(sourceQuery, 'service_catalog as s', 's.service_id', 'a.service_id', { type: 'left' });
            return sourceQuery.whereIn('c.item_id', sourceIds)
              .where('c.adjustment_source_kind', 'contract_change')
              .select('c.item_id', 's.service_name', 'a.service_id', 'a.currency_code',
                'a.adjustment_period_start', 'a.adjustment_period_end', 'a.mid_period_effective_date', 'a.quantity_delta',
                'a.unit_rate_cents', 'a.covered_days', 'a.full_period_days', 'a.amount_cents');
          })()
        : [];
      const segmentSources = hasSegmentAdjustments
        ? await (() => {
            const sourceQuery = db.table('invoice_charges as c');
            db.tenantJoin(sourceQuery, 'contract_recurring_unit_adjustment_segments as a', 'a.settled_charge_id', 'c.item_id');
            db.tenantJoin(sourceQuery, 'service_catalog as s', 's.service_id', 'a.service_id', { type: 'left' });
            return sourceQuery.whereIn('c.item_id', sourceIds)
              .where('c.adjustment_source_kind', 'contract_change')
              .select('c.item_id', 's.service_name', 'a.service_id', 'a.currency_code',
                'a.adjustment_period_start', 'a.adjustment_period_end', 'a.mid_period_effective_date', 'a.segment_end_date', 'a.quantity_delta',
                'a.unit_rate_cents', 'a.covered_days', 'a.full_period_days', 'a.amount_cents');
          })()
        : [];
      const projected = applyContractChangeDescriptionSources([...expanded.values()], [...legacySources, ...segmentSources]);
      expanded = new Map(projected.map((charge) => [charge.item_id, charge]));
    }
  }
  const parents = [...charges.values()].filter(row => row.is_manual === false && !row.service_id && !row.is_discount
    && row.net_amount !== null && row.net_amount !== undefined);
  if (!parents.length) return { charges: expanded, lines };
  const snapshots = await db.table('invoice_charges')
    .whereIn('item_id', parents.map(row => row.item_id))
    .select('item_id', 'bundle_presentation');
  const presentations = new Map<string, InvoiceBundlePresentation | null>(snapshots.map(row => [
    row.item_id,
    typeof row.bundle_presentation === 'string' ? JSON.parse(row.bundle_presentation) : row.bundle_presentation,
  ]));
  const query = db.table('invoice_charge_details as d');
  db.tenantJoin(query, 'invoice_charge_fixed_details as f', 'd.item_detail_id', 'f.item_detail_id');
  db.tenantJoin(query, 'contract_line_service_fixed_config as fc', 'fc.config_id', 'd.config_id', { type: 'left' });
  db.tenantJoin(query, 'contract_line_service_configuration as cfg', 'cfg.config_id', 'd.config_id', { type: 'left' });
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'cfg.contract_line_id', { type: 'left' });
  db.tenantJoin(query, 'service_catalog as s', 's.service_id', 'd.service_id', { type: 'left' });
  const details = await query.whereIn('d.item_id', parents.map(row => row.item_id))
    .select('d.item_id', 'd.item_detail_id', 'd.service_id', 'd.quantity', 'd.rate', 'f.allocated_amount', 'f.tax_amount',
      'fc.pricing_basis', 'cl.invoice_line_description', 's.service_name');
  const result: AccountingExportLine[] = [];
  for (const line of lines) {
    const parent = charges.get(line.document_line_id ?? '');
    const children = parent && parents.includes(parent) ? details.filter(row => row.item_id === parent.item_id) : [];
    if (!parent || !children.length) { result.push(line); continue; }
    const net = children.reduce((sum, row) => sum + Number(row.allocated_amount), 0);
    const tax = children.reduce((sum, row) => sum + Number(row.tax_amount ?? 0), 0);
    if (net !== Number(parent.net_amount) || tax !== Number(parent.tax_amount ?? 0)) {
      // Strict equality protects against dropped or duplicated revenue; name both
      // sides so support can see which level disagrees without reading the rows.
      const invoiceLabel = await describeInvoiceForCharge(db, parent);
      throw new Error(`Fixed-plan allocation totals do not match charge ${parent.item_id} on invoice ${invoiceLabel}: `
        + `parent net ${Number(parent.net_amount)} / tax ${Number(parent.tax_amount ?? 0)}, `
        + `allocations net ${net} / tax ${tax}; repair the invoice before export.`);
    }
    for (const child of children) {
      const amount = Number(child.allocated_amount);
      const taxAmount = Number(child.tax_amount ?? 0);
      const quantity = Number(child.quantity);
      const rate = child.rate == null ? null : Number(child.rate);
      const validQuantity = Number.isFinite(quantity) && quantity > 0;
      const authoritativeQuantity = validQuantity && presentations.get(parent.item_id)?.components?.some(
        component => component.pricingBasis === 'unit' && component.detailItemIds.includes(child.item_detail_id),
      ) === true;
      // Unknown/legacy and bundle-priced members preserve the stored pair only
      // when exact. Only snapshot-confirmed seat pricing may derive a new rate.
      const keepStoredPair = validQuantity && rate !== null && Number.isFinite(rate) && quantity * rate === amount;
      expanded.set(child.item_detail_id, { ...parent, item_id: child.item_detail_id,
        description: resolveChildDescription(parent, child),
        service_id: child.service_id,
        quantity: authoritativeQuantity || keepStoredPair ? quantity : 1,
        unit_price: authoritativeQuantity || keepStoredPair ? rate : amount,
        ...(authoritativeQuantity ? { seat_quantity_authoritative: true } : {}),
        net_amount: amount,
        tax_amount: taxAmount, total_price: amount + taxAmount,
      });
      result.push({
        ...line,
        document_line_id: child.item_detail_id,
        amount_cents: amount + taxAmount,
        payload: {
          ...line.payload,
          metadata: {
            ...line.payload?.metadata,
            allocation_parent_charge_id: parent.item_id,
            allocation_detail_id: child.item_detail_id,
          },
        },
      });
    }
  }
  return { charges: expanded, lines: result };
}
