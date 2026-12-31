'use strict';

/**
 * Which calls the automatic ticket is for, per provider: answered incoming,
 * missed, outgoing — as separate choices.
 *
 * NULL means "every matched call", which is exactly what the auto-ticket
 * toggle has always done, so every existing tenant keeps today's behaviour
 * with no backfill and no silent change. An empty array means "none", which is
 * a thing an admin can choose but nothing can drift into.
 */

const TABLE_NAME = 'telephony_providers';
const COLUMN = 'auto_ticket_directions';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE_NAME, COLUMN))) {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
      table.jsonb(COLUMN).nullable();
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn(TABLE_NAME, COLUMN)) {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
      table.dropColumn(COLUMN);
    });
  }
};
