'use strict';

/**
 * Finishes 20261203100000_add_ticket_material_billing_mode on the populated
 * ticket_materials table without blocking writes:
 *   - validates ticket_materials_billing_mode_check, which that migration added
 *     NOT VALID (every row was backfilled to 'billable', so validation passes);
 *   - builds idx_ticket_materials_contract (tenant, contract_id) CONCURRENTLY,
 *     backing contract-covered lookups and the detach-before-delete path.
 *
 * Runs outside a transaction: CREATE INDEX CONCURRENTLY cannot run in one, and
 * VALIDATE scans under SHARE UPDATE EXCLUSIVE while reads and writes continue.
 * Idempotent: a validated constraint and a valid index are left alone; an
 * INVALID index left by a cancelled concurrent build is dropped and rebuilt.
 */
exports.config = { transaction: false };

const TABLE = 'ticket_materials';
const CHECK = 'ticket_materials_billing_mode_check';
const INDEX = 'idx_ticket_materials_contract';

async function needsValidation(knex) {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [CHECK, TABLE],
  );
  return rows.length > 0 && !rows[0].convalidated;
}

async function indexValidity(knex) {
  const { rows } = await knex.raw(
    `SELECT i.indisvalid
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = ? AND n.nspname = current_schema() AND i.indrelid = ?::regclass`,
    [INDEX, TABLE],
  );
  return rows.length ? rows[0].indisvalid : null;
}

exports.up = async function up(knex) {
  if (await needsValidation(knex)) {
    await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${CHECK}`);
  }

  if ((await indexValidity(knex)) === false) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  }
  await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON ${TABLE} (tenant, contract_id)`);
  if ((await indexValidity(knex)) !== true) {
    throw new Error(`Index ${INDEX} is missing or invalid after CREATE INDEX CONCURRENTLY.`);
  }
};

exports.down = async function down(knex) {
  // A validated constraint is not un-validated; 20261203100000.down drops it.
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
};
