'use strict';

/**
 * `assets.requestable` (plan 2026-11-09-asset-checkout-parity, S41 / F064 / PRD H3).
 *
 * An asset a client's contacts may ask for through a service request's Equipment field.
 * Off by default, so no existing asset becomes requestable.
 *
 * `assets` is a distributed (Citus) table. Adding a column with a constant default is a
 * metadata-only change that Citus propagates to every shard and takes no data-dependent locks.
 * `hasColumn` plus `IF NOT EXISTS` make it idempotent.
 */

exports.config = { transaction: false };

const TABLE = 'assets';
const COLUMN = 'requestable';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS ${COLUMN} BOOLEAN NOT NULL DEFAULT false`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${COLUMN}`);
};
