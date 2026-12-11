/**
 * Companion validation migration for:
 *  - 20261207120000_extend_board_notification_rules_filters_and_escalations.cjs
 *  - 20261207120100_add_board_notification_chat_channel_recipients.cjs
 *
 * Validates the NOT VALID CHECK constraints installed by those migrations under
 * SHARE UPDATE EXCLUSIVE while reads and writes continue. Idempotent: already
 * validated constraints are left alone.
 */

const RULES_TABLE = 'board_notification_rules';
const RECIPIENTS_TABLE = 'board_notification_rule_recipients';

async function validateConstraintIfNeeded(knex, table, constraint) {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [constraint, `public.${table}`],
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${constraint}`);
  }
}

exports.up = async function up(knex) {
  await validateConstraintIfNeeded(
    knex,
    RULES_TABLE,
    'board_notification_rules_unassigned_escalation_minutes_check',
  );
  await validateConstraintIfNeeded(
    knex,
    RULES_TABLE,
    'board_notification_rules_escalation_repeat_minutes_check',
  );
  await validateConstraintIfNeeded(
    knex,
    RULES_TABLE,
    'board_notification_rules_escalation_max_reminders_check',
  );
  await validateConstraintIfNeeded(
    knex,
    RECIPIENTS_TABLE,
    'board_notification_rule_recipients_type_check',
  );
  await validateConstraintIfNeeded(
    knex,
    RECIPIENTS_TABLE,
    'board_notification_rule_recipients_shape_check',
  );
};

// Validation only tightens constraints already installed by the preceding migrations.
exports.down = async function down() {};

exports.config = { transaction: false };
