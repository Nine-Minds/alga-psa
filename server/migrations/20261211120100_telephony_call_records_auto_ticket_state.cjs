'use strict';

/**
 * When the hangup arrives while a technician is still filling the quick call
 * form, the automatic ticket is not skipped — it is *deferred*. This column is
 * what the re-check looks for, so a claim that is abandoned, cancelled or
 * expired cannot leave the call with no ticket at all.
 *
 * null is "nothing deferred" (every existing row), so there is no backfill.
 */

const TABLE_NAME = 'telephony_call_records';
const COLUMN = 'auto_ticket_state';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE_NAME, COLUMN))) {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
      table.text(COLUMN).nullable();
    });
  }

  const check = `${TABLE_NAME}_${COLUMN}_check`;
  const present = await knex.raw(
    `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass) AS present`,
    [check, TABLE_NAME]
  );
  if (!present.rows?.[0]?.present) {
    await knex.raw(`
      ALTER TABLE ${TABLE_NAME}
      ADD CONSTRAINT ${check}
      CHECK (${COLUMN} IS NULL OR ${COLUMN} IN ('deferred', 'done', 'skipped'))
    `);
  }

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_deferred_auto_ticket
    ON ${TABLE_NAME} (tenant, ${COLUMN})
    WHERE ${COLUMN} = 'deferred'
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS idx_${TABLE_NAME}_deferred_auto_ticket`);
  await knex.raw(`ALTER TABLE ${TABLE_NAME} DROP CONSTRAINT IF EXISTS ${TABLE_NAME}_${COLUMN}_check`);
  if (await knex.schema.hasColumn(TABLE_NAME, COLUMN)) {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
      table.dropColumn(COLUMN);
    });
  }
};
