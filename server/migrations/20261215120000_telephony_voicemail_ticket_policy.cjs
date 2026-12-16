'use strict';

exports.up = async function (knex) {
  await knex.schema.alterTable('telephony_providers', (table) => {
    table.boolean('voicemail_create_tickets').notNullable().defaultTo(false);
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable('telephony_providers', (table) => {
    table.dropColumn('voicemail_create_tickets');
  });
};
