const { resolve } = require('node:path');
const { ensureTenantDistribution } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const CHANNELS = 'email_conversation_channels';
const CORRESPONDENTS = 'email_conversation_correspondents';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(CHANNELS))) {
    await knex.schema.createTable(CHANNELS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('conversation_id').notNullable();
      table.uuid('mailbox_id').notNullable();
      table.text('subject').notNullable();
      table.text('root_message_id');
      table.specificType('reference_chain', 'text[]').notNullable().defaultTo('{}');
      table.integer('revision').notNullable().defaultTo(1);
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.timestamp('updated_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'conversation_id']);
      table.index(['tenant', 'mailbox_id'], 'email_conversation_channels_mailbox_idx');
      table.check('revision >= 1', [], 'email_conversation_channels_revision_check');
    });
    await ensureTenantDistribution(knex, CHANNELS);
    await knex.schema.alterTable(CHANNELS, (table) => {
      table.foreign(['tenant', 'conversation_id'], 'email_conversation_channels_conversation_fk')
        .references(['tenant', 'conversation_id']).inTable('conversations').onDelete('CASCADE');
      table.foreign(['tenant', 'mailbox_id'], 'email_conversation_channels_mailbox_fk')
        .references(['tenant', 'sender_id']).inTable('email_sender_addresses').onDelete('RESTRICT');
    });
  }

  if (!(await knex.schema.hasTable(CORRESPONDENTS))) {
    await knex.schema.createTable(CORRESPONDENTS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('conversation_id').notNullable();
      table.text('email_address').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'conversation_id', 'email_address']);
      table.check("email_address <> '' AND email_address = lower(btrim(email_address))",
        [], 'email_conversation_correspondents_normalized_address_check');
    });
    await ensureTenantDistribution(knex, CORRESPONDENTS);
    await knex.schema.alterTable(CORRESPONDENTS, (table) => {
      table.foreign(['tenant', 'conversation_id'], 'email_conversation_correspondents_channel_fk')
        .references(['tenant', 'conversation_id']).inTable(CHANNELS).onDelete('CASCADE');
    });
  }
};

exports.down = async function down(knex) {
  if (await knex(CHANNELS).first()) throw new Error('Cannot discard retained email conversations');
  await knex.schema.dropTable(CORRESPONDENTS);
  await knex.schema.dropTable(CHANNELS);
};
