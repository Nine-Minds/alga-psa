'use strict';

exports.up = async function (knex) {
  await knex.schema.alterTable('telephony_call_artifacts', (table) => {
    // Audio and transcript are delivered separately, possibly to an
    // already linked ticket. Document links can be removed by users.
    table.specificType('filed_ticket_ids', 'uuid[]').notNullable().defaultTo(knex.raw("'{}'::uuid[]"));
  });
  await knex.schema.alterTable('telephony_call_records', (table) => {
    table.timestamp('voicemail_ticket_due_at', { useTz: true }).nullable();
  });
  await knex.raw(`
    CREATE INDEX telephony_voicemail_ticket_due_idx
    ON telephony_call_records (tenant, voicemail_ticket_due_at)
    WHERE voicemail_ticket_due_at IS NOT NULL
  `);
};

exports.down = async function (knex) {
  await knex.schema.alterTable('telephony_call_records', (table) => {
    table.dropColumn('voicemail_ticket_due_at');
  });
  await knex.schema.alterTable('telephony_call_artifacts', (table) => {
    table.dropColumn('filed_ticket_ids');
  });
};
