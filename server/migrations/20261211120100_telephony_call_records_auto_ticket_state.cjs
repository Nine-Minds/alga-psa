'use strict';

/**
 * When the hangup arrives while a technician is still filling the quick call
 * form, the automatic ticket is not skipped — it is *deferred*. This column is
 * what the re-check looks for, so a claim that is abandoned, cancelled or
 * expired cannot leave the call with no ticket at all.
 *
 * null is "nothing deferred" (every existing row), so there is no backfill.
 *
 * telephony_call_records already holds rows, so the CHECK is added NOT VALID
 * here (no full-table scan under ACCESS EXCLUSIVE). 20261211120150 validates it
 * and builds the deferred-state index CONCURRENTLY outside a transaction.
 */

const TABLE_NAME = 'telephony_call_records';
const COLUMN = 'auto_ticket_state';
const CHECK = `${TABLE_NAME}_${COLUMN}_check`;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE_NAME, COLUMN))) {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
      table.text(COLUMN).nullable();
    });
  }

  await knex.raw(`ALTER TABLE ${TABLE_NAME} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(
    `ALTER TABLE ${TABLE_NAME} ADD CONSTRAINT ${CHECK} ` +
      `CHECK (${COLUMN} IS NULL OR ${COLUMN} IN ('deferred', 'done', 'skipped')) NOT VALID`
  );
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE ${TABLE_NAME} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  if (await knex.schema.hasColumn(TABLE_NAME, COLUMN)) {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
      table.dropColumn(COLUMN);
    });
  }
};
