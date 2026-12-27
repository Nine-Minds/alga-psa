/**
 * Server-only loader and field projection for the public (email-link) quote
 * review page.
 *
 * SECURITY: the public page is reachable with nothing but a bearer token, so
 * what it exposes is an explicit allow-list built here. Everything not named in
 * the `PUBLIC_QUOTE_*_FIELDS` lists is dropped: no cost / cost_currency,
 * internal_notes, created_by / updated_by / accepted_by (user ids), contact and
 * client ids, converted contract / invoice ids, opportunity id, activities,
 * tax-resolution inputs, or any other MSP-only column.
 *
 * Note: the authenticated portal has its own, wider allow-list
 * (clientQuoteProjection.ts in client-portal) because it needs item ids to send
 * back selections. This page has no session, so item and location joins use
 * page-local opaque references, never database identifiers.
 */
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IQuote, IQuoteItem } from '@alga-psa/types';
import { isQuoteExternallyViewable } from '@alga-psa/shared/lib/quotes/quoteStatusTransitions';
import Quote from '../models/quote';
import QuoteActivity from '../models/quoteActivity';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { QUOTE_ACTIVITY_TYPES } from '../lib/quoteActivityTypes';
import { resolveQuoteItemTaxesIfIncluded } from './quoteCalculationService';
import { embedQuoteImages, resolveQuoteLineImageFiles } from './quoteLineImageService';

export const PUBLIC_QUOTE_FIELDS = [
  'quote_number',
  'title',
  'description',
  'quote_date',
  'valid_until',
  'status',
  'po_number',
  'currency_code',
  'subtotal',
  'discount_total',
  'tax',
  'total_amount',
  'client_notes',
  'terms_and_conditions',
  'terms_and_conditions_block',
] as const satisfies ReadonlyArray<keyof IQuote>;

export const PUBLIC_QUOTE_ITEM_FIELDS = [
  'description',
  'quantity',
  'unit_price',
  'total_price',
  'display_order',
  'is_optional',
  'is_selected',
  'is_discount',
  // Server-resolved per-row tax input for the live optional-item preview (a number, no tenant data).
  'tax_amount_if_included',
] as const satisfies ReadonlyArray<keyof IQuoteItem>;

export const PUBLIC_QUOTE_LOCATION_FIELDS = [
  'location_name',
  'address_line1',
  'address_line2',
  'address_line3',
  'city',
  'state_province',
  'postal_code',
  'country_code',
  'country_name',
] as const;

export type PublicQuote = Pick<IQuote, (typeof PUBLIC_QUOTE_FIELDS)[number]>;
export type PublicQuoteItem = Pick<IQuoteItem, (typeof PUBLIC_QUOTE_ITEM_FIELDS)[number]> & {
  publicRef: string;
  locationRef: string | null;
};
export type PublicQuoteLocation = {
  [K in (typeof PUBLIC_QUOTE_LOCATION_FIELDS)[number]]?: string | null;
} & { publicRef: string };

export interface PublicQuoteView {
  quote: PublicQuote;
  items: PublicQuoteItem[];
  locations: PublicQuoteLocation[];
}

function pick<T extends object, K extends keyof T>(source: T, keys: ReadonlyArray<K>): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) {
    // Normalise undefined to null so the result is JSON-serialisable and stable.
    (out as any)[key] = (source as any)[key] === undefined ? null : (source as any)[key];
  }
  return out;
}

const toIso = (value: unknown): unknown =>
  value instanceof Date ? value.toISOString() : value;

/** Pure allow-list projection. Dates become ISO strings so the result can cross the RSC boundary. */
export function projectPublicQuote(quote: IQuote): PublicQuote {
  const projected = pick(quote, PUBLIC_QUOTE_FIELDS) as any;
  projected.quote_date = toIso(projected.quote_date);
  projected.valid_until = toIso(projected.valid_until);
  return projected as PublicQuote;
}

export function projectPublicQuoteItems(items: ReadonlyArray<IQuoteItem>): PublicQuoteItem[] {
  return items.map((item, index) => ({
    ...pick(item, PUBLIC_QUOTE_ITEM_FIELDS),
    publicRef: `item-${index}`,
    locationRef: null,
  }));
}

/** Projects the complete browser-bound payload without exposing database identifiers. */
export function projectPublicQuoteView(
  quote: IQuote,
  locationRows: ReadonlyArray<Record<string, unknown>> = [],
): PublicQuoteView {
  const sourceItems = quote.quote_items ?? [];
  const sourceLocationIds = Array.from(new Set(sourceItems
    .map((item) => item.location_id)
    .filter((id): id is string => Boolean(id && id.trim()))));
  const publicRefByLocationId = new Map(sourceLocationIds.map((id, index) => [id, `location-${index}`]));
  const locationById = new Map(locationRows.map((row) => [String(row.location_id), row]));
  const items = sourceItems.map((item, index): PublicQuoteItem => ({
    ...pick(item, PUBLIC_QUOTE_ITEM_FIELDS),
    publicRef: `item-${index}`,
    locationRef: item.location_id ? publicRefByLocationId.get(item.location_id) ?? null : null,
  }));
  const locations = sourceLocationIds.flatMap((id): PublicQuoteLocation[] => {
    const location = locationById.get(id);
    if (!location) return [];
    return [{
      ...pick(location, PUBLIC_QUOTE_LOCATION_FIELDS as ReadonlyArray<keyof typeof location>),
      publicRef: publicRefByLocationId.get(id)!,
    } as PublicQuoteLocation];
  });
  return { quote: projectPublicQuote(quote), items, locations };
}

export interface PublicQuoteContent {
  /** Browser-bound. */
  view: PublicQuoteView;
  /** Stored picture of each line that has one, by `publicRef`. Server only: never send the file ids to a browser. */
  imageFiles: ReadonlyMap<string, string>;
  decisionContent?: 'snapshot' | 'legacy';
  snapshotImages?: Record<string, string>;
}

/** Loads the quote the way the portal does (Quote.getById): the allow-listed view and its pictures. */
export async function loadLivePublicQuoteContent(
  knex: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  loadedQuote?: IQuote,
): Promise<PublicQuoteContent | null> {
  const quote = loadedQuote ?? await Quote.getById(knex, tenant, quoteId);
  if (!quote || !isQuoteExternallyViewable(quote)) {
    return null;
  }

  // Server-resolved per-row tax for the live optional-item preview (not a DB column), same as
  // getClientQuoteById. Runs on the caller's knex/trx, so the submit path computes it inside its
  // locked transaction. Project the resolver's taxAmount as a plain number, safe for canonicalJson.
  // The item tax is part of the hashed view (see fingerprintPublicQuoteView): the signature binds
  // to the tax inputs the signer saw, and a tax-rate change between render and submit yields `changed`.
  let sourceItems: IQuoteItem[] = quote.quote_items ?? [];
  if (quote.status === 'sent' && sourceItems.length > 0) {
    const taxByItemId = await resolveQuoteItemTaxesIfIncluded(knex, tenant, quoteId);
    sourceItems = sourceItems.map((item) => {
      const rowTax = taxByItemId.get(item.quote_item_id);
      return rowTax ? { ...item, tax_amount_if_included: rowTax.taxAmount } : item;
    });
  }
  const locationIds = Array.from(new Set(sourceItems
    .map((item) => item.location_id)
    .filter((id): id is string => Boolean(id && id.trim()))));
  let locations: Record<string, unknown>[] = [];
  if (quote.client_id && locationIds.length > 0) {
    locations = await tenantDb(knex, tenant)
      .table('client_locations')
      .select('location_id', ...PUBLIC_QUOTE_LOCATION_FIELDS)
      .where({ client_id: quote.client_id })
      .whereIn('location_id', locationIds);
  }

  const view = projectPublicQuoteView({ ...quote, quote_items: sourceItems }, locations);
  const filesByItemId = await resolveQuoteLineImageFiles(knex, tenant, sourceItems);
  const imageFiles = new Map(sourceItems.flatMap((item, index): Array<[string, string]> => {
    const fileId = filesByItemId.get(item.quote_item_id);
    return fileId ? [[view.items[index].publicRef, fileId]] : [];
  }));
  return { view, imageFiles };
}

export async function loadPublicQuoteContent(
  knex: Knex | Knex.Transaction, tenant: string, quoteId: string,
): Promise<PublicQuoteContent | null> {
  let quote = await tenantDb(knex, tenant).table<IQuote>('quotes').where({ quote_id: quoteId }).first();
  if (!quote || !isQuoteExternallyViewable(quote)) return null;
  if (quote.status === 'sent') {
    quote = await Quote.getById(knex, tenant, quoteId) ?? undefined;
    if (!quote || !isQuoteExternallyViewable(quote)) return null;
    if (quote.status === 'sent') return loadLivePublicQuoteContent(knex, tenant, quoteId, quote);
  }
  const { loadQuoteDecisionSnapshot } = await import('./quoteDecisionSnapshots');
  const snapshot = await loadQuoteDecisionSnapshot(knex, tenant, quoteId);
  if (snapshot.kind === 'legacy') {
    const live = await loadLivePublicQuoteContent(knex, tenant, quoteId);
    return live && { ...live, decisionContent: 'legacy' };
  }
  return {
    view: snapshot.content.view, imageFiles: new Map(), snapshotImages: snapshot.content.images,
    decisionContent: 'snapshot',
  };
}

export async function loadPublicQuoteView(
  knex: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<PublicQuoteView | null> {
  return (await loadPublicQuoteContent(knex, tenant, quoteId))?.view ?? null;
}

/** Small copies of the pictures as embedded data, by `publicRef`. */
export async function loadPublicQuoteImages(
  knex: Knex | Knex.Transaction,
  tenant: string,
  content: PublicQuoteContent,
): Promise<Record<string, string>> {
  return content.snapshotImages ?? embedQuoteImages(knex, tenant, content.imageFiles, 'small');
}

/** Resolves opaque public item references inside the decision transaction only. */
export async function loadPublicQuoteItemReferenceMap(
  knex: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<Map<string, string>> {
  const quote = await Quote.getById(knex, tenant, quoteId);
  return new Map((quote?.quote_items ?? []).map((item, index) => [`item-${index}`, item.quote_item_id]));
}

/**
 * Canonical JSON: object keys sorted recursively, so equal content always serialises
 * identically. Values with a toJSON (Date, and anything alike) serialise through it
 * first; any other non-plain object (Map, Set, class instance, ...) throws rather than
 * silently hashing as '{}', so a new column type can never be dropped from the signed content.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`canonicalJson: unsupported non-plain object ${(value as object).constructor?.name ?? 'unknown'}`);
    }
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
  return JSON.stringify(value);
}

/**
 * Pure: sha256 over everything the public page shows - the quote fields, the items
 * (stable order), the locations (sorted by location_id) and, only when a line has one, the stored
 * pictures. A quote without pictures hashes exactly as it did before pictures existed.
 */
export function fingerprintPublicQuoteView(
  view: Pick<PublicQuoteView, 'quote' | 'items' | 'locations'>,
  imageFiles: ReadonlyMap<string, string> = new Map(),
): string {
  const items = [...view.items].sort(
    (a, b) =>
      (Number(a.display_order) || 0) - (Number(b.display_order) || 0) ||
      String(a.publicRef).localeCompare(String(b.publicRef)),
  );
  const locations = [...(view.locations ?? [])].sort((a, b) =>
    String(a.publicRef).localeCompare(String(b.publicRef)),
  );
  const images = imageFiles.size > 0 ? { images: Object.fromEntries(imageFiles) } : {};
  return createHash('sha256')
    .update(canonicalJson({ quote: view.quote, items, locations, ...images }), 'utf8')
    .digest('hex');
}

/**
 * Content fingerprint of the full public view of a quote - quote, items and locations (null if it is not client-facing).
 * The public page and the decision submit both use this one function, so a signature can
 * only bind to the content that was rendered. Deliberately not based on updated_at.
 */
export async function computePublicQuoteFingerprint(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<string | null> {
  const content = await loadPublicQuoteContent(knexOrTrx, tenant, quoteId);
  return content ? fingerprintPublicQuoteView(content.view, content.imageFiles) : null;
}

const VIEW_DEBOUNCE_MS = 60_000;

/**
 * Records "viewed via email link" on the quote's activity log, at most once per
 * (link, minute). Call only for a successfully resolved link. The token is never
 * recorded; the link id and recipient email identify who opened it.
 *
 * Returns true when an entry was written.
 */
export async function recordQuoteViewedViaEmailLink(
  knex: Knex | Knex.Transaction,
  tenant: string,
  input: { quoteId: string; linkId: string; recipientEmail: string; now?: Date },
): Promise<boolean> {
  const since = new Date((input.now ?? new Date()).getTime() - VIEW_DEBOUNCE_MS);

  const recent = await tenantDb(knex, tenant)
    .table('quote_activities')
    .where({ quote_id: input.quoteId, activity_type: QUOTE_ACTIVITY_TYPES.viewedViaEmailLink })
    .whereRaw(`metadata->>'link_id' = ?`, [input.linkId])
    .where('created_at', '>', since)
    .first();
  if (recent) {
    return false;
  }

  await QuoteActivity.create(knex, tenant, {
    quote_id: input.quoteId,
    activity_type: QUOTE_ACTIVITY_TYPES.viewedViaEmailLink,
    description: 'Quote viewed via email link',
    performed_by: null,
    metadata: { link_id: input.linkId, recipient_email: input.recipientEmail },
  });
  return true;
}

/**
 * Locale for the page: the recipient contact's client default, then the
 * client-portal default, then the org default (same hierarchy the portal
 * invitation emails use). Never throws; falls back to the app default.
 */
export async function resolveQuoteRecipientLocale(
  knex: Knex | Knex.Transaction,
  tenant: string,
  recipient: { contactId: string | null; email: string },
): Promise<string> {
  try {
    let clientId: string | undefined;
    if (recipient.contactId) {
      const contact = await tenantDb(knex, tenant)
        .table('contacts')
        .where({ contact_name_id: recipient.contactId })
        .first('client_id');
      clientId = contact?.client_id ?? undefined;
    }
    return await resolveEmailLocale(tenant, {
      email: recipient.email,
      userType: 'client',
      ...(clientId ? { clientId } : {}),
    });
  } catch {
    return 'en';
  }
}
