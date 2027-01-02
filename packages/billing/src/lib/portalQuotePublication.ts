import type { Knex } from 'knex';
import type { IQuote, QuoteStatus } from '@alga-psa/types';

const PUBLISHED_STATUSES = [
  'sent', 'accepted', 'rejected', 'expired', 'converted', 'cancelled', 'superseded', 'archived',
] satisfies QuoteStatus[];

export const CLIENT_QUOTE_LIST_FIELDS = [
  'quote_id', 'quote_number', 'title', 'status', 'quote_date', 'total_amount', 'currency_code',
] as const satisfies ReadonlyArray<keyof IQuote>;

/** A terminal state can also come from an unpublished quote. Require the original send timestamp. */
export function applyPortalQuotePublication(query: Knex.QueryBuilder, alias = 'quotes'): void {
  query.where(`${alias}.is_template`, false)
    .whereNotNull(`${alias}.sent_at`)
    .whereIn(`${alias}.status`, PUBLISHED_STATUSES);
}
