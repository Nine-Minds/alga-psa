/**
 * Turns a saved credit note into the provider-neutral refund input. Read only:
 * it writes nothing and calls no provider.
 *
 * Unlike `buildTaxableDocument`, credit notes send positive line amounts so the
 * provider records them as a return (`TaxProvider.refund`), use a distinct
 * document code (`<invoiceId>:refund`) that never collides with the draft sale
 * or the credited original invoice, and carry the original invoice's tax date
 * whenever the credit note links to one.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getClientDefaultTaxRegionCode } from '@alga-psa/shared/billingClients';
import { fetchTenantDefaultCompanyLocationRow } from '@alga-psa/tenancy/lib/tenantSupportContact';
import {
  allocateCappedLargestRemainder,
  allocateDiscountsBeforeTax,
  buildDiscountTaxEntities,
  type DiscountPool,
} from '../discountAllocationBeforeTax';
import { discountPoolFromInvoiceRow, resolvePercentageDiscountAmounts } from '../billing/invoiceDiscountPools';
import {
  cleanTaxText,
  fetchClientTaxAddressRow,
  loadTaxCustomer,
  resolveDocumentExemption,
  TAX_ADDRESS_COLUMNS,
  toAddress,
  type TaxDocumentChargeRow,
  type TaxDocumentFixedDetailRow,
  type TaxDocumentServiceRow,
} from './buildTaxableDocument';
import type {
  TaxProviderAddress,
  TaxProviderLine,
  TaxProviderRefundInput,
} from './types';

interface RefundInvoiceRow {
  client_id: string;
  billing_profile_id: string | null;
  currency_code: string | null;
  document_date: string | null;
  refund_origin_leg_id: string | null;
}

interface RefundSourceLine {
  lineId: string;
  charge: TaxDocumentChargeRow;
  serviceId: string | null;
  amount: number;
  quantity: number;
  region: string | null;
  taxable: boolean;
  description: string | null;
  isFixedComponent: boolean;
}

export interface BuildTaxableRefundDocumentOptions {
  /** Explicit original invoice linked by the caller; fails fast if missing. */
  originalInvoiceId?: string | null;
}

/**
 * Deterministic refund document code distinct from both the draft `SalesInvoice`
 * code (`invoiceId`) and any credited original invoice's code. 43 characters for
 * a UUID, well within AvaTax's 50-character limit.
 */
export function taxProviderRefundDocumentCode(invoiceId: string): string {
  return `${invoiceId}:refund`;
}

async function resolveOriginalInvoiceLink(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  creditNoteDate: string,
  refundOriginLegId: string | null,
  explicitOriginalInvoiceId?: string | null,
): Promise<{
  taxDate: string;
  taxDateSource: 'original_invoice' | 'credit_note';
  originalDocumentCode: string | null;
}> {
  const db = tenantDb(knex, tenant);

  let originalInvoiceId = cleanTaxText(explicitOriginalInvoiceId);

  if (!originalInvoiceId) {
    const effectQuery = db.table('algapay_adjustment_effects as e')
      .where((query) => query
        .where('e.credit_note_invoice_id', invoiceId)
        .orWhere('e.consumed_credit_note_invoice_id', invoiceId))
      .select('a.source_invoice_id')
      .first();
    db.tenantJoin(effectQuery, 'algapay_adjustments as a', 'a.adjustment_id', 'e.adjustment_id');
    const effectLink = (await effectQuery) as { source_invoice_id?: string | null } | undefined;
    originalInvoiceId = cleanTaxText(effectLink?.source_invoice_id);
  }

  if (!originalInvoiceId && refundOriginLegId) {
    const legQuery = db.table('algapay_adjustment_legs as l')
      .where('l.leg_id', refundOriginLegId)
      .select('a.source_invoice_id')
      .first();
    db.tenantJoin(legQuery, 'algapay_adjustments as a', 'a.adjustment_id', 'l.adjustment_id');
    const legLink = (await legQuery) as { source_invoice_id?: string | null } | undefined;
    originalInvoiceId = cleanTaxText(legLink?.source_invoice_id);
  }

  if (!originalInvoiceId) {
    return {
      taxDate: creditNoteDate,
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
    };
  }

  if (originalInvoiceId === invoiceId) {
    throw new Error(`Credit note ${invoiceId} cannot link to itself as its original invoice.`);
  }

  const original = await db.table('invoices')
    .where({ invoice_id: originalInvoiceId })
    .first(
      'invoice_id',
      knex.raw(`to_char(invoice_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as document_date`),
    ) as { invoice_id: string; document_date: string | null } | undefined;
  if (!original) {
    throw new Error(`Original invoice ${originalInvoiceId} not found in tenant ${tenant}.`);
  }
  if (!original.document_date) {
    throw new Error(`Original invoice ${originalInvoiceId} has no invoice date.`);
  }

  const originalDocument = await db.table('tax_provider_documents')
    .where({ invoice_id: originalInvoiceId })
    .first('document_code') as { document_code?: string | null } | undefined;

  return {
    taxDate: original.document_date,
    taxDateSource: 'original_invoice',
    originalDocumentCode: cleanTaxText(originalDocument?.document_code) ?? originalInvoiceId,
  };
}

/**
 * Converts credit note charges (manual credits, non-discount negative lines,
 * fixed-plan components, standalone discounts, and mixed positive+negative
 * lines whose net subtotal is negative) into positive return lines summing to
 * the credited subtotal (`-subtotal`).
 */
function buildRefundSourceLines(
  invoiceId: string,
  charges: TaxDocumentChargeRow[],
  fixedDetails: TaxDocumentFixedDetailRow[],
  defaultRegion: string,
): RefundSourceLine[] {
  const detailsByItem = new Map<string, TaxDocumentFixedDetailRow[]>();
  for (const detail of fixedDetails) {
    detailsByItem.set(detail.item_id, [...(detailsByItem.get(detail.item_id) ?? []), detail]);
  }

  const nonDiscountLines: RefundSourceLine[] = charges
    .filter((charge) => charge.is_discount !== true)
    .flatMap((charge): RefundSourceLine[] => {
      const details = detailsByItem.get(charge.item_id);
      const chargeTaxable = charge.is_manual_credit === true
        ? true
        : charge.is_taxable !== false && charge.tax_treatment !== 'non_taxable';
      if (!details) {
        return [{
          lineId: charge.item_id,
          charge,
          serviceId: charge.service_id,
          amount: Number(charge.net_amount ?? 0),
          quantity: Math.abs(Number(charge.quantity)),
          region: charge.tax_region,
          taxable: chargeTaxable,
          description: charge.description,
          isFixedComponent: false,
        }];
      }
      return details.map((detail) => ({
        lineId: detail.item_detail_id,
        charge,
        serviceId: detail.service_id,
        amount: Number(detail.allocated_amount ?? 0),
        quantity: Math.abs(Number(detail.quantity ?? 1)),
        region: detail.tax_region || charge.tax_region,
        taxable: chargeTaxable && (detail.is_taxable ?? charge.is_taxable) !== false,
        description: charge.description,
        isFixedComponent: true,
      }));
    });

  const positiveLines = nonDiscountLines.filter((line) => line.amount > 0);
  const percentageAmounts = resolvePercentageDiscountAmounts(charges);

  const pools: DiscountPool[] = [];
  let extraPositiveOffset = 0;
  for (const charge of charges) {
    if (charge.is_discount !== true) continue;
    const effectiveNet = percentageAmounts.get(charge.item_id) ?? Number(charge.net_amount ?? 0);
    if (effectiveNet < 0) {
      const pool = discountPoolFromInvoiceRow({ ...charge, net_amount: effectiveNet });
      if (pool) pools.push(pool);
    } else if (effectiveNet > 0) {
      extraPositiveOffset += effectiveNet;
    }
  }

  const entities = buildDiscountTaxEntities(
    positiveLines.map((line) => ({
      id: line.lineId,
      itemId: line.charge.item_id,
      amount: line.amount,
      region: line.region,
      taxable: line.taxable,
      serviceId: line.serviceId,
      clientContractId: line.charge.client_contract_id,
    })),
    defaultRegion,
  );
  const allocation = allocateDiscountsBeforeTax({ entities, pools });

  let remainingPositiveTotal = extraPositiveOffset;
  for (const remaining of allocation.taxableAmountById.values()) {
    remainingPositiveTotal += remaining;
  }

  const nonDiscountByItem = new Map<string, RefundSourceLine[]>();
  for (const line of nonDiscountLines) {
    if (line.amount < 0) {
      nonDiscountByItem.set(line.charge.item_id, [
        ...(nonDiscountByItem.get(line.charge.item_id) ?? []),
        { ...line, amount: -line.amount },
      ]);
    }
  }

  // Preserve the invoice's original charge ordering across both negative
  // non-discount lines and unapplied manual-credit / fixed-discount lines.
  const candidates: RefundSourceLine[] = [];
  for (const charge of charges) {
    if (charge.is_discount === true) {
      const unapplied = allocation.unappliedByPool.get(charge.item_id) ?? 0;
      if (unapplied > 0) {
        candidates.push({
          lineId: charge.item_id,
          charge,
          serviceId: charge.service_id,
          amount: unapplied,
          quantity: Math.abs(Number(charge.quantity)),
          region: charge.tax_region,
          // persistManualInvoiceCharges forces is_taxable=false on every manual
          // credit/discount row, so exemption comes from the customer/profile.
          taxable: true,
          description: charge.description,
          isFixedComponent: false,
        });
      }
      continue;
    }
    const own = nonDiscountByItem.get(charge.item_id);
    if (own) candidates.push(...own);
  }

  const totalCandidateAmount = candidates.reduce((sum, line) => sum + line.amount, 0);
  if (remainingPositiveTotal > totalCandidateAmount) {
    throw new Error(
      `Credit note ${invoiceId} has a positive net subtotal (${remainingPositiveTotal - totalCandidateAmount}) and cannot be refunded.`,
    );
  }
  if (remainingPositiveTotal === 0) return candidates;
  if (remainingPositiveTotal === totalCandidateAmount) return [];

  // Absorb any remaining positive lines across the return lines so every line
  // sent to `TaxProvider.refund` stays positive and sums to `-subtotal`.
  const reductions = allocateCappedLargestRemainder(
    remainingPositiveTotal,
    candidates.map((line, index) => ({
      key: line.lineId,
      weight: line.amount,
      cap: line.amount,
      rank: index,
    })),
  );
  return candidates
    .map((line) => ({ ...line, amount: line.amount - (reductions.get(line.lineId) ?? 0) }))
    .filter((line) => line.amount > 0);
}

export async function buildTaxableRefundDocument(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  options: BuildTaxableRefundDocumentOptions = {},
): Promise<TaxProviderRefundInput> {
  const db = tenantDb(knex, tenant);

  const invoice: RefundInvoiceRow | undefined = await db.table('invoices')
    .where({ invoice_id: invoiceId })
    .first(
      'client_id',
      'billing_profile_id',
      'currency_code',
      'refund_origin_leg_id',
      knex.raw(`to_char(invoice_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as document_date`),
    );
  if (!invoice) {
    throw new Error(`Invoice ${invoiceId} not found in tenant ${tenant}.`);
  }
  if (!invoice.document_date) {
    throw new Error(`Invoice ${invoiceId} has no invoice date.`);
  }

  const documentCode = taxProviderRefundDocumentCode(invoiceId);
  const { taxDate, taxDateSource, originalDocumentCode } = await resolveOriginalInvoiceLink(
    knex,
    tenant,
    invoiceId,
    invoice.document_date,
    invoice.refund_origin_leg_id,
    options.originalInvoiceId,
  );
  if (originalDocumentCode && documentCode === originalDocumentCode) {
    throw new Error(`Refund document code ${documentCode} must differ from original document code.`);
  }

  const charges: TaxDocumentChargeRow[] = await db.table('invoice_charges')
    .where({ invoice_id: invoiceId })
    .orderBy([{ column: 'created_at' }, { column: 'item_id' }])
    .select('*');

  const fixedQuery = db.table('invoice_charge_fixed_details as f')
    .whereIn('d.item_id', charges.map((charge) => charge.item_id))
    .orderBy('f.item_detail_id')
    .select(
      'f.item_detail_id',
      'd.item_id',
      'd.service_id',
      'd.quantity',
      'f.allocated_amount',
      'f.is_taxable',
      'f.tax_region',
    );
  db.tenantJoin(fixedQuery, 'invoice_charge_details as d', 'd.item_detail_id', 'f.item_detail_id');
  const fixedDetails = (await fixedQuery) as unknown as TaxDocumentFixedDetailRow[];

  const needsDefaultRegion = charges.some((charge) => !charge.tax_region)
    || fixedDetails.some((detail) => !detail.tax_region);
  const defaultRegion = needsDefaultRegion
    ? (await getClientDefaultTaxRegionCode(knex, tenant, invoice.client_id)) ?? ''
    : '';

  const sourceLines = buildRefundSourceLines(invoiceId, charges, fixedDetails, defaultRegion);

  const serviceIds = [...new Set(sourceLines.flatMap((line) => line.serviceId ?? []))];
  const services: TaxDocumentServiceRow[] = serviceIds.length
    ? await db.table('service_catalog')
      .whereIn('service_id', serviceIds)
      .select('service_id', 'service_name', 'tax_rate_id', 'provider_tax_code')
    : [];
  const serviceById = new Map(services.map((service) => [service.service_id, service]));
  const settings = await db.table('tenant_settings').first('default_provider_tax_code');
  const defaultTaxCode = cleanTaxText(settings?.default_provider_tax_code);

  const { name, identityFor } = await loadTaxCustomer(
    knex,
    tenant,
    invoice.client_id,
    invoice.billing_profile_id,
    sourceLines.map((line) => line.charge.billing_profile_id),
  );
  const identities = sourceLines.map((line) => identityFor(line.charge.billing_profile_id));
  const exemption = resolveDocumentExemption(identities.length ? identities : [identityFor(null)]);

  const customerAddress = toAddress(await fetchClientTaxAddressRow(knex, tenant, invoice.client_id));

  const locationIds = [...new Set(sourceLines.flatMap((line) => line.charge.location_id ?? []))];
  const locations: Array<Record<string, unknown>> = locationIds.length
    ? await db.table('client_locations').whereIn('location_id', locationIds).select(...TAX_ADDRESS_COLUMNS)
    : [];
  const addressByLocation = new Map(locations.map((row) => [row.location_id as string, toAddress(row)]));
  const lineAddress = (locationId: string | null): TaxProviderAddress | null => {
    if (!locationId) return customerAddress;
    if (!addressByLocation.has(locationId)) {
      throw new Error(`Location ${locationId} on invoice ${invoiceId} not found in tenant ${tenant}.`);
    }
    return addressByLocation.get(locationId) ?? customerAddress;
  };

  const lines: TaxProviderLine[] = sourceLines.map((line, index) => {
    const service = line.serviceId ? serviceById.get(line.serviceId) : undefined;
    return {
      lineId: line.lineId,
      itemId: line.charge.item_id,
      amount: line.amount,
      quantity: line.quantity,
      taxCode: cleanTaxText(service?.provider_tax_code) ?? defaultTaxCode,
      isExempt: identities[index].isExempt
        || identities[index].isReverseCharge
        || !line.taxable,
      isReverseCharge: identities[index].isReverseCharge,
      taxRegion: line.region || defaultRegion || null,
      description: (line.isFixedComponent ? service?.service_name : null) ?? line.description,
      address: lineAddress(line.charge.location_id),
    };
  });

  return {
    documentCode,
    currencyCode: invoice.currency_code || 'USD',
    documentDate: invoice.document_date,
    customer: { clientId: invoice.client_id, name },
    exemption,
    sellerAddress: toAddress(await fetchTenantDefaultCompanyLocationRow(knex, tenant, 'billing')),
    customerAddress,
    lines,
    originalDocumentCode,
    taxDate,
    taxDateSource,
  };
}
