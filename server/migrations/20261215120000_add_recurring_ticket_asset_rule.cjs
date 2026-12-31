'use strict';

/**
 * Asset rules on a recurring ticket definition (ee/plans/2026-12-15-recurring-ticket-asset-rules).
 *
 * `asset_rule` stores the shared asset-condition object (shared/lib/assets/assetConditionsSchema)
 * verbatim, so the schedule picks its devices when each ticket is generated instead of only from the
 * fixed per-client list. `skip_when_no_matching_assets` lets an occurrence with nothing to work on be
 * recorded as skipped rather than creating an empty ticket.
 *
 * `recurring_ticket_definitions` is a distributed (Citus) table. Adding a nullable column and one with
 * a constant default is a metadata-only change Citus propagates to every shard without taking a
 * data-dependent lock. `hasColumn` plus `IF NOT EXISTS` make it idempotent. No backfill: a definition
 * without a rule keeps behaving exactly as before.
 */

exports.config = { transaction: false };

const TABLE = 'recurring_ticket_definitions';
const RULE = 'asset_rule';
const SKIP = 'skip_when_no_matching_assets';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, RULE))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS ${RULE} JSONB NULL`);
  }
  if (!(await knex.schema.hasColumn(TABLE, SKIP))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS ${SKIP} BOOLEAN NOT NULL DEFAULT false`);
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (await knex.schema.hasColumn(TABLE, SKIP)) {
    await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${SKIP}`);
  }
  if (await knex.schema.hasColumn(TABLE, RULE)) {
    await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${RULE}`);
  }
};
