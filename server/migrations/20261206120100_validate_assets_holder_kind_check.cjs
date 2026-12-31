'use strict';

/**
 * Finishes 20261206120000_create_checkouts_ledger: validates
 * assets_holder_kind_check, which that migration added NOT VALID. The column is
 * new and holds only NULL or values that migration wrote ('contact', 'client'),
 * so validation passes; it scans under SHARE UPDATE EXCLUSIVE while reads and
 * writes continue.
 *
 * Runs outside a transaction, as the repo's migration lint requires for VALIDATE
 * CONSTRAINT. Idempotent: an already validated constraint is left alone.
 */
exports.config = { transaction: false };

const TABLE = 'assets';
const CHECK = 'assets_holder_kind_check';

exports.up = async function up(knex) {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [CHECK, TABLE],
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${CHECK}`);
  }
};

exports.down = async function down() {
  // A validated constraint is not un-validated; 20261206120000.down drops it with the column.
};
