/**
 * checkouts.legacy_assignment_id (S35 repair, F071).
 *
 * GET /api/v1/assets/{id}/assignments is served from the `checkouts` ledger but must keep returning the
 * original `asset_assignments.assignment_id`. That only equals `checkout_id` for rows the S1 backfill created.
 * Rows dual-written afterwards by `setAssetAssignee` got a fresh `checkout_id` and their own `assignment_id`.
 * This column records the legacy key durably, so the mapping survives retirement of `asset_assignments`
 * and the read path needs no join to it. Ledger-only checkouts leave it NULL (the API falls back to checkout_id).
 *
 * Backfill:
 *   (a) checkout_id equals an asset_assignments.assignment_id of the same tenant -> legacy = checkout_id (S1 rows).
 *   (b) remaining asset/contact checkouts (state open|closed) are matched to an unclaimed legacy row on
 *       (tenant, asset_id = item_id, contact_name_id = holder_id, assigned_at = checked_out_at). Dual-write used
 *       one normalized `now` for both. Linked only when the match is 1:1 in both directions; ambiguous rows stay
 *       NULL and a NOTICE reports the count.
 *
 * Citus: the column add is a plain ALTER on the distributed table; the unique index includes `tenant`;
 * every statement joins on tenant equality so it is co-located. Every step is idempotent. The index is built CONCURRENTLY and both
 * backfills run per tenant in LIMITed batches, so no statement locks or rewrites the whole ledger at once.
 */

const TABLE = 'checkouts';
const COLUMN = 'legacy_assignment_id';
const INDEX = 'idx_checkouts_legacy_assignment_id';

exports.config = { transaction: false };

// Rows per backfill statement. Exported so the integration test can force several batches.
exports.BATCH_SIZE = 1000;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasTable('asset_assignments'))) return;
  const batchSize = exports.BATCH_SIZE;

  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS ${COLUMN} uuid`);
  }
  // An interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS would keep; drop it first.
  const invalid = await knex.raw(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ? AND NOT i.indisvalid`,
    [INDEX],
  );
  if (invalid.rows.length > 0) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  }
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON ${TABLE} (tenant, ${COLUMN})
    WHERE ${COLUMN} IS NOT NULL
  `);

  // Batched per tenant (router-planned on Citus). Each batch only touches rows whose column is still NULL,
  // and every linked row leaves the candidate set, so each loop ends when a batch updates nothing.
  const tenants = await knex.raw(
    `SELECT DISTINCT tenant FROM ${TABLE} WHERE item_kind = 'asset' AND holder_kind = 'contact' AND ${COLUMN} IS NULL`,
  );

  for (const { tenant } of tenants.rows) {
    // (a) S1 parity rows.
    let updated;
    do {
      updated = await knex.raw(`
        UPDATE ${TABLE} c
        SET ${COLUMN} = c.checkout_id
        WHERE c.tenant = ? AND c.${COLUMN} IS NULL
          AND c.checkout_id IN (
            SELECT c2.checkout_id
            FROM ${TABLE} c2
            JOIN asset_assignments a ON a.tenant = c2.tenant AND a.assignment_id = c2.checkout_id
            WHERE c2.tenant = ? AND c2.item_kind = 'asset' AND c2.holder_kind = 'contact'
              AND c2.${COLUMN} IS NULL
            LIMIT ?
          )
      `, [tenant, tenant, batchSize]);
    } while (updated.rowCount > 0);

    // (b) Post-S1 dual-written rows: link only unambiguous 1:1 matches. Uniqueness is counted over the
    // tenant's whole candidate set before LIMIT, so batching cannot make an ambiguous match look unique.
    // Rows linked by an earlier batch had no rival on either key, so removing them leaves the other counts unchanged.
    do {
      updated = await knex.raw(`
        WITH cand AS (
          SELECT c.tenant, c.checkout_id, a.assignment_id
          FROM ${TABLE} c
          JOIN asset_assignments a
            ON a.tenant = c.tenant AND a.asset_id = c.item_id
           AND a.contact_name_id = c.holder_id AND a.assigned_at = c.checked_out_at
          WHERE c.tenant = ? AND c.item_kind = 'asset' AND c.holder_kind = 'contact' AND c.state IN ('open', 'closed')
            AND c.${COLUMN} IS NULL
            AND NOT EXISTS (SELECT 1 FROM ${TABLE} x WHERE x.tenant = a.tenant AND x.${COLUMN} = a.assignment_id)
            AND NOT EXISTS (SELECT 1 FROM ${TABLE} x WHERE x.tenant = a.tenant AND x.checkout_id = a.assignment_id)
        ), uniq AS (
          SELECT tenant, checkout_id, assignment_id,
                 count(*) OVER (PARTITION BY tenant, checkout_id) AS per_checkout,
                 count(*) OVER (PARTITION BY tenant, assignment_id) AS per_legacy
          FROM cand
        ), batch AS (
          SELECT tenant, checkout_id, assignment_id
          FROM uniq
          WHERE per_checkout = 1 AND per_legacy = 1
          LIMIT ?
        )
        UPDATE ${TABLE} c
        SET ${COLUMN} = b.assignment_id
        FROM batch b
        WHERE c.tenant = ? AND b.tenant = c.tenant AND b.checkout_id = c.checkout_id
          AND c.${COLUMN} IS NULL
      `, [tenant, batchSize, tenant]);
    } while (updated.rowCount > 0);
  }

  const { rows } = await knex.raw(`
    SELECT count(*)::int AS n
    FROM ${TABLE} c
    WHERE c.item_kind = 'asset' AND c.holder_kind = 'contact' AND c.state IN ('open', 'closed')
      AND c.${COLUMN} IS NULL
      AND EXISTS (
        SELECT 1 FROM asset_assignments a
        WHERE a.tenant = c.tenant AND a.asset_id = c.item_id
          AND a.contact_name_id = c.holder_id AND a.assigned_at = c.checked_out_at
      )
  `);
  if (rows[0].n > 0) {
    await knex.raw(`DO $$ BEGIN RAISE NOTICE 'checkouts.legacy_assignment_id: % ambiguous asset/contact checkouts left unlinked', ${rows[0].n}; END $$`);
  }
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS ${INDEX}`);
  if (await knex.schema.hasColumn(TABLE, COLUMN)) {
    await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${COLUMN}`);
  }
};
