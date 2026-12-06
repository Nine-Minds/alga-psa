'use strict';

/**
 * Finishes 20261203140000_add_default_asset_ownership: validates
 * product_inventory_settings_default_asset_ownership_check, which that migration
 * added NOT VALID. The column is new and all-NULL, so validation passes; it scans
 * under SHARE UPDATE EXCLUSIVE while reads and writes continue.
 *
 * Runs outside a transaction, as the repo's migration lint requires for VALIDATE
 * CONSTRAINT. Idempotent: an already validated constraint is left alone.
 */
exports.config = { transaction: false };

const TABLE = 'product_inventory_settings';
const CHECK = 'product_inventory_settings_default_asset_ownership_check';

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
  // A validated constraint is not un-validated; 20261203140000.down drops it.
};
