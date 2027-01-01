/**
 * Board option "Apply the reopen policy to email conversations" (Pro). Off by
 * default. It only takes effect together with inbound_reply_reopen_enabled.
 * boards is distributed on Citus; adding a column with a constant default is a
 * plain propagated ALTER TABLE.
 *
 * @param { import("knex").Knex } knex
 */
const COLUMN = 'inbound_reply_reopen_email_conversations_enabled';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('boards', COLUMN)) return;
  await knex.schema.alterTable('boards', (table) => {
    table.boolean(COLUMN).notNullable().defaultTo(false);
  });
};

/** @param { import("knex").Knex } knex */
exports.down = async function down(knex) {
  if (!await knex.schema.hasColumn('boards', COLUMN)) return;
  await knex.schema.alterTable('boards', (table) => {
    table.dropColumn(COLUMN);
  });
};
