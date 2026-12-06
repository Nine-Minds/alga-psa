import type { Knex } from 'knex';

/**
 * Atomic single-use claim (shared mechanism C).
 *
 * Turns an already-scoped query (`knex('t').where({ token_hash })`, `tenantDb(...).table('t').where(...)`)
 * into ONE conditional statement:
 *
 *   UPDATE t SET consumed_at = now WHERE <scope> AND consumed_at IS NULL AND expires_at > now RETURNING *
 *
 * The claim succeeds only when exactly one row comes back. Two concurrent claimants serialize on the
 * row lock; the loser re-evaluates `consumed_at IS NULL` after the winner commits and matches nothing.
 * Never replace this with SELECT-then-UPDATE-by-id: that is the race this helper exists to close.
 */
export interface ClaimSingleUseOptions {
  /** Column marking the row consumed. Default `consumed_at`. */
  consumedAtColumn?: string;
  /** Column holding the expiry. Default `expires_at`. Pass `null` for rows that never expire. */
  expiresAtColumn?: string | null;
  /** Clock for both the expiry check and the consumed stamp. Default: the application clock. */
  now?: Date | Knex.Raw;
  /** Extra columns written together with the consume stamp (e.g. `rotated_to`, `updated_at`). */
  set?: Record<string, unknown>;
}

export async function claimSingleUse<Row = Record<string, any>>(
  scopedQuery: Knex.QueryBuilder<any, any>,
  options: ClaimSingleUseOptions = {}
): Promise<Row | null> {
  const consumedAtColumn = options.consumedAtColumn ?? 'consumed_at';
  const expiresAtColumn = options.expiresAtColumn === undefined ? 'expires_at' : options.expiresAtColumn;
  const now = options.now ?? new Date();

  let query = scopedQuery.whereNull(consumedAtColumn);
  if (expiresAtColumn) {
    query = query.where(expiresAtColumn, '>', now as any);
  }
  const rows = (await query
    .update({ [consumedAtColumn]: now as any, ...(options.set ?? {}) } as any)
    .returning('*')) as Row[];

  return Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
}
