const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

const BATCH_SIZE = 500;

exports.up = async function up(knex) {
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE tenant_payment_terms
      ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0
  `));

  // Backfill existing rows per tenant deterministically in batches.
  // Each UPDATE filters by a single tenant (the Citus distribution key) with
  // LIMIT so it router-plans cleanly on Citus and stays lock-bounded.
  for (;;) {
    const { rows } = await knex.raw(
      'SELECT DISTINCT tenant FROM tenant_payment_terms WHERE sort_order = 0 LIMIT ?',
      [BATCH_SIZE],
    );
    if (rows.length === 0) break;

    for (const { tenant } of rows) {
      for (;;) {
        const result = await knex.raw(
          `WITH base AS (
             SELECT COALESCE(MAX(sort_order), 0) AS max_order
               FROM tenant_payment_terms
              WHERE tenant = ?
           ),
           ranked AS (
             SELECT payment_term_id,
                    (SELECT max_order FROM base) + ROW_NUMBER() OVER (
                      ORDER BY lower(name) ASC, payment_term_id ASC
                    ) AS next_order
               FROM tenant_payment_terms
              WHERE tenant = ?
                AND sort_order = 0
              ORDER BY lower(name) ASC, payment_term_id ASC
              LIMIT ?
           )
           UPDATE tenant_payment_terms AS target
              SET sort_order = ranked.next_order
             FROM ranked
            WHERE target.tenant = ?
              AND target.payment_term_id = ranked.payment_term_id`,
          [tenant, tenant, BATCH_SIZE, tenant],
        );
        if ((result.rowCount ?? 0) < BATCH_SIZE) break;
      }
    }
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('tenant_payment_terms'))) return;
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE tenant_payment_terms
      DROP COLUMN IF EXISTS sort_order
  `));
};
