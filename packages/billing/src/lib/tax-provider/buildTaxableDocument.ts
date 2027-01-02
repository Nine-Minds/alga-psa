/**
 * Turns a saved invoice into the provider-neutral tax input. Read only: it
 * writes nothing and calls no provider.
 *
 * Line amounts follow `calculateAndDistributeTax` (fixed-plan components,
 * discounts allocated before tax). That path keeps its own code for now.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getClientDefaultTaxRegionCode } from '@alga-psa/shared/billingClients';
import { fetchTenantDefaultCompanyLocationRow } from '@alga-psa/tenancy/lib/tenantSupportContact';
import {
  allocateDiscountsBeforeTax,
  buildDiscountTaxEntities,
  type DiscountPool,
} from '../discountAllocationBeforeTax';
import { discountPoolFromInvoiceRow, resolvePercentageDiscountAmounts } from '../billing/invoiceDiscountPools';
import type {
  TaxProviderAddress,
  TaxProviderDocumentInput,
  TaxProviderExemption,
  TaxProviderLine,
} from './types';

interface InvoiceRow {
  client_id: string;
  billing_profile_id: string | null;
  currency_code: string | null;
  document_date: string | null;
  refund_origin_leg_id?: string | null;
}

export interface TaxDocumentChargeRow {
  item_id: string;
  billing_profile_id: string | null;
  service_id: string | null;
  client_contract_id: string | null;
  location_id: string | null;
  description: string | null;
  quantity: number | string;
  net_amount: number | string | null;
  tax_region: string | null;
  is_taxable: boolean | null;
  tax_treatment?: string | null;
  is_discount: boolean | null;
  is_manual: boolean | null;
  is_manual_credit?: boolean | null;
  discount_type: string | null;
  discount_percentage: number | string | null;
  applies_to_item_id: string | null;
  applies_to_service_id: string | null;
  adjustment_source_kind: string | null;
  adjustment_source_id: string | null;
  manual_line_metadata: unknown;
}

type ChargeRow = TaxDocumentChargeRow;

export interface TaxDocumentFixedDetailRow {
  item_detail_id: string;
  item_id: string;
  service_id: string;
  quantity: number | string | null;
  allocated_amount: number | string | null;
  is_taxable: boolean | null;
  tax_region: string | null;
}

type FixedDetailRow = TaxDocumentFixedDetailRow;

export interface TaxDocumentServiceRow {
  service_id: string;
  service_name: string;
  tax_rate_id: string | null;
  provider_tax_code: string | null;
}

type ServiceRow = TaxDocumentServiceRow;

/** A line before discounts and addresses are applied. */
interface SourceLine {
  lineId: string;
  charge: ChargeRow;
  serviceId: string | null;
  amount: number;
  quantity: number;
  /** The line's own region; empty takes the client's default. */
  region: string | null;
  /** The saved line is taxable. On a provider invoice, false is a deliberate choice. */
  taxable: boolean;
  description: string | null;
}

export const cleanTaxText = (value: unknown): string | null =>
  (typeof value === 'string' && value.trim()) || null;
const text = cleanTaxText;

/** The client's own tax address: billing, then default, as the invoice view resolves it. */
export async function fetchClientTaxAddressRow(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<Record<string, unknown> | undefined> {
  return tenantDb(knex, tenant).table('client_locations')
    .where({ client_id: clientId })
    .where((location) => location.where('is_billing_address', true).orWhere('is_default', true))
    .orderByRaw('is_billing_address DESC NULLS LAST, is_default DESC NULLS LAST, location_id')
    .first(...ADDRESS_COLUMNS);
}

export function toAddress(row: Record<string, unknown> | undefined): TaxProviderAddress | null {
  if (!row) return null;
  const address: TaxProviderAddress = {
    line1: text(row.address_line1),
    line2: text(row.address_line2),
    line3: text(row.address_line3),
    city: text(row.city),
    region: text(row.state_province),
    postalCode: text(row.postal_code),
    countryCode: text(row.country_code),
  };
  return Object.values(address).some(Boolean) ? address : null;
}

export const TAX_ADDRESS_COLUMNS = [
  'location_id',
  'address_line1',
  'address_line2',
  'address_line3',
  'city',
  'state_province',
  'postal_code',
  'country_code',
];
const ADDRESS_COLUMNS = TAX_ADDRESS_COLUMNS;

/** Exemption and reverse charge as one billing profile answers them. */
export interface TaxIdentity {
  isExempt: boolean;
  isReverseCharge: boolean;
  certificateNumber: string | null;
}

interface ProfileRow {
  billing_profile_id: string;
  client_id: string;
  is_default: boolean;
  is_tax_exempt: boolean | null;
  tax_exemption_certificate: string | null;
}

/**
 * Exemption is answered per charge, as charge computation does (`identityFor`
 * in `compute/taxContext.ts`): the charge's billing profile, else the invoice's,
 * else the client's default, with unset fields inherited from the client. One
 * invoice can therefore mix exempt and taxable lines.
 *
 * `calculateAndDistributeTax` checks only the client's flag, so it taxes a rated
 * line on an exempt profile that this document marks exempt.
 *
 * Reverse charge follows the same profile choice: that profile's tax settings
 * row, else the default profile's. A missing row is not created.
 *
 * Read here rather than through `resolveEffectiveBillingIdentity`, which may
 * create the client's default profile.
 */
export async function loadTaxCustomer(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  invoiceProfileId: string | null,
  chargeProfileIds: Array<string | null>,
): Promise<{ name: string; identityFor: (chargeProfileId: string | null) => TaxIdentity }> {
  const db = tenantDb(knex, tenant);
  const client = await db.table('clients')
    .where({ client_id: clientId })
    .first('client_name', 'is_tax_exempt', 'tax_exemption_certificate');
  if (!client) {
    throw new Error(`Client ${clientId} not found in tenant ${tenant}.`);
  }

  const referencedIds = [...new Set([invoiceProfileId, ...chargeProfileIds].flatMap((id) => id ?? []))];
  const profiles: ProfileRow[] = await db.table('client_billing_profiles')
    .where((query) => query
      .whereIn('billing_profile_id', referencedIds)
      .orWhere({ client_id: clientId, is_default: true }))
    .select('billing_profile_id', 'client_id', 'is_default', 'is_tax_exempt', 'tax_exemption_certificate');
  const profileById = new Map(profiles.map((profile) => [profile.billing_profile_id, profile]));
  const missingId = referencedIds.find((id) => !profileById.has(id));
  if (missingId) {
    throw new Error(`Billing profile ${missingId} not found in tenant ${tenant}.`);
  }
  // A referenced profile may be a default too, so match the client as well.
  const defaultProfile = profiles.find((profile) => profile.is_default && profile.client_id === clientId);

  const settings: Array<{ billing_profile_id: string; is_reverse_charge_applicable: boolean | null }> =
    await db.table('client_tax_settings')
      .where({ client_id: clientId })
      .whereIn('billing_profile_id', profiles.map((profile) => profile.billing_profile_id))
      .select('billing_profile_id', 'is_reverse_charge_applicable');
  const reverseChargeByProfile = new Map(
    settings.map((row) => [row.billing_profile_id, Boolean(row.is_reverse_charge_applicable)]),
  );
  const defaultReverseCharge = Boolean(
    defaultProfile && reverseChargeByProfile.get(defaultProfile.billing_profile_id),
  );

  return {
    name: client.client_name,
    identityFor: (chargeProfileId) => {
      const profileId = chargeProfileId ?? invoiceProfileId;
      const profile = profileId ? profileById.get(profileId) : defaultProfile;
      const isExempt = Boolean(profile?.is_tax_exempt ?? client.is_tax_exempt);
      return {
        isExempt,
        isReverseCharge: (profileId ? reverseChargeByProfile.get(profileId) : undefined) ?? defaultReverseCharge,
        certificateNumber: isExempt
          ? text(profile?.tax_exemption_certificate ?? client.tax_exemption_certificate)
          : null,
      };
    },
  };
}

/**
 * The document-wide exemption. Consumers apply it to every line, so it is set
 * only when every line is exempt by client or profile; otherwise the lines carry
 * it. There is one certificate field, so differing certificates leave it null.
 */
export function resolveDocumentExemption(identities: TaxIdentity[]): TaxProviderExemption {
  const isExempt = identities.every((identity) => identity.isExempt);
  const certificates = new Set(identities.map((identity) => identity.certificateNumber));
  return {
    isExempt,
    certificateNumber: isExempt && certificates.size === 1 ? identities[0].certificateNumber : null,
    // Nothing in the schema records an exemption reason category.
    usageCode: null,
  };
}

/** One line per fixed-plan allocation row (never its parent), else one per charge. */
function toSourceLines(charges: ChargeRow[], fixedDetails: FixedDetailRow[]): SourceLine[] {
  const detailsByItem = new Map<string, FixedDetailRow[]>();
  for (const detail of fixedDetails) {
    detailsByItem.set(detail.item_id, [...(detailsByItem.get(detail.item_id) ?? []), detail]);
  }

  return charges
    .filter((charge) => charge.is_discount !== true)
    .flatMap((charge): SourceLine[] => {
      const details = detailsByItem.get(charge.item_id);
      if (!details) {
        return [{
          lineId: charge.item_id,
          charge,
          serviceId: charge.service_id,
          amount: Number(charge.net_amount ?? 0),
          quantity: Number(charge.quantity),
          region: charge.tax_region,
          taxable: charge.is_taxable === true,
          description: charge.description,
        }];
      }
      return details.map((detail) => ({
        lineId: detail.item_detail_id,
        charge,
        serviceId: detail.service_id,
        amount: Number(detail.allocated_amount ?? 0),
        quantity: Number(detail.quantity ?? 1),
        region: detail.tax_region || charge.tax_region,
        // Null inherits from the parent; a non-taxable parent covers every component.
        taxable: charge.is_taxable !== false && (detail.is_taxable ?? charge.is_taxable) === true,
        description: charge.description,
      }));
    });
}

/**
 * Positive line amounts after discounts, by line id. Exempt lines absorb their
 * share. A discount larger than its lines floors them at zero.
 */
function discountedAmounts(
  charges: ChargeRow[],
  lines: SourceLine[],
  defaultRegion: string,
): Map<string, number> {
  const percentageAmounts = resolvePercentageDiscountAmounts(charges);
  const pools = charges
    .filter((charge) => charge.is_discount === true)
    .map((charge) => discountPoolFromInvoiceRow({
      ...charge,
      net_amount: percentageAmounts.get(charge.item_id) ?? charge.net_amount,
    }))
    .filter((pool): pool is DiscountPool => pool !== null);
  if (pools.length === 0) return new Map();

  const entities = buildDiscountTaxEntities(
    lines.map((line) => ({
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

  return allocateDiscountsBeforeTax({ entities, pools }).taxableAmountById;
}

/**
 * Builds the tax provider input for a saved invoice. The document code is the
 * invoice id, which is stable while a draft's number and contents change.
 *
 * Discounts never appear as lines. Negative lines that are not discounts keep
 * their negative amount and are marked exempt: internal calculation neither
 * taxes them nor lets them reduce other lines' taxable base. That flag says
 * "do not calculate tax on this", not that the sale is exempt, so a caller
 * crediting tax back (a wholly negative invoice) cannot use these lines as they
 * are.
 */
export async function buildTaxableDocument(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<TaxProviderDocumentInput> {
  const db = tenantDb(knex, tenant);

  const invoice: InvoiceRow | undefined = await db.table('invoices')
    .where({ invoice_id: invoiceId })
    .first(
      'client_id',
      'billing_profile_id',
      'currency_code',
      // Formatted by the database so neither the host's nor the session's zone
      // can move the day. Invoice dates are stored as UTC calendar days.
      knex.raw(`to_char(invoice_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as document_date`),
    );
  if (!invoice) {
    throw new Error(`Invoice ${invoiceId} not found in tenant ${tenant}.`);
  }
  if (!invoice.document_date) {
    throw new Error(`Invoice ${invoiceId} has no invoice date.`);
  }

  const charges: ChargeRow[] = await db.table('invoice_charges')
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
  const fixedDetails = (await fixedQuery) as unknown as FixedDetailRow[];

  const sourceLines = toSourceLines(charges, fixedDetails);
  const defaultRegion = sourceLines.some((line) => !line.region)
    ? (await getClientDefaultTaxRegionCode(knex, tenant, invoice.client_id)) ?? ''
    : '';
  const amounts = discountedAmounts(charges, sourceLines, defaultRegion);

  const services: ServiceRow[] = await db.table('service_catalog')
    .whereIn('service_id', [...new Set(sourceLines.flatMap((line) => line.serviceId ?? []))])
    .select('service_id', 'service_name', 'tax_rate_id', 'provider_tax_code');
  const serviceById = new Map(services.map((service) => [service.service_id, service]));
  const settings = await db.table('tenant_settings').first('default_provider_tax_code');
  const defaultTaxCode = text(settings?.default_provider_tax_code);

  const { name, identityFor } = await loadTaxCustomer(
    knex,
    tenant,
    invoice.client_id,
    invoice.billing_profile_id,
    sourceLines.map((line) => line.charge.billing_profile_id),
  );
  const identities = sourceLines.map((line) => identityFor(line.charge.billing_profile_id));
  // A document with no lines takes the invoice's own answer.
  const exemption = resolveDocumentExemption(identities.length ? identities : [identityFor(null)]);

  const customerAddress = toAddress(await fetchClientTaxAddressRow(knex, tenant, invoice.client_id));

  const locationIds = [...new Set(sourceLines.flatMap((line) => line.charge.location_id ?? []))];
  const locations: Array<Record<string, unknown>> = locationIds.length
    ? await db.table('client_locations').whereIn('location_id', locationIds).select(...ADDRESS_COLUMNS)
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
    const isFixedComponent = line.lineId !== line.charge.item_id;
    return {
      lineId: line.lineId,
      itemId: line.charge.item_id,
      amount: amounts.get(line.lineId) ?? line.amount,
      quantity: line.quantity,
      taxCode: text(service?.provider_tax_code) ?? defaultTaxCode,
      isExempt: identities[index].isExempt
        || identities[index].isReverseCharge
        || line.amount < 0
        || !line.taxable,
      isReverseCharge: identities[index].isReverseCharge,
      taxRegion: line.region || defaultRegion || null,
      // Components share the bundle's description, so name the service instead.
      description: (isFixedComponent ? service?.service_name : null) ?? line.description,
      address: lineAddress(line.charge.location_id),
    };
  });

  return {
    documentCode: invoiceId,
    currencyCode: invoice.currency_code || 'USD',
    documentDate: invoice.document_date,
    customer: { clientId: invoice.client_id, name },
    exemption,
    sellerAddress: toAddress(await fetchTenantDefaultCompanyLocationRow(knex, tenant, 'billing')),
    customerAddress,
    lines,
  };
}
