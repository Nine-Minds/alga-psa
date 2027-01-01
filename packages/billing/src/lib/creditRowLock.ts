import type { Knex } from 'knex';

/**
 * Lock `credit_tracking` rows in the single canonical order every credit
 * writer shares: ascending `credit_id`.
 *
 * Credit application, credit reversal and credit-note voiding can each hold
 * several rows of the same client's credit pool at once. Postgres takes
 * `FOR UPDATE` row locks in the order the rows are produced, so two
 * transactions that lock overlapping rows in different orders (say, one by
 * draw-down order and one by id) can deadlock. Routing every credit-row lock
 * through this helper keeps each writer's lock set a subsequence of one total
 * order, which rules that cycle out. Callers that need a business order (such
 * as the draw-down order) re-read or sort the rows after the lock is held.
 *
 * Callers still lock the invoice row first; this covers the credit rows that
 * follow it.
 */
export function lockCreditRowsInCanonicalOrder<T extends Knex.QueryBuilder>(query: T): T {
  return query.orderBy('credit_id', 'asc').forUpdate() as T;
}
