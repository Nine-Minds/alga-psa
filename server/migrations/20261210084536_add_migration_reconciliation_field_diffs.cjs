'use strict';

/**
 * Persist structured reconciliation field differences and per-record
 * importer-wins overrides on `migration_staged_records`.
 *
 * Additive, N-1 safe, and dual-target (plain Postgres + Citus):
 * - Both columns have constant defaults ('[]'::jsonb), so PostgreSQL adds them
 *   in metadata without rewriting the table.
 * - Older writers inserting into `migration_staged_records` continue to work
 *   unmodified.
 */

const STAGED_TABLE = 'migration_staged_records';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(STAGED_TABLE)) {
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'planned_field_differences'))) {
      await knex.raw(
        `ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS planned_field_differences jsonb NOT NULL DEFAULT '[]'::jsonb`
      );
    }
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'importer_wins_fields'))) {
      await knex.raw(
        `ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS importer_wins_fields jsonb NOT NULL DEFAULT '[]'::jsonb`
      );
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable(STAGED_TABLE)) {
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS importer_wins_fields`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS planned_field_differences`);
  }
};

// Citus: ALTER TABLE on distributed tables must not run inside a single
// transaction block alongside other DDL.
exports.config = { transaction: false };
