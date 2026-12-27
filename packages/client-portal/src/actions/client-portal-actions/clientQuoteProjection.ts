import type { IQuote, IQuoteItem } from '@alga-psa/types';

/**
 * What the signed-in portal sends to the browser for a quote.
 *
 * SECURITY: these are allow-lists. A server action's return value reaches the
 * browser in full, whether or not a screen shows it, so cost, internal notes,
 * staff ids, activities and any column added later must not be returned. Add a
 * field here only when a portal screen needs it.
 */
export const CLIENT_QUOTE_LIST_FIELDS = [
  'quote_id',
  'quote_number',
  'title',
  'status',
  'quote_date',
  'total_amount',
  'currency_code',
] as const satisfies ReadonlyArray<keyof IQuote>;

export const CLIENT_QUOTE_DETAIL_FIELDS = [
  ...CLIENT_QUOTE_LIST_FIELDS,
  'description',
  'valid_until',
  'po_number',
  'subtotal',
  'discount_total',
  'tax',
  'client_notes',
  'terms_and_conditions',
  'terms_and_conditions_block',
  'rejection_reason',
] as const satisfies ReadonlyArray<keyof IQuote>;

export const CLIENT_QUOTE_ITEM_FIELDS = [
  'quote_item_id',
  'description',
  'quantity',
  'unit_price',
  'total_price',
  'display_order',
  'is_optional',
  'is_selected',
  'location_id',
  // Inputs of computeQuoteTotals, which previews the total while the client
  // toggles optional items.
  'service_id',
  'is_recurring',
  'is_discount',
  'discount_type',
  'discount_percentage',
  'applies_to_item_id',
  'applies_to_service_id',
  'tax_amount_if_included',
  'tax_rate_if_included',
] as const satisfies ReadonlyArray<keyof IQuoteItem>;

export type ClientQuoteListItem = Pick<IQuote, (typeof CLIENT_QUOTE_LIST_FIELDS)[number]>;
export type ClientQuoteItem = Pick<IQuoteItem, (typeof CLIENT_QUOTE_ITEM_FIELDS)[number]>;
export type ClientQuoteDetail = Pick<IQuote, (typeof CLIENT_QUOTE_DETAIL_FIELDS)[number]> & {
  quote_items: ClientQuoteItem[];
};

function pick<T extends object, K extends keyof T>(source: T, keys: ReadonlyArray<K>): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

export function projectClientQuoteListItem(quote: IQuote): ClientQuoteListItem {
  return pick(quote, CLIENT_QUOTE_LIST_FIELDS);
}

export function projectClientQuoteDetail(quote: IQuote): ClientQuoteDetail {
  return {
    ...pick(quote, CLIENT_QUOTE_DETAIL_FIELDS),
    quote_items: (quote.quote_items ?? []).map((item) => pick(item, CLIENT_QUOTE_ITEM_FIELDS)),
  };
}
