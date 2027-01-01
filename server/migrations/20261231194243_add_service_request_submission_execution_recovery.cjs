/**
 * Migration: state for recovering service request submissions left 'pending'.
 *
 * A submission is committed before its execution provider runs, so a process
 * that stops in between leaves it pending. The recovery sweep needs to know how
 * many attempts were made, whether one still holds the row, and when the next
 * may start. Rows written before this migration (or by pods still on the old
 * code) keep attempts = 0 and a NULL lease, which the sweep reads as "untracked".
 *
 * The partial index leads with the tenant distribution column, so it is valid on
 * the Citus-distributed table (adding columns needs no distribution change). It
 * is built CONCURRENTLY, so the migration runs outside a transaction and every
 * step is idempotent.
 */

const TABLE = 'service_request_submissions';
const INDEX = 'service_request_submissions_pending_execution_idx';

/** A CONCURRENTLY build that was interrupted leaves an INVALID index that IF NOT EXISTS would skip. */
async function dropInvalidIndex(knex) {
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = ? AND c.relnamespace = current_schema()::regnamespace AND NOT i.indisvalid`,
    [INDEX]
  );
  if (rows.length > 0) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  }
}

/**
 * @param {import('knex').Knex} knex
 */
exports.up = async function up(knex) {
  await knex.raw(`ALTER TABLE ${TABLE}
    ADD COLUMN IF NOT EXISTS execution_attempts integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS execution_lease_until timestamptz NULL,
    ADD COLUMN IF NOT EXISTS execution_last_attempt_at timestamptz NULL,
    ADD COLUMN IF NOT EXISTS execution_next_retry_at timestamptz NULL`);

  await dropInvalidIndex(knex);
  await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON ${TABLE} (tenant, execution_lease_until, created_at)
    WHERE execution_status = 'pending'`);
};

/**
 * @param {import('knex').Knex} knex
 */
exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  await knex.raw(`ALTER TABLE ${TABLE}
    DROP COLUMN IF EXISTS execution_attempts,
    DROP COLUMN IF EXISTS execution_lease_until,
    DROP COLUMN IF EXISTS execution_last_attempt_at,
    DROP COLUMN IF EXISTS execution_next_retry_at`);
};

exports.config = { transaction: false };
