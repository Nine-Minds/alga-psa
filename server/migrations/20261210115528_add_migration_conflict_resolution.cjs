'use strict';

/**
 * Persist operator conflict resolutions on `migration_staged_records`.
 *
 * Additive, N-1 safe, and dual-target (plain Postgres + Citus):
 * - Column is nullable jsonb (metadata-only ADD COLUMN, no table rewrite).
 * - Older writers inserting into `migration_staged_records` continue to work
 *   unmodified.
 */

const STAGED_TABLE = 'migration_staged_records';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(STAGED_TABLE)) {
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'conflict_resolution'))) {
      await knex.raw(
        `ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS conflict_resolution jsonb`
      );
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable(STAGED_TABLE)) {
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS conflict_resolution`);
  }
};

// Citus: ALTER TABLE on distributed tables must not run inside a single
// transaction block alongside other DDL.
exports.config = { transaction: false };
