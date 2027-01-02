/**
 * Companion validation migration for 20261218080000_create_marketplace_renewal_window_scheduling.cjs
 * (plan pl-1c2265e9, slice S15, features F030, F031).
 *
 * Validates the additive CHECK constraints on `marketplace_workflow_occurrences`
 * under SHARE UPDATE EXCLUSIVE while reads and writes continue. Idempotent when
 * already validated.
 *
 * @param { import("knex").Knex } knex
 */

const TABLE = 'marketplace_workflow_occurrences';

const CONSTRAINTS = [
  'mwo_external_identity_requires_connection_check',
  'mwo_term_fingerprint_nonempty_check',
  'mwo_renewal_window_links_check',
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  for (const constraint of CONSTRAINTS) {
    const { rows } = await knex.raw(
      'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
      [constraint, `public.${TABLE}`]
    );
    if (rows.length > 0 && !rows[0].convalidated) {
      await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${constraint};`);
    }
  }
};

exports.down = async function down() {};

exports.config = { transaction: false };
