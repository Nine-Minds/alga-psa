'use strict';

const TABLE = 'telephony_call_records';
const COLUMN = 'ticket_unlinked';

exports.up = async function (knex) {
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.schema.alterTable(TABLE, (table) => {
    // The interaction can be unlinked before the first media receipt exists.
    table.boolean(COLUMN).notNullable().defaultTo(false);
  });
};

exports.down = async function (knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropColumn(COLUMN);
  });
};
