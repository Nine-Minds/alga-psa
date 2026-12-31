/**
 * SLA correction records are written once per operation
 * (ee/docs/plans/2026-11-17-sla-correction-accountability, F002).
 *
 * A correction is appended to `sla_audit_log` (event_type `sla_corrected`) in
 * the same transaction as the ticket update, next to the original SLA events
 * it explains. The caller supplies a stable operation identifier; this
 * migration lets the database, not a pre-read, guarantee that a retried
 * operation leaves exactly one row:
 *
 * - `operation_id` (nullable): set only on rows written with an operation
 *   identifier. Every existing row, and every other SLA event, keeps NULL.
 * - a partial unique index on `(tenant, ticket_id, operation_id)` where
 *   `operation_id IS NOT NULL`. It includes the Citus distribution column and
 *   indexes no existing row.
 *
 * Additive only. A nullable column without a default does not rewrite the
 * table. The index is built CONCURRENTLY so writers of SLA events are never
 * blocked.
 *
 * Re-running `up` is a no-op once the column exists and the index is valid.
 * An interrupted build leaves an invalid index, which is dropped and rebuilt
 * on the next run. On a distributed table a valid coordinator index is reused
 * only when every shard placement also has a valid index; otherwise it is
 * dropped and rebuilt.
 */
const { ensureDistributedConcurrentIndex } = require('./utils/ensureDistributedConcurrentIndex.cjs');

const TABLE = 'sla_audit_log';
const COLUMN = 'operation_id';
const INDEX = 'sla_audit_log_ticket_operation_uq';

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;

  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS ${COLUMN} varchar(128)`);
    await knex.raw(
      `COMMENT ON COLUMN ${TABLE}.${COLUMN} IS 'Stable caller-supplied operation identifier; unique per (tenant, ticket) so a retried write records once. NULL for events written without one.'`,
    );
  }

  await ensureDistributedConcurrentIndex(
    knex,
    TABLE,
    INDEX,
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
       ON ${TABLE} (tenant, ticket_id, ${COLUMN})
       WHERE ${COLUMN} IS NOT NULL`,
  );
};

/** @param { import("knex").Knex } knex */
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${COLUMN}`);
};

// CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
exports.config = { transaction: false };
