'use strict';

const TABLE = 'telephony_providers';
const COLUMN = 'voicemail_create_tickets';

exports.up = async function (knex) {
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.schema.alterTable(TABLE, (table) => {
    table.boolean(COLUMN).notNullable().defaultTo(false);
  });
};

exports.down = async function (knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropColumn(COLUMN);
  });
};
