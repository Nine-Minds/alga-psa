/**
 * Teams change_status action audit support (alga-2026-0003555 / F015):
 * widens teams_audit_events_action_id_check to include 'change_status'.
 *
 * Uses separate single-subcommand ALTER TABLE statements with NOT VALID
 * (validated in 20261208090100_validate_teams_audit_change_status_action.cjs)
 * for Citus compatibility and lock safety.
 *
 * @param { import("knex").Knex } knex
 */

const TABLE = 'teams_audit_events';
const CONSTRAINT = 'teams_audit_events_action_id_check';

const PRIOR_AUDIT_ACTION_IDS = [
  'assign_ticket',
  'add_note',
  'reply_to_contact',
  'log_time',
  'approval_response',
  'create_ticket_from_message',
  'update_from_message',
];

const AUDIT_ACTION_IDS = [
  ...PRIOR_AUDIT_ACTION_IDS,
  'change_status',
];

async function replaceConstraint(knex, actionIds) {
  const allowedList = actionIds.map((actionId) => `'${actionId}'`).join(', ');
  await knex.raw(`
    ALTER TABLE ${TABLE}
      DROP CONSTRAINT IF EXISTS ${CONSTRAINT};
  `);
  await knex.raw(`
    ALTER TABLE ${TABLE}
      ADD CONSTRAINT ${CONSTRAINT}
      CHECK (action_id IN (${allowedList})) NOT VALID;
  `);
}

exports.up = async function up(knex) {
  await replaceConstraint(knex, AUDIT_ACTION_IDS);
};

exports.down = async function down(knex) {
  await knex(TABLE).where({ action_id: 'change_status' }).delete();
  await replaceConstraint(knex, PRIOR_AUDIT_ACTION_IDS);
};

exports.config = { transaction: false };
