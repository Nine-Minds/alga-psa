/**
 * Board notification rules: provider-agnostic chat channel recipients
 * (2026-12-07, alga-2026-0003555).
 *
 * Adds recipient_type = 'chat_channel' to board_notification_rule_recipients with
 * nullable channel_provider, channel_external_id, channel_container_id, and
 * channel_display_name columns, widens the type and shape CHECK constraints as
 * NOT VALID (validated in 20261207120200_validate_board_notification_rule_constraints.cjs),
 * and adds a tenant-leading partial unique index for chat_channel rows.
 *
 * Every ALTER carries one subcommand (Citus) and every step is re-runnable.
 */

const TABLE = 'board_notification_rule_recipients';
const TYPE_CHECK = 'board_notification_rule_recipients_type_check';
const SHAPE_CHECK = 'board_notification_rule_recipients_shape_check';
const CHAT_CHANNEL_INDEX = 'board_notification_rule_recipients_chat_channel_uq';

const COLUMNS = [
  'channel_provider',
  'channel_external_id',
  'channel_container_id',
  'channel_display_name',
];

async function constraintExists(knex, name) {
  const result = await knex.raw(
    'SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [name, `public.${TABLE}`],
  );
  return result.rows.length > 0;
}

async function dropConstraintIfExists(knex, name) {
  if (await constraintExists(knex, name)) {
    await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${name}`);
  }
}

async function replaceConstraint(knex, name, definition) {
  await dropConstraintIfExists(knex, name);
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${name} CHECK (${definition}) NOT VALID`);
}

exports.up = async function up(knex) {
  for (const col of COLUMNS) {
    if (!(await knex.schema.hasColumn(TABLE, col))) {
      await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN ${col} text NULL`);
    }
  }

  // Keep 'user', 'team', 'email' in order before 'chat_channel' for compatibility
  // with existing constraint-definition assertions.
  await replaceConstraint(
    knex,
    TYPE_CHECK,
    `recipient_type IN ('user', 'team', 'email', 'chat_channel')`,
  );
  await replaceConstraint(
    knex,
    SHAPE_CHECK,
    `
      (recipient_type = 'user' AND user_id IS NOT NULL AND team_id IS NULL AND email IS NULL AND channel_provider IS NULL AND channel_external_id IS NULL AND channel_container_id IS NULL AND channel_display_name IS NULL)
      OR (recipient_type = 'team' AND team_id IS NOT NULL AND user_id IS NULL AND email IS NULL AND channel_provider IS NULL AND channel_external_id IS NULL AND channel_container_id IS NULL AND channel_display_name IS NULL)
      OR (recipient_type = 'email' AND email IS NOT NULL AND user_id IS NULL AND team_id IS NULL AND channel_provider IS NULL AND channel_external_id IS NULL AND channel_container_id IS NULL AND channel_display_name IS NULL)
      OR (recipient_type = 'chat_channel' AND channel_provider IS NOT NULL AND channel_external_id IS NOT NULL AND user_id IS NULL AND team_id IS NULL AND email IS NULL)
    `,
  );

  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${CHAT_CHANNEL_INDEX}
    ON ${TABLE} (tenant, rule_id, channel_provider, channel_external_id)
    WHERE recipient_type = 'chat_channel'
  `);
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn(TABLE, 'channel_provider')) {
    await knex.raw(`DELETE FROM ${TABLE} WHERE recipient_type = 'chat_channel'`);
  }
  await knex.raw(`DROP INDEX IF EXISTS ${CHAT_CHANNEL_INDEX}`);

  await replaceConstraint(
    knex,
    SHAPE_CHECK,
    `
      (recipient_type = 'user' AND user_id IS NOT NULL AND team_id IS NULL AND email IS NULL)
      OR (recipient_type = 'team' AND team_id IS NOT NULL AND user_id IS NULL AND email IS NULL)
      OR (recipient_type = 'email' AND email IS NOT NULL AND user_id IS NULL AND team_id IS NULL)
    `,
  );
  await replaceConstraint(knex, TYPE_CHECK, `recipient_type IN ('user', 'team', 'email')`);

  for (const col of [...COLUMNS].reverse()) {
    if (await knex.schema.hasColumn(TABLE, col)) {
      await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN ${col}`);
    }
  }
};

// Citus requires constraint/DDL manipulation on distributed tables outside a transaction block.
exports.config = { transaction: false };
