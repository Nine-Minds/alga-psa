'use strict';

/**
 * `strict_custody` on `asset_checkout_settings` (plan 2026-11-09-asset-checkout-parity,
 * S24 / PRD A11), replacing the former tenant_settings JSON key.
 *
 * Off by default; existing tenants and tenants without a settings row read `false`.
 * The setting stays hidden until the S25 UI exists.
 *
 * `asset_checkout_settings` is a distributed (Citus) table. Adding a column with a constant
 * default is a metadata-only change that Citus propagates to every shard, and it takes no
 * data-dependent locks, so it is safe to run on the distributed table. `hasColumn` makes it idempotent.
 */

exports.config = { transaction: false };

const TABLE = 'asset_checkout_settings';
const COLUMN = 'strict_custody';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} boolean NOT NULL DEFAULT false`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN ${COLUMN}`);
};
