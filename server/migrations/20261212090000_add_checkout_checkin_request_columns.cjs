'use strict';

/**
 * Check-in request columns on `checkouts` (plan 2026-11-09-asset-checkout-parity,
 * S24 / PRD A11 strict custody).
 *
 * When a tenant turns on strict custody, the user holding an MSP-owned item cannot
 * check it in or transfer it themselves. They record a check-in request instead,
 * and another user with `asset_checkout:approve` completes it. The engine reads the
 * requester from these columns, never from the caller, and clears them when the
 * checkout closes.
 *
 * Additive and lock-safe: nullable columns with no default, so Postgres and Citus
 * add them as a catalog-only change on the distributed table. Idempotent.
 */

exports.config = { transaction: false };

const TABLE = 'checkouts';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw('ALTER TABLE checkouts ADD COLUMN IF NOT EXISTS checkin_requested_by UUID NULL');
  await knex.raw('ALTER TABLE checkouts ADD COLUMN IF NOT EXISTS checkin_requested_at TIMESTAMPTZ NULL');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw('ALTER TABLE checkouts DROP COLUMN IF EXISTS checkin_requested_at');
  await knex.raw('ALTER TABLE checkouts DROP COLUMN IF EXISTS checkin_requested_by');
};
