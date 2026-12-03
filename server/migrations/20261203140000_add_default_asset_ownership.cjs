/**
 * Inventory module — default asset ownership per product.
 *
 * product_inventory_settings.default_asset_ownership (nullable) is the ownership
 * ('client' | 'msp', same values as assets.ownership) applied by
 * createAndLinkDeliveredAsset when no per-delivery override is given:
 *   override ?? default_asset_ownership ?? 'client'
 * NULL means "no product default" and falls through to 'client'. Additive only:
 * the column is NULL for every existing row, so delivered assets stay client-owned
 * until something sets a default or an override. Companion of
 * 20260702141000_add_default_asset_type / 20261201100000_add_default_asset_metadata.
 *
 * The CHECK is added NOT VALID then validated immediately: the column is new and
 * all-NULL, so validation trivially passes and takes only SHARE UPDATE EXCLUSIVE.
 */

const TABLE = 'product_inventory_settings';
const COLUMN = 'default_asset_ownership';
const CHECK = 'product_inventory_settings_default_asset_ownership_check';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} TEXT NULL`);
  }
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(
    `ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} ` +
      `CHECK (${COLUMN} IS NULL OR ${COLUMN} IN ('client', 'msp')) NOT VALID`,
  );
  await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${CHECK}`);
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${COLUMN}`);
};
