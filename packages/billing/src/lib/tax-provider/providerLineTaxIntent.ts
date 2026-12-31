/**
 * Line tax intent for a draft moving from Alga's rates to a tax provider.
 *
 * Without a provider, a line on a service with no tax rate is usually saved
 * non-taxable because there was nothing to tax it with. The provider input reads
 * non-taxable as a deliberate exemption, so those lines become taxable. The same
 * rule as `providerQuoteLineTaxResolver`: the flag stays wherever a missing rate
 * cannot explain it.
 *
 * Still ambiguous, and treated as taxable: "Do not tax" chosen by hand on a line
 * whose service has no rate (or has since lost it), and on a sales order line
 * invoice that was later edited to "Do not tax".
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

interface ChargeRow {
  item_id: string;
  service_id: string | null;
  so_line_id: string | null;
  net_amount: number | string | null;
  is_taxable: boolean | null;
  is_discount: boolean | null;
}

interface DetailRow {
  item_detail_id: string;
  item_id: string;
  service_id: string;
  is_taxable: boolean | null;
}

const TAXABLE = { is_taxable: true, tax_treatment: 'taxable' };

export async function applyProviderLineTaxIntent(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);

  const charges: ChargeRow[] = await db.table('invoice_charges')
    .where({ invoice_id: invoiceId })
    .select('item_id', 'service_id', 'so_line_id', 'net_amount', 'is_taxable', 'is_discount');
  const detailQuery = db.table('invoice_charge_fixed_details as f')
    .whereIn('d.item_id', charges.map((charge) => charge.item_id))
    .select('f.item_detail_id', 'd.item_id', 'd.service_id', 'f.is_taxable');
  db.tenantJoin(detailQuery, 'invoice_charge_details as d', 'd.item_detail_id', 'f.item_detail_id');
  const details = (await detailQuery) as unknown as DetailRow[];

  const serviceIds = [...new Set(
    [...charges, ...details].flatMap((line) => line.service_id ?? []),
  )];
  const services: Array<{ service_id: string }> = await db.table('service_catalog')
    .whereIn('service_id', serviceIds)
    .whereNull('tax_rate_id')
    .select('service_id');
  const unrated = new Set(services.map((service) => service.service_id));

  // A sales order line without a rate never carried a choice (no tax control).
  const soLines: Array<{ so_line_id: string }> = await db.table('sales_order_lines')
    .whereIn('so_line_id', charges.flatMap((charge) => charge.so_line_id ?? []))
    .whereNull('tax_rate_id')
    .select('so_line_id');
  const unchosenSalesLines = new Set(soLines.map((line) => line.so_line_id));

  // A project billing configuration marked non-taxable is a choice.
  const exemptQuery = db.table('project_billing_schedule_entries as e')
    .where({ 'e.invoice_id': invoiceId, 'c.is_taxable': false })
    .select('e.invoice_charge_id');
  db.tenantJoin(exemptQuery, 'project_billing_configs as c', 'c.config_id', 'e.config_id');
  const exempt = new Set(
    ((await exemptQuery) as unknown as Array<{ invoice_charge_id: string }>).map((row) => row.invoice_charge_id),
  );

  const makeTaxable = (itemId: string) => db.table('invoice_charges')
    .where({ item_id: itemId })
    .update(TAXABLE);
  const setDetails = async (rows: DetailRow[], taxable: boolean) => {
    if (!rows.length) return;
    await db.table('invoice_charge_fixed_details')
      .whereIn('item_detail_id', rows.map((row) => row.item_detail_id))
      .update({ is_taxable: taxable });
  };

  for (const charge of charges) {
    // Discounts and credits are never taxed.
    if (charge.is_discount || Number(charge.net_amount ?? 0) < 0 || exempt.has(charge.item_id)) continue;
    const own = details.filter((detail) => detail.item_id === charge.item_id);

    if (!own.length) {
      const unchosen = Boolean(
        (charge.service_id && unrated.has(charge.service_id))
        || (charge.so_line_id && unchosenSalesLines.has(charge.so_line_id)),
      );
      if (charge.is_taxable !== true && unchosen) await makeTaxable(charge.item_id);
      continue;
    }

    // A fixed-plan bundle: its components carry the flags.
    const parentNonTaxable = charge.is_taxable === false;
    // A non-taxable bundle with a taxable component was set on the bundle itself.
    if (parentNonTaxable && own.some((detail) => detail.is_taxable === true)) continue;
    const flipped = own.filter((detail) =>
      unrated.has(detail.service_id)
      && (parentNonTaxable ? detail.is_taxable !== true : detail.is_taxable === false));
    if (!flipped.length) continue;
    if (parentNonTaxable) {
      // The others were covered by the parent; keep them so once it is taxable.
      await setDetails(own.filter((detail) => !flipped.includes(detail)), false);
      await makeTaxable(charge.item_id);
    }
    await setDetails(flipped, true);
  }
}
