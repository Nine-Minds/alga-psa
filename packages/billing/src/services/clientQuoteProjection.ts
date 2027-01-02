import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { CLIENT_QUOTE_LIST_FIELDS } from '../lib/portalQuotePublication';
import { fingerprintPublicQuoteView, PUBLIC_QUOTE_FIELDS, PUBLIC_QUOTE_ITEM_FIELDS, PUBLIC_QUOTE_LOCATION_FIELDS, type PublicQuoteView } from './publicQuoteView';
import { resolveQuoteItemTaxesIfIncluded } from './quoteCalculationService';
import { embedQuoteImages, resolveQuoteLineImageFiles } from './quoteLineImageService';
import type { IQuote, IQuoteItem, QuoteViewModel } from '@alga-psa/types';

/**
 * What the signed-in portal sends to the browser for a quote.
 *
 * SECURITY: these are allow-lists. A server action's return value reaches the
 * browser in full, whether or not a screen shows it, so cost, internal notes,
 * staff ids, activities and any column added later must not be returned. Add a
 * field here only when a portal screen needs it.
 */
export { CLIENT_QUOTE_LIST_FIELDS };

export const CLIENT_QUOTE_DETAIL_FIELDS = [
  ...PUBLIC_QUOTE_FIELDS,
  'quote_id',
  'rejection_reason',
] as const satisfies ReadonlyArray<keyof IQuote>;

export const CLIENT_QUOTE_ITEM_FIELDS = [
  ...PUBLIC_QUOTE_ITEM_FIELDS,
  'quote_item_id',
  'location_id',
  // Matching inputs for the optional-item discount preview.
  'service_id',
  'is_recurring',
  'discount_type',
  'discount_percentage',
  'applies_to_item_id',
  'applies_to_service_id',
  'tax_rate_if_included',
] as const satisfies ReadonlyArray<keyof IQuoteItem>;

export type ClientQuoteListItem = Pick<IQuote, (typeof CLIENT_QUOTE_LIST_FIELDS)[number]>;
export type ClientQuoteItem = Pick<IQuoteItem, (typeof CLIENT_QUOTE_ITEM_FIELDS)[number]>;
export interface ClientQuoteLocation {
  location_id: string;
  location_name?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  address_line3?: string | null;
  city?: string | null;
  state_province?: string | null;
  postal_code?: string | null;
  country_code?: string | null;
  country_name?: string | null;
  region_code?: string | null;
}

export type ClientQuoteDetail = Pick<IQuote, (typeof CLIENT_QUOTE_DETAIL_FIELDS)[number]> & {
  quote_items: ClientQuoteItem[];
  contentFingerprint?: string;
  locations?: ClientQuoteLocation[];
  snapshotLocations?: ClientQuoteLocation[];
  images?: Record<string, string>;
};

function pick<T extends object, K extends keyof T>(source: T, keys: ReadonlyArray<K>): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

export function projectClientQuoteListItem(quote: ClientQuoteListItem): ClientQuoteListItem {
  return pick(quote, CLIENT_QUOTE_LIST_FIELDS);
}

export function projectClientQuoteDetail(quote: IQuote): ClientQuoteDetail {
  const serviceRefs = new Map<string, string>();
  const refFor = (id?: string | null) => {
    if (!id) return null;
    const ref = serviceRefs.get(id) ?? `service-${serviceRefs.size}`;
    serviceRefs.set(id, ref);
    return ref;
  };
  return {
    ...pick(quote, CLIENT_QUOTE_DETAIL_FIELDS),
    quote_items: (quote.quote_items ?? []).map((item) => ({
      ...pick(item, CLIENT_QUOTE_ITEM_FIELDS),
      service_id: refFor(item.service_id),
      applies_to_service_id: refFor(item.applies_to_service_id),
    })),
  };
}

export async function loadPortalQuoteLocations(
  connection: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote,
): Promise<ClientQuoteLocation[]> {
  const locationIds = (quote.quote_items ?? []).flatMap((item) => item.location_id ? [item.location_id] : []);
  if (!quote.client_id || !locationIds.length) return [];

  return tenantDb(connection, tenant).table('client_locations')
    .where({ client_id: quote.client_id, is_active: true })
    .whereIn('location_id', locationIds)
    .select<ClientQuoteLocation[]>('location_id', ...PUBLIC_QUOTE_LOCATION_FIELDS, 'region_code');
}

export async function buildPortalQuoteDetail(
  connection: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote,
): Promise<{ detail: ClientQuoteDetail; imageFiles: ReadonlyMap<string, string> }> {
  const taxes = quote.status === 'sent' && quote.quote_items?.length
    ? await resolveQuoteItemTaxesIfIncluded(connection, tenant, quote.quote_id)
    : new Map();
  const sourceItems = quote.quote_items ?? [];
  const { quote_items, ...fields } = projectClientQuoteDetail({
    ...quote,
    quote_items: sourceItems.map((item) => {
      const tax = taxes.get(item.quote_item_id);
      return tax ? { ...item, tax_amount_if_included: tax.taxAmount, tax_rate_if_included: tax.taxPercentage } : item;
    }),
  });
  const locations = await loadPortalQuoteLocations(connection, tenant, quote);
  const imageFiles = await resolveQuoteLineImageFiles(connection, tenant, sourceItems);

  // Exclude live tax-preview estimates from the content fingerprint so tax-rate drift
  // flows through `expectedTotalAmount` / `total_changed` recalculation instead of
  // aborting before totals are refreshed. Stored quote totals and item fields stay hashed.
  const contentFingerprint = fingerprintPublicQuoteView({
    quote: fields,
    items: quote_items.map(({ tax_amount_if_included: _ta, tax_rate_if_included: _tr, ...item }) => ({
      ...item,
      publicRef: item.quote_item_id,
      locationRef: item.location_id ?? null,
    })),
    locations: locations.map((location) => ({ ...location, publicRef: location.location_id })),
  }, imageFiles);
  return {
    detail: { ...fields, quote_items, locations, contentFingerprint: quote.status === 'sent' ? contentFingerprint : undefined },
    imageFiles,
  };
}

export function projectClientQuoteSnapshotLocations(
  locations: PublicQuoteView['locations'],
): ClientQuoteLocation[] {
  return locations.map(({ publicRef, ...location }) => ({ ...location, location_id: publicRef }));
}

export function projectClientQuoteSnapshot(
  quote: Pick<IQuote, 'quote_id' | 'status'>,
  view: PublicQuoteView,
  lines: QuoteViewModel['line_items'],
  rejectionReason: string | null,
): ClientQuoteDetail {
  const snapshotLocations = projectClientQuoteSnapshotLocations(view.locations);
  return {
    ...pick(view.quote as IQuote, CLIENT_QUOTE_DETAIL_FIELDS),
    quote_id: quote.quote_id,
    status: quote.status,
    rejection_reason: rejectionReason,
    quote_items: view.items.map(({ publicRef, locationRef, ...item }, index) => ({
      ...pick(item as IQuoteItem, CLIENT_QUOTE_ITEM_FIELDS),
      quote_item_id: publicRef,
      location_id: locationRef,
      is_recurring: lines[index]?.is_recurring ?? false,
    })),
    locations: snapshotLocations,
    snapshotLocations,
  };
}

export async function loadPortalQuoteImages(
  connection: Knex | Knex.Transaction,
  tenant: string,
  imageFiles: ReadonlyMap<string, string>,
): Promise<Record<string, string>> {
  return embedQuoteImages(connection, tenant, imageFiles, 'small');
}
