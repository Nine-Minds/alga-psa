/**
 * Pure mappers from AlgaPSA rows to Salesbuildr request bodies.
 *
 * Each builder returns a canonical payload (the thing that is hashed). Optional
 * strings are `null` when AlgaPSA has no value; `toWire` drops those so linking
 * never erases data Salesbuildr already holds, and sends an empty string only
 * for a field AlgaPSA itself filled earlier and has since cleared.
 */
import { createHash } from 'node:crypto';
import { fromMinorUnits } from '@alga-psa/core/formatters';
import type { IOpportunity } from '@alga-psa/types';
import { externalIdFor, SALESBUILDR_EXTERNAL_ID_PREFIX, type SalesbuildrStockSettings } from './contracts';
import type { SalesbuildrInventory } from './client';

export interface ClientRow {
  client_id: string;
  client_name: string;
  url: string | null;
  tax_id_number: string | null;
  lifecycle_status: string | null;
  default_currency_code: string | null;
}

export interface ClientLocationRow {
  location_id: string;
  client_id: string;
  location_name: string | null;
  address_line1: string | null;
  address_line2: string | null;
  address_line3: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  phone: string | null;
  is_billing_address: boolean | null;
  is_default: boolean | null;
}

export interface ContactRow {
  contact_name_id: string;
  client_id: string | null;
  full_name: string | null;
  email: string | null;
  is_inactive: boolean | null;
}

export interface ContactPhoneRow {
  contact_name_id: string;
  phone_number: string;
  canonical_type: string | null;
  is_default: boolean;
  display_order: number;
}

export interface CatalogRow {
  service_id: string;
  service_name: string;
  description: string | null;
  sku: string | null;
  item_kind: 'product' | 'service';
  is_active: boolean;
  category_id: string | null;
  default_rate: number | string | null;
  unit_of_measure: string | null;
  billing_method: string | null;
  cost: number | string | null;
  cost_currency: string | null;
  vendor: string | null;
  manufacturer: string | null;
  is_license: boolean;
  license_term: string | null;
  license_billing_cadence: string | null;
}

export type Payload = Record<string, unknown>;

const text = (value: unknown): string | null => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || null;
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

/** Key order and undefined values never change the hash. */
export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex').slice(0, 32);
}

/** Drop nulls, except send '' for a string we filled before and have since cleared. */
export function toWire(payload: Payload, previouslySent: readonly string[] = []): { body: Payload; sent: string[] } {
  const body: Payload = {};
  const sent: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (value === null || value === undefined) {
      if (previouslySent.includes(key)) body[key] = '';
      continue;
    }
    body[key] = value;
    if (typeof value === 'string') sent.push(key);
  }
  return { body, sent };
}

// ── Companies ─────────────────────────────────────────────────────────────

/** AlgaPSA has no client number; this one is stable for the life of the client. */
export function companyNumber(clientId: string): string {
  return `ALGA-${clientId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

function address(location: ClientLocationRow, companyName: string) {
  return {
    street: text(location.address_line1) ?? '',
    apartment: [text(location.address_line2), text(location.address_line3)].filter(Boolean).join(', '),
    city: text(location.city) ?? '',
    zip: text(location.postal_code) ?? '',
    state: text(location.state_province) ?? '',
    country: text(location.country_code) ?? '',
    companyName,
    contactName: '',
  };
}

/** The default billing address: a billing location first, then the default, then the oldest id. */
export function pickBillingLocation(locations: readonly ClientLocationRow[]): ClientLocationRow | null {
  const score = (l: ClientLocationRow) => (l.is_billing_address ? 2 : 0) + (l.is_default ? 1 : 0);
  return [...locations].sort((a, b) => score(b) - score(a) || (a.location_id < b.location_id ? -1 : 1))[0] ?? null;
}

export function buildCompanyPayload(client: ClientRow, locations: readonly ClientLocationRow[]): Payload {
  const name = client.client_name.trim();
  const billing = pickBillingLocation(locations);
  const phoneLocation = locations.find((l) => l.is_default && text(l.phone)) ?? (billing && text(billing.phone) ? billing : null);
  const delivery = locations
    .filter((location) => location !== billing)
    .sort((a, b) => (a.location_id < b.location_id ? -1 : 1))
    .map((location) => ({
      ...address(location, text(location.location_name) ?? name),
      // The spec requires an id on every delivery address, new ones included.
      id: externalIdFor(location.location_id),
      externalIdentifier: externalIdFor(location.location_id),
      listed: true,
    }));
  return {
    name,
    number: companyNumber(client.client_id),
    type: client.lifecycle_status === 'prospect' ? 'prospect' : 'customer',
    website: text(client.url),
    telephone: text(phoneLocation?.phone),
    taxId: text(client.tax_id_number),
    address: billing ? address(billing, name) : null,
    deliveryAddresses: delivery,
    currency: text(client.default_currency_code),
    externalIdentifier: externalIdFor(client.client_id),
  };
}

/**
 * Ours plus whatever someone entered in Salesbuildr: an address without our
 * prefix is kept as it was read, and ours keep the id Salesbuildr gave them.
 */
export function mergeDeliveryAddresses(
  ours: ReadonlyArray<Record<string, unknown>>,
  theirs: ReadonlyArray<Record<string, unknown>> | null | undefined,
): Array<Record<string, unknown>> {
  const existing = theirs ?? [];
  const isOurs = (entry: Record<string, unknown>) =>
    typeof entry.externalIdentifier === 'string' && entry.externalIdentifier.startsWith(SALESBUILDR_EXTERNAL_ID_PREFIX);
  const idByExternal = new Map(existing.filter(isOurs).map((entry) => [entry.externalIdentifier, entry.id]));
  return [
    ...existing.filter((entry) => !isOurs(entry)),
    ...ours.map((entry) => ({ ...entry, id: idByExternal.get(entry.externalIdentifier) ?? entry.id })),
  ];
}

// ── Contacts ──────────────────────────────────────────────────────────────

export function buildContactPayload(
  contact: ContactRow,
  phones: readonly ContactPhoneRow[],
  companyId: string,
): Payload {
  const [firstName = '', ...rest] = (contact.full_name ?? '').trim().split(/\s+/);
  const ordered = [...phones].sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.display_order - b.display_order);
  const mobile = ordered.find((phone) => phone.canonical_type === 'mobile');
  const phone = ordered.find((entry) => entry.canonical_type !== 'mobile' && entry.canonical_type !== 'fax');
  // Every field is required by the spec, so unknown ones are sent empty.
  return {
    firstName,
    middleName: '',
    lastName: rest.join(' '),
    email: text(contact.email) ?? '',
    phone: text(phone?.phone_number) ?? '',
    mobilePhone: text(mobile?.phone_number) ?? '',
    companyId,
    companyExtId: contact.client_id ? externalIdFor(contact.client_id) : '',
    isActive: contact.is_inactive !== true,
    externalIdentifier: externalIdFor(contact.contact_name_id),
  };
}

// ── Opportunities ─────────────────────────────────────────────────────────

export interface OpportunityRow {
  opportunity_id: string;
  client_id: string;
  contact_id: string | null;
  title: string;
  expected_close_date: Date | string | null;
  status: 'open' | 'won' | 'lost';
  stage: IOpportunity['stage'];
  mrr_cents: number | string;
  nrr_cents: number | string;
  hardware_cents: number | string;
  currency_code: string;
  values_locked_by_quote: boolean;
}

/** The fields AlgaPSA owns: written on every change, never read back. */
export function buildOpportunityPayload(row: Pick<OpportunityRow, 'opportunity_id' | 'title' | 'expected_close_date'>, companyId: string, contactId: string | null): Payload {
  const date = row.expected_close_date;
  return {
    name: row.title.trim(),
    companyId,
    contactId,
    expectedCloseDate: date instanceof Date
      ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      : date ? String(date).slice(0, 10) : null,
    externalIdentifier: externalIdFor(row.opportunity_id),
  };
}

// ── Products ──────────────────────────────────────────────────────────────

export function majorUnits(minor: number, currency: string): number {
  return fromMinorUnits(Math.round(minor), 'en-US', currency);
}

/** Salesbuildr `term`: recurring items say how often, everything else is one-time. */
export function productTerm(row: Pick<CatalogRow, 'item_kind' | 'is_license' | 'license_term' | 'license_billing_cadence' | 'billing_method'>): string {
  if (row.item_kind === 'service') return row.billing_method === 'fixed' ? 'month' : 'one-time';
  if (!row.is_license || row.license_term === 'perpetual') return 'one-time';
  const cadence = row.license_billing_cadence ?? row.license_term;
  if (cadence === 'monthly') return 'month';
  if (cadence === 'annual') return 'year';
  return 'one-time';
}

export interface ProductContext {
  /** Tenant default currency; the only currency prices are sent in. */
  currency: string;
  /** Rate in minor units, or null when no price applies today. */
  rate: number | null;
  categoryId: string | null;
  isSerialized: boolean;
  /** False keeps a manufacturer number someone maintains in Salesbuildr. */
  sendMpn: boolean;
}

export function buildProductPayload(row: CatalogRow, context: ProductContext): Payload {
  const sku = text(row.sku);
  const cost = row.cost !== null && row.cost !== undefined && row.cost_currency === context.currency
    ? majorUnits(Number(row.cost), context.currency)
    : null;
  return {
    name: row.service_name.trim(),
    description: text(row.description),
    categoryId: context.categoryId,
    mpn: context.sendMpn ? sku : null,
    internalProductId: sku,
    price: context.rate === null ? null : majorUnits(context.rate, context.currency),
    cost,
    unit: text(row.unit_of_measure),
    term: productTerm(row),
    isSerialized: context.isSerialized,
    vendor: text(row.manufacturer) ?? text(row.vendor),
    externalIdentifier: externalIdFor(row.service_id),
  };
}

// ── Stock ─────────────────────────────────────────────────────────────────

export interface StockLevelRow {
  location_id: string;
  quantity_on_hand: number;
  reserved_quantity: number;
  held_quantity: number;
}

/** Average cost, then catalog cost, in the tenant currency; null when neither can be sent. */
export function stockCost(input: {
  averageCost: number | string | null;
  averageCostCurrency: string | null;
  catalogCost: number | string | null;
  catalogCostCurrency: string | null;
  currency: string;
}): number | null {
  if (input.averageCost !== null && input.averageCost !== undefined && input.averageCostCurrency === input.currency) {
    return majorUnits(Number(input.averageCost), input.currency);
  }
  if (input.catalogCost !== null && input.catalogCost !== undefined && input.catalogCostCurrency === input.currency) {
    return majorUnits(Number(input.catalogCost), input.currency);
  }
  return null;
}

/**
 * `total` sends one figure over the selected locations with no `locationId`;
 * `per_location` sends one entry per location the admin gave a Salesbuildr id.
 */
export function buildInventories(
  levels: readonly StockLevelRow[],
  eligibleLocationIds: ReadonlySet<string>,
  settings: Pick<SalesbuildrStockSettings, 'mode' | 'locationMap'>,
  costPrice: number,
  available: (level: StockLevelRow) => number,
): SalesbuildrInventory[] {
  const counted = levels.filter((level) => eligibleLocationIds.has(level.location_id));
  if (settings.mode === 'total') {
    const quantity = counted.reduce((sum, level) => sum + available(level), 0);
    return [{ costPrice, quantity: Math.max(0, quantity) }];
  }
  const byLocation = new Map(counted.map((level) => [level.location_id, available(level)]));
  // Two AlgaPSA locations may share one Salesbuildr location; their stock adds up.
  const totals = new Map<string, number>();
  for (const [algaId, vendorId] of Object.entries(settings.locationMap).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!eligibleLocationIds.has(algaId)) continue;
    totals.set(vendorId, (totals.get(vendorId) ?? 0) + (byLocation.get(algaId) ?? 0));
  }
  return [...totals].map(([locationId, quantity]) => ({ costPrice, quantity: Math.max(0, quantity), locationId }));
}
