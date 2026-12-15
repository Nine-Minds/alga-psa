/**
 * Companion validation migration for 20261208090000_add_teams_audit_change_status_action.cjs.
 *
 * Validates teams_audit_events_action_id_check under SHARE UPDATE EXCLUSIVE
 * while reads and writes continue. Idempotent when already validated.
 *
 * @param { import("knex").Knex } knex
 */

const TABLE = 'teams_audit_events';
const CONSTRAINT = 'teams_audit_events_action_id_check';

exports.up = async function up(knex) {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [CONSTRAINT, `public.${TABLE}`]
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${CONSTRAINT};`);
  }
};

exports.down = async function down() {};

exports.config = { transaction: false };
