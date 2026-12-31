import type { AmpEntityType } from '@alga-psa/migration-spec';
import { mapGermanColumns, type GermanColumnMeaning } from '@alga-psa/core/germanColumnNames';
import { CLIENT_NAME_COLUMN, FULL_NAME_COLUMN, MONEY_COLUMN_CURRENCY, spreadsheetMappingTargets } from './mappingTargets';

const MONEY_COLUMNS: ReadonlySet<string> = new Set(Object.keys(MONEY_COLUMN_CURRENCY));
import { isSupportedCurrency } from '@alga-psa/core/formatters';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { streamSpreadsheet } from './parse';

/** Normalized source header -> canonical AMP column (or an engine sentinel). */
type AliasTable = Record<string, string>;

/**
 * Asset aliases, keyed by normalized header. Preserves legacy asset spellings
 * and maps `asset_tag` / `asset tag` onto the canonical `asset_tag` column.
 */
const ASSET_ALIASES: AliasTable = {
  asset_type: 'asset_type_name',
  asset_name: 'name',
  hostname: 'name',
  serial_number: 'serial_number',
  serial: 'serial_number',
  asset_tag: 'asset_tag',
};

/**
 * Contacts aliases. `Name`/`Full Name` map to the engine's full-name transform
 * and client/company/account spellings map to the carried client-name column.
 */
const CONTACT_ALIASES: AliasTable = {
  email: 'email',
  email_address: 'email',
  e_mail: 'email',
  first_name: 'first_name',
  firstname: 'first_name',
  given_name: 'first_name',
  last_name: 'last_name',
  lastname: 'last_name',
  surname: 'last_name',
  family_name: 'last_name',
  phone: 'phone',
  phone_number: 'phone',
  telephone: 'phone',
  mobile: 'phone',
  title: 'title',
  job_title: 'title',
  name: FULL_NAME_COLUMN,
  full_name: FULL_NAME_COLUMN,
  client: CLIENT_NAME_COLUMN,
  client_name: CLIENT_NAME_COLUMN,
  company: CLIENT_NAME_COLUMN,
  company_name: CLIENT_NAME_COLUMN,
  account: CLIENT_NAME_COLUMN,
  account_name: CLIENT_NAME_COLUMN,
  organization: CLIENT_NAME_COLUMN,
};

/** Organization aliases: client/company/account spellings all name the client. */
const ORGANIZATION_ALIASES: AliasTable = {
  client: 'name',
  client_name: 'name',
  company: 'name',
  company_name: 'name',
  account: 'name',
  account_name: 'name',
  organization: 'name',
  website: 'website',
  url: 'website',
  phone: 'phone',
  phone_number: 'phone',
};

/**
 * Product aliases for distributor and price-list exports. Money headers map to
 * the `*_minor` columns; the engine reads those cells as major-unit decimals.
 */
const PRODUCT_ALIASES: AliasTable = {
  product_name: 'name',
  item_name: 'name',
  item: 'name',
  product: 'name',
  title: 'name',
  part_description: 'description',
  item_description: 'description',
  product_description: 'description',
  sku: 'sku',
  item_number: 'sku',
  item_no: 'sku',
  item_id: 'sku',
  part_number: 'sku',
  part_no: 'sku',
  part: 'sku',
  mpn: 'sku',
  manufacturer_part_number: 'sku',
  category: 'category_name',
  product_category: 'category_name',
  product_type: 'category_name',
  uom: 'unit_of_measure',
  unit: 'unit_of_measure',
  unit_of_measure: 'unit_of_measure',
  list_price: 'price_minor',
  msrp: 'price_minor',
  price: 'price_minor',
  sell_price: 'price_minor',
  retail_price: 'price_minor',
  unit_price: 'price_minor',
  currency: 'price_currency',
  price_currency: 'price_currency',
  cost: 'cost_minor',
  unit_cost: 'cost_minor',
  dealer_cost: 'cost_minor',
  buy_price: 'cost_minor',
  cost_currency: 'cost_currency',
  active: 'is_active',
  is_active: 'is_active',
  enabled: 'is_active',
};

/** Vendor price-list aliases: one row per (vendor, product) offer. */
const VENDOR_PRODUCT_ALIASES: AliasTable = {
  vendor: 'vendor_name',
  vendor_name: 'vendor_name',
  supplier: 'vendor_name',
  supplier_name: 'vendor_name',
  distributor: 'vendor_name',
  distributor_name: 'vendor_name',
  sku: 'product_sku',
  our_sku: 'product_sku',
  product_sku: 'product_sku',
  item_number: 'product_sku',
  item_no: 'product_sku',
  part_number: 'product_sku',
  part_no: 'product_sku',
  part: 'product_sku',
  mpn: 'product_sku',
  manufacturer_part_number: 'product_sku',
  vendor_sku: 'vendor_sku',
  vendor_part_number: 'vendor_sku',
  vendor_part_no: 'vendor_sku',
  vendor_item_number: 'vendor_sku',
  supplier_sku: 'vendor_sku',
  supplier_part_number: 'vendor_sku',
  distributor_sku: 'vendor_sku',
  cost: 'unit_cost_minor',
  unit_cost: 'unit_cost_minor',
  dealer_cost: 'unit_cost_minor',
  buy_price: 'unit_cost_minor',
  price: 'unit_cost_minor',
  currency: 'cost_currency',
  cost_currency: 'cost_currency',
  lead_time: 'lead_time_days',
  lead_time_days: 'lead_time_days',
  preferred: 'is_preferred',
  is_preferred: 'is_preferred',
  preferred_vendor: 'is_preferred',
};

/** Service aliases: a services sheet is a price list of non-stock items. */
const SERVICE_ALIASES: AliasTable = {
  service: 'name',
  service_name: 'name',
  name: 'name',
  item_name: 'name',
  item: 'name',
  title: 'name',
  sku: 'sku',
  service_sku: 'sku',
  item_number: 'sku',
  item_no: 'sku',
  service_type: 'service_type_name',
  service_type_name: 'service_type_name',
  category: 'category_name',
  uom: 'unit_of_measure',
  unit: 'unit_of_measure',
  unit_of_measure: 'unit_of_measure',
  description: 'description',
  service_description: 'description',
  active: 'is_active',
  is_active: 'is_active',
  enabled: 'is_active',
};

/** Catalog price aliases: one row per (item, currency). */
const CATALOG_PRICE_ALIASES: AliasTable = {
  item_ref: 'item_ref',
  alga_item_ref: 'item_ref',
  sku: 'sku',
  item_number: 'sku',
  part_number: 'sku',
  name: 'name',
  item_name: 'name',
  service: 'name',
  service_name: 'name',
  product_name: 'name',
  type: 'item_kind',
  kind: 'item_kind',
  item_type: 'item_kind',
  item_kind: 'item_kind',
  service_type: 'service_type_name',
  service_type_name: 'service_type_name',
  currency: 'currency',
  price_currency: 'currency',
  price: 'rate_minor',
  list_price: 'rate_minor',
  sell_price: 'rate_minor',
  unit_price: 'rate_minor',
  rate: 'rate_minor',
};

/**
 * Ticket aliases. The source system's own number is a different thing from
 * Alga's `ticket_number` (which stays under model control), so the familiar
 * spellings resolve to `source_ticket_number`.
 */
const TICKET_ALIASES: AliasTable = {
  ticket_number: 'source_ticket_number',
  ticket_no: 'source_ticket_number',
  ticket_id: 'source_ticket_number',
  number: 'source_ticket_number',
  case_number: 'source_ticket_number',
  subject: 'title',
  summary: 'title',
  description: 'description',
  status: 'status_name',
  priority: 'priority_name',
  category: 'category_name',
};

const ENTITY_ALIASES: Partial<Record<AmpEntityType, AliasTable>> = {
  assets: ASSET_ALIASES,
  contacts: CONTACT_ALIASES,
  organizations: ORGANIZATION_ALIASES,
  products: PRODUCT_ALIASES,
  services: SERVICE_ALIASES,
  catalog_prices: CATALOG_PRICE_ALIASES,
  tickets: TICKET_ALIASES,
  vendor_products: VENDOR_PRODUCT_ALIASES,
};

/** Where the German column names belong. They only fill what the English names leave open. */
const GERMAN_COLUMNS: Partial<Record<AmpEntityType, Partial<Record<GermanColumnMeaning, string>>>> = {
  assets: {
    device: 'name', device_kind: 'asset_type_name', serial_number: 'serial_number', manufacturer: 'manufacturer',
    model: 'model', inventory_number: 'asset_tag', purchased_on: 'purchase_date', warranty_until: 'warranty_ends_on',
  },
  contacts: {
    first_name: 'first_name', last_name: 'last_name', full_name: FULL_NAME_COLUMN, email: 'email', phone: 'phone',
    job_title: 'title', company: CLIENT_NAME_COLUMN,
  },
  locations: {
    site: 'name', street: 'address_line1', street_extra: 'address_line2', postal_code: 'postal_code', city: 'city',
    region: 'region', country_code: 'country_code', phone: 'phone',
  },
  organizations: { company: 'name', website: 'website', phone: 'phone' },
  products: {
    item: 'name', item_number: 'sku', description: 'description', category: 'category_name', unit: 'unit_of_measure',
    sales_price: 'price_minor', price: 'price_minor', cost: 'cost_minor', currency: 'price_currency',
  },
  tickets: {
    subject: 'title', description: 'description', ticket_number: 'source_ticket_number', priority: 'priority_name',
    category: 'category_name', created_at: 'created_at', updated_at: 'updated_at', closed_at: 'closed_at',
  },
  vendor_products: {
    supplier: 'vendor_name', item_number: 'product_sku', supplier_item_number: 'vendor_sku', cost: 'unit_cost_minor',
    price: 'unit_cost_minor', currency: 'cost_currency', lead_time_days: 'lead_time_days',
  },
};

/** Lowercase and collapse spaces/underscores/hyphens into a single underscore. */
function normalizeHeader(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[#.]/g, '')
    .replace(/[\s_-]+/g, '_')
    .replace(/_\((.*?)\)/g, '_$1')
    .replace(/[()]/g, '')
    .replace(/^_+|_+$/g, '');
}

/**
 * Maps canonical and legacy headers per entity; unmatched source columns are
 * preserved as bounded AMP diagnostics. Separator-insensitive, so `First Name`,
 * `first_name`, and `first-name` all resolve to the same target.
 */
export async function inferSpreadsheetMapping(path: string, entityType: AmpEntityType): Promise<Record<string, string>> {
  const { headers, rows } = await streamSpreadsheet(path, {}, 'spreadsheet');
  // Validate row widths without retaining the source rows.
  for await (const _row of rows) { /* parser checks each row */ }
  return inferSpreadsheetMappingFromHeaders(headers, entityType);
}

export function inferSpreadsheetMappingFromHeaders(headers: readonly string[], entityType: AmpEntityType): Record<string, string> {
  // The same fields a mapping is checked against, so that a proposal is never refused for its fields.
  const allowed = new Set(spreadsheetMappingTargets(entityType).map((target) => target.value));
  const aliases = ENTITY_ALIASES[entityType] ?? {};
  const targets = mapGermanColumns(headers, GERMAN_COLUMNS[entityType] ?? {}, (header) => {
    const normalized = normalizeHeader(header);
    // `*_minor` headers are ambiguous in a spreadsheet (cells hold decimal
    // major units), so money columns resolve only through explicit aliases.
    const exact = allowed.has(normalized) && !MONEY_COLUMNS.has(normalized) ? normalized : undefined;
    const target = exact ?? aliases[normalized];
    return target && allowed.has(target) ? target : null;
  });
  return Object.fromEntries(headers.flatMap((header, index) => {
    const target = targets[index];
    return target ? [[header, target]] : [];
  }));
}

/**
 * Targets of the price book profile: one spreadsheet that fans out to products,
 * services and catalog prices. `price:<CCY>` is a price column for one currency
 * (`Price USD`, `Price CAD`, ...), so a sheet can carry several.
 */
export const PRICE_BOOK_TARGETS = [
  'item_kind',
  'item_ref',
  'sku',
  'name',
  'service_type',
  'price',
  'currency',
  'cost',
  'cost_currency',
  'unit_of_measure',
  'description',
  'category',
  'is_active',
] as const;

/**
 * Extended targets enabled when the `marketplace-subscriptions` feature flag is active:
 * separates distributor wholesale/buy costs, suggested retail (MSRP reference
 * only, never published as MSP sell price), and supplier offer identity/terms.
 */
export const MARKETPLACE_PRICE_BOOK_TARGETS = [
  'wholesale_cost',
  'wholesale_currency',
  'suggested_retail',
  'suggested_retail_currency',
  'supplier_vendor',
  'supplier_offer_code',
  'supplier_offer_name',
  'billing_term',
  'commitment_term',
  'cost_effective_date',
] as const;

export type MarketplacePriceBookTarget = (typeof MARKETPLACE_PRICE_BOOK_TARGETS)[number];

export interface PriceBookMappingOptions {
  /** Enable marketplace buy/retail/sell separation and supplier offer targets. */
  includeMarketplace?: boolean;
  /** What the user chose instead of the detected format of a CSV file. */
  format?: Partial<CsvFormat>;
}

export type PriceBookMonetaryDestinationKind =
  | 'wholesale_cost'
  | 'suggested_retail_reference'
  | 'catalog_sell_price';

export interface PriceBookMonetaryDestination {
  header: string;
  target: string;
  destinationKind: PriceBookMonetaryDestinationKind;
  currencyCode: string | null;
  writesToCatalogSellPrice: boolean;
  writesToSupplierOfferCost: boolean;
}

const PRICE_COLUMN_TARGET = /^price:([A-Z]{3})$/;

/** True for a price book target, including `price:<CCY>` of a supported currency. */
export function isPriceBookTarget(target: string, options: PriceBookMappingOptions = {}): boolean {
  if ((PRICE_BOOK_TARGETS as readonly string[]).includes(target)) return true;
  if (
    options.includeMarketplace &&
    (MARKETPLACE_PRICE_BOOK_TARGETS as readonly string[]).includes(target)
  ) {
    return true;
  }
  const match = PRICE_COLUMN_TARGET.exec(target);
  return match !== null && isSupportedCurrency(match[1]);
}

/** The currency of a `price:<CCY>` target, or null for any other target. */
export function priceColumnCurrency(target: string): string | null {
  const match = PRICE_COLUMN_TARGET.exec(target);
  return match ? match[1] : null;
}

/**
 * Describes where each mapped monetary column writes before apply so billing
 * admins can distinguish wholesale buy cost, reference-only suggested retail
 * (MSRP), and published MSP catalogue sell prices.
 */
export function describePriceBookMonetaryDestinations(
  mapping: Record<string, string>
): PriceBookMonetaryDestination[] {
  const destinations: PriceBookMonetaryDestination[] = [];
  for (const [header, target] of Object.entries(mapping)) {
    const currencyPrice = priceColumnCurrency(target);
    if (target === 'price' || currencyPrice !== null) {
      destinations.push({
        header,
        target,
        destinationKind: 'catalog_sell_price',
        currencyCode: currencyPrice,
        writesToCatalogSellPrice: true,
        writesToSupplierOfferCost: false,
      });
      continue;
    }
    if (target === 'wholesale_cost' || target === 'cost') {
      destinations.push({
        header,
        target,
        destinationKind: 'wholesale_cost',
        currencyCode: null,
        writesToCatalogSellPrice: false,
        writesToSupplierOfferCost: true,
      });
      continue;
    }
    if (target === 'suggested_retail') {
      destinations.push({
        header,
        target,
        destinationKind: 'suggested_retail_reference',
        currencyCode: null,
        writesToCatalogSellPrice: false,
        writesToSupplierOfferCost: false,
      });
    }
  }
  return destinations;
}

const PRICE_BOOK_ALIASES: AliasTable = {
  type: 'item_kind',
  kind: 'item_kind',
  item_type: 'item_kind',
  item_kind: 'item_kind',
  item_ref: 'item_ref',
  alga_item_ref: 'item_ref',
  sku: 'sku',
  item_number: 'sku',
  item_no: 'sku',
  item_id: 'sku',
  part_number: 'sku',
  part_no: 'sku',
  part: 'sku',
  mpn: 'sku',
  manufacturer_part_number: 'sku',
  product_name: 'name',
  item_name: 'name',
  item: 'name',
  product: 'name',
  title: 'name',
  name: 'name',
  service: 'name',
  service_name: 'name',
  service_type: 'service_type',
  service_type_name: 'service_type',
  list_price: 'price',
  price: 'price',
  sell_price: 'price',
  unit_price: 'price',
  retail_price: 'price',
  msrp: 'price',
  rate: 'price',
  currency: 'currency',
  price_currency: 'currency',
  cost: 'cost',
  unit_cost: 'cost',
  dealer_cost: 'cost',
  buy_price: 'cost',
  cost_currency: 'cost_currency',
  uom: 'unit_of_measure',
  unit: 'unit_of_measure',
  unit_of_measure: 'unit_of_measure',
  description: 'description',
  part_description: 'description',
  item_description: 'description',
  product_description: 'description',
  category: 'category',
  product_category: 'category',
  active: 'is_active',
  is_active: 'is_active',
  enabled: 'is_active',
};

const MARKETPLACE_PRICE_BOOK_ALIASES: AliasTable = {
  ...PRICE_BOOK_ALIASES,
  // Wholesale / distributor buy price -> supplier offer dated cost evidence
  wholesale: 'wholesale_cost',
  wholesale_cost: 'wholesale_cost',
  wholesale_price: 'wholesale_cost',
  buy_price: 'wholesale_cost',
  buy_cost: 'wholesale_cost',
  dealer_cost: 'wholesale_cost',
  partner_cost: 'wholesale_cost',
  unit_cost: 'wholesale_cost',
  cost: 'wholesale_cost',
  wholesale_currency: 'wholesale_currency',
  buy_currency: 'wholesale_currency',
  cost_currency: 'wholesale_currency',
  // Suggested retail (MSRP) -> labelled reference only, NEVER published as MSP sell price
  msrp: 'suggested_retail',
  suggested_retail: 'suggested_retail',
  suggested_retail_price: 'suggested_retail',
  retail_price: 'suggested_retail',
  rrp: 'suggested_retail',
  recommended_retail_price: 'suggested_retail',
  erp: 'suggested_retail',
  vendor_retail_price: 'suggested_retail',
  msrp_currency: 'suggested_retail_currency',
  suggested_retail_currency: 'suggested_retail_currency',
  retail_currency: 'suggested_retail_currency',
  // MSP sell price -> published catalogue price book
  msp_sell_price: 'price',
  msp_price: 'price',
  sell_price: 'price',
  customer_price: 'price',
  list_price: 'price',
  price: 'price',
  unit_price: 'price',
  rate: 'price',
  // Supplier offer identity & terms
  vendor: 'supplier_vendor',
  vendor_name: 'supplier_vendor',
  supplier: 'supplier_vendor',
  supplier_name: 'supplier_vendor',
  distributor: 'supplier_vendor',
  distributor_name: 'supplier_vendor',
  offer_code: 'supplier_offer_code',
  supplier_offer_code: 'supplier_offer_code',
  offer_sku: 'supplier_offer_code',
  offer_id: 'supplier_offer_code',
  external_offer_id: 'supplier_offer_code',
  vendor_sku: 'supplier_offer_code',
  supplier_sku: 'supplier_offer_code',
  distributor_sku: 'supplier_offer_code',
  offer_name: 'supplier_offer_name',
  supplier_offer_name: 'supplier_offer_name',
  offer_title: 'supplier_offer_name',
  billing_term: 'billing_term',
  billing_cycle: 'billing_term',
  commitment_term: 'commitment_term',
  term: 'commitment_term',
  contract_term: 'commitment_term',
  cost_effective_date: 'cost_effective_date',
  effective_date: 'cost_effective_date',
};

const CURRENCY_PRICE_HEADER = /^(?:price|rate|list_price|sell_price|msp_sell_price|unit_price)_([a-z]{3})$|^([a-z]{3})_(?:price|rate|sell_price)$/;

/** Map one normalized header to a price book target, or undefined. */
export function priceBookTargetForHeader(
  header: string,
  options: PriceBookMappingOptions = {}
): string | undefined {
  const normalized = normalizeHeader(header);
  const currency = CURRENCY_PRICE_HEADER.exec(normalized);
  if (currency) {
    const code = (currency[1] ?? currency[2]).toUpperCase();
    if (isSupportedCurrency(code)) return `price:${code}`;
  }
  const aliases = options.includeMarketplace
    ? MARKETPLACE_PRICE_BOOK_ALIASES
    : PRICE_BOOK_ALIASES;
  return aliases[normalized];
}

/**
 * Proposes the price book mapping (header -> price book target). Price columns
 * are multi-valued so the preview can report populated competing amounts;
 * other targets use the first matching header. The caller's confirmed mapping
 * replaces this one entirely.
 */
export async function inferPriceBookMapping(
  path: string,
  options: PriceBookMappingOptions = {}
): Promise<Record<string, string>> {
  const { headers, rows } = await streamSpreadsheet(path, options.format, 'named-feed');
  for await (const _row of rows) { /* validate widths without retaining rows */ }
  return inferPriceBookMappingFromHeaders(headers, options);
}

export function inferPriceBookMappingFromHeaders(
  headers: string[],
  options: PriceBookMappingOptions = {}
): Record<string, string> {
  const mapping: Record<string, string> = {};
  const taken = new Set<string>();
  for (const header of headers) {
    const target = priceBookTargetForHeader(header, options);
    if (!target || (target !== 'price' && !target.startsWith('price:') && taken.has(target))) continue;
    if (target !== 'price' && !target.startsWith('price:')) taken.add(target);
    mapping[header] = target;
  }
  return mapping;
}
