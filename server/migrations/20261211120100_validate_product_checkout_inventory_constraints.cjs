'use strict';

/**
 * Finishes 20261211120000_add_product_checkout_inventory_columns (F052, F053):
 * - Validates `stock_locations_client_fk` (when present) and promotes widened
 *   `stock_locations_type_check` (adding `'client_site'`).
 * - Validates `product_inventory_settings_asset_role_check`.
 * - Promotes widened `stock_movements_type_check` (adding `'issue_out'`, `'issue_in'`).
 *
 * Runs outside a transaction (`transaction: false`) so `VALIDATE CONSTRAINT`
 * scans under SHARE UPDATE EXCLUSIVE while reads and writes continue. Idempotent.
 */

const { validateWidenedCheck, promoteWidenedCheck } = require('./utils/widenCheckIn.cjs');

exports.config = { transaction: false };

const STOCK_LOCATIONS_TABLE = 'stock_locations';
const STOCK_LOCATIONS_CLIENT_FK = 'stock_locations_client_fk';
const STOCK_LOCATIONS_TYPE_CHECK = 'stock_locations_type_check';

const PIS_TABLE = 'product_inventory_settings';
const PIS_ASSET_ROLE_CHECK = 'product_inventory_settings_asset_role_check';

const STOCK_MOVEMENTS_TABLE = 'stock_movements';
const STOCK_MOVEMENTS_TYPE_CHECK = 'stock_movements_type_check';

async function validateConstraintIfUnvalidated(knex, tableName, constraintName) {
  if (!(await knex.schema.hasTable(tableName))) return;
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [constraintName, tableName],
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE ${tableName} VALIDATE CONSTRAINT ${constraintName}`);
  }
}

exports.up = async function up(knex) {
  // Validate stock_locations client FK and promote widened location_type check
  await validateConstraintIfUnvalidated(knex, STOCK_LOCATIONS_TABLE, STOCK_LOCATIONS_CLIENT_FK);
  await validateWidenedCheck(knex, {
    table: STOCK_LOCATIONS_TABLE,
    name: STOCK_LOCATIONS_TYPE_CHECK,
  });
  await promoteWidenedCheck(knex, {
    table: STOCK_LOCATIONS_TABLE,
    name: STOCK_LOCATIONS_TYPE_CHECK,
  });

  // Validate product_inventory_settings asset_role check
  await validateConstraintIfUnvalidated(knex, PIS_TABLE, PIS_ASSET_ROLE_CHECK);

  // Promote widened stock_movements movement_type check
  await validateWidenedCheck(knex, {
    table: STOCK_MOVEMENTS_TABLE,
    name: STOCK_MOVEMENTS_TYPE_CHECK,
  });
  await promoteWidenedCheck(knex, {
    table: STOCK_MOVEMENTS_TABLE,
    name: STOCK_MOVEMENTS_TYPE_CHECK,
  });
};

exports.down = async function down() {
  // Forward-only: validated constraints are not un-validated, and widened checks are supersets.
};
