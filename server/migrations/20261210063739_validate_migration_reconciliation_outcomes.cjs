'use strict';

/**
 * Companion validation migration for:
 *  - 20261210063738_add_migration_reconciliation_outcomes.cjs
 *
 * Validates the NOT VALID CHECK constraint on migration_staged_records under
 * SHARE UPDATE EXCLUSIVE while reads and writes continue. Idempotent: already
 * validated constraints are left alone.
 */

const STAGED_TABLE = 'migration_staged_records';
const OUTCOME_CHECK = 'chk_migration_staged_records_planned_outcome';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(STAGED_TABLE))) {
    return;
  }

  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [OUTCOME_CHECK, `public.${STAGED_TABLE}`]
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} VALIDATE CONSTRAINT ${OUTCOME_CHECK}`);
  }
};

// Validation only tightens a constraint already installed by the preceding migration.
exports.down = async function down() {};

exports.config = { transaction: false };
