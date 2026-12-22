/**
 * Board notification rules: customer reply trigger, rule filters, delivery toggles,
 * and unassigned escalation settings (2026-12-07, alga-2026-0003555).
 *
 * Strictly additive schema changes with backward-compatible defaults so existing
 * board_notification_rules rows preserve their exact runtime behavior. Existing
 * `notify_on_unassigned_client_reply` is left untouched.
 *
 * Every ALTER carries a single subcommand (Citus distributed table), every step
 * is guarded for idempotency, and CHECK constraints are added NOT VALID and
 * validated in the companion migration
 * 20261207120200_validate_board_notification_rule_constraints.cjs.
 */

const TABLE = 'board_notification_rules';
const UNASSIGNED_ESCALATION_CHECK = 'board_notification_rules_unassigned_escalation_minutes_check';
const ESCALATION_REPEAT_CHECK = 'board_notification_rules_escalation_repeat_minutes_check';
const ESCALATION_MAX_REMINDERS_CHECK = 'board_notification_rules_escalation_max_reminders_check';

async function constraintExists(knex, name) {
  const result = await knex.raw(
    'SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [name, `public.${TABLE}`],
  );
  return result.rows.length > 0;
}

async function addColumnIfMissing(knex, column, definition) {
  if (!(await knex.schema.hasColumn(TABLE, column))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN ${column} ${definition}`);
  }
}

async function addCheckIfMissing(knex, name, definition) {
  if (!(await constraintExists(knex, name))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${name} CHECK (${definition}) NOT VALID`);
  }
}

exports.up = async function up(knex) {
  await addColumnIfMissing(knex, 'notify_on_customer_reply', 'boolean NOT NULL DEFAULT false');
  await addColumnIfMissing(knex, 'only_when_unassigned', 'boolean NOT NULL DEFAULT false');
  await addColumnIfMissing(knex, 'exclude_automated_alerts', 'boolean NOT NULL DEFAULT false');
  await addColumnIfMissing(knex, 'filter_priority_ids', "jsonb NOT NULL DEFAULT '[]'::jsonb");
  await addColumnIfMissing(knex, 'filter_category_ids', "jsonb NOT NULL DEFAULT '[]'::jsonb");
  await addColumnIfMissing(knex, 'filter_ticket_origins', "jsonb NOT NULL DEFAULT '[]'::jsonb");
  await addColumnIfMissing(knex, 'deliver_email', 'boolean NOT NULL DEFAULT true');
  await addColumnIfMissing(knex, 'deliver_in_app', 'boolean NOT NULL DEFAULT true');
  await addColumnIfMissing(knex, 'unassigned_escalation_minutes', 'integer NULL');
  await addColumnIfMissing(knex, 'escalation_repeat_minutes', 'integer NULL');
  await addColumnIfMissing(knex, 'escalation_max_reminders', 'integer NOT NULL DEFAULT 3');

  await addCheckIfMissing(
    knex,
    UNASSIGNED_ESCALATION_CHECK,
    'unassigned_escalation_minutes IS NULL OR (unassigned_escalation_minutes >= 5 AND unassigned_escalation_minutes <= 10080)',
  );
  await addCheckIfMissing(
    knex,
    ESCALATION_REPEAT_CHECK,
    'escalation_repeat_minutes IS NULL OR (escalation_repeat_minutes >= 5 AND escalation_repeat_minutes <= 10080)',
  );
  await addCheckIfMissing(
    knex,
    ESCALATION_MAX_REMINDERS_CHECK,
    'escalation_max_reminders >= 1 AND escalation_max_reminders <= 20',
  );
};

exports.down = async function down(knex) {
  for (const name of [
    ESCALATION_MAX_REMINDERS_CHECK,
    ESCALATION_REPEAT_CHECK,
    UNASSIGNED_ESCALATION_CHECK,
  ]) {
    if (await constraintExists(knex, name)) {
      await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${name}`);
    }
  }

  for (const col of [
    'escalation_max_reminders',
    'escalation_repeat_minutes',
    'unassigned_escalation_minutes',
    'deliver_in_app',
    'deliver_email',
    'filter_ticket_origins',
    'filter_category_ids',
    'filter_priority_ids',
    'exclude_automated_alerts',
    'only_when_unassigned',
    'notify_on_customer_reply',
  ]) {
    if (await knex.schema.hasColumn(TABLE, col)) {
      await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN ${col}`);
    }
  }
};

// Citus requires DDL on distributed tables outside a transaction block.
exports.config = { transaction: false };
