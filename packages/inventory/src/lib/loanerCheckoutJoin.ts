import type { Knex } from 'knex';

/**
 * Shared SQL LATERAL joins linking an `on_loan` `stock_units` row (aliased `su`)
 * to its open `checkouts` ledger row (aliased `ck`) using the S23 3-step precedence rule:
 *   1. Latest `stock_movements` (`movement_type = 'loan_out'`, `source_doc_id IS NOT NULL`)
 *      pointing to an open checkout.
 *   2. Pre-S23 backfill checkout with deterministic `md5('stock_units:' || su.unit_id::text)::uuid`.
 *   3. Asset-backed fallback when `su.asset_id IS NOT NULL` (`item_kind = 'asset'`, `item_id = su.asset_id`).
 *
 * Every predicate is tenant-qualified (`tenant = su.tenant`) so Citus router-plans
 * the query to a single shard alongside `WHERE su.tenant = ?`.
 */
export function joinOpenLoanerCheckout(qb: Knex.QueryBuilder): Knex.QueryBuilder {
  return qb
    .joinRaw(
      `LEFT JOIN LATERAL (
        SELECT sm.source_doc_id
        FROM stock_movements sm
        WHERE sm.tenant = su.tenant
          AND sm.unit_id = su.unit_id
          AND sm.movement_type = 'loan_out'
          AND sm.source_doc_id IS NOT NULL
        ORDER BY sm.created_at DESC, sm.movement_id DESC
        LIMIT 1
      ) lo_link ON true`,
    )
    .joinRaw(
      `JOIN LATERAL (
        SELECT c.*
        FROM checkouts c
        WHERE c.tenant = su.tenant
          AND c.state = 'open'
          AND c.checked_in_at IS NULL
          AND (
            (lo_link.source_doc_id IS NOT NULL AND c.checkout_id = lo_link.source_doc_id)
            OR c.checkout_id = md5('stock_units:' || su.unit_id::text)::uuid
            OR (su.asset_id IS NOT NULL AND c.item_kind = 'asset' AND c.item_id = su.asset_id)
          )
        ORDER BY
          CASE
            WHEN lo_link.source_doc_id IS NOT NULL AND c.checkout_id = lo_link.source_doc_id THEN 1
            WHEN c.checkout_id = md5('stock_units:' || su.unit_id::text)::uuid THEN 2
            ELSE 3
          END ASC,
          c.checked_out_at DESC
        LIMIT 1
      ) ck ON true`,
    );
}
