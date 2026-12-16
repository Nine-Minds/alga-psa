'use strict';

exports.up = async function (knex) {
  await knex.schema.alterTable('telephony_call_records', (table) => {
    // The interaction can be unlinked before the first media receipt exists.
    table.boolean('ticket_unlinked').notNullable().defaultTo(false);
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable('telephony_call_records', (table) => {
    table.dropColumn('ticket_unlinked');
  });
};
