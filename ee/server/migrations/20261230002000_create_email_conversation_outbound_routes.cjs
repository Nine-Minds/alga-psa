const { resolve } = require('node:path');
const { ensureTenantDistribution } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const ROUTES = 'email_conversation_outbound_routes';
const OPERATIONS = 'email_conversation_send_operations';
const CHANNELS = 'email_conversation_channels';

exports.up = async function up(knex) {
  await knex.schema.alterTable(CHANNELS, (table) => {
    table.unique(['tenant', 'conversation_id', 'mailbox_id'], 'email_conversation_channels_route_key');
  });
  await knex.schema.alterTable(OPERATIONS, (table) => {
    table.unique(['tenant', 'operation_id', 'conversation_id'], 'email_conversation_operations_route_key');
    table.text('failure_code');
  });
  await knex.raw(`CREATE INDEX email_conversation_operations_pending_idx ON ?? (tenant, updated_at, operation_id)
    WHERE state = 'pending'`, [OPERATIONS]);
  await knex.raw(`CREATE INDEX email_conversation_operations_sending_idx ON ?? (tenant, conversation_id, updated_at)
    WHERE state = 'sending'`, [OPERATIONS]);

  await knex.schema.createTable(ROUTES, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('mailbox_id').notNullable();
    table.uuid('conversation_id').notNullable();
    table.uuid('operation_id').notNullable();
    table.text('message_id').notNullable();
    table.text('reply_token_hash');
    table.boolean('issued').notNullable();
    table.timestamp('created_at', { useTz: true }).notNullable();
    // Issued ids and relay aliases occupy the same namespace.
    table.primary(['tenant', 'message_id']);
    table.unique(['tenant', 'reply_token_hash'], 'email_conversation_outbound_token_key');
    table.unique(['tenant', 'operation_id', 'issued'], 'email_conversation_outbound_operation_key');
    table.index(['tenant', 'mailbox_id', 'message_id'], 'email_conversation_outbound_mailbox_msg_idx');
    table.index(['tenant', 'mailbox_id', 'reply_token_hash'], 'email_conversation_outbound_mailbox_token_idx');
    table.index(['tenant', 'conversation_id', 'mailbox_id'], 'email_conversation_outbound_channel_idx');
    table.check(`(issued AND reply_token_hash IS NOT NULL AND reply_token_hash ~ '^[0-9a-f]{64}$')
      OR (NOT issued AND reply_token_hash IS NULL)`, [], 'email_conversation_outbound_token_check');
  });
  await ensureTenantDistribution(knex, ROUTES);
  await knex.schema.alterTable(ROUTES, (table) => {
    table.foreign(['tenant', 'conversation_id', 'mailbox_id'], 'email_conversation_outbound_channel_fk')
      .references(['tenant', 'conversation_id', 'mailbox_id']).inTable(CHANNELS).onDelete('CASCADE');
    table.foreign(['tenant', 'operation_id', 'conversation_id'], 'email_conversation_outbound_operation_fk')
      .references(['tenant', 'operation_id', 'conversation_id']).inTable(OPERATIONS).onDelete('CASCADE');
  });
};

exports.down = async function down(knex) {
  if (await knex(ROUTES).first() || await knex(OPERATIONS).whereIn('state', ['sending', 'sent', 'failed']).first()) {
    throw new Error('Cannot discard retained email delivery evidence');
  }
  await knex.schema.dropTable(ROUTES);
  await knex.schema.alterTable(OPERATIONS, (table) => {
    table.dropIndex([], 'email_conversation_operations_pending_idx');
    table.dropIndex([], 'email_conversation_operations_sending_idx');
    table.dropUnique([], 'email_conversation_operations_route_key');
    table.dropColumn('failure_code');
  });
  await knex.schema.alterTable(CHANNELS, (table) => {
    table.dropUnique([], 'email_conversation_channels_route_key');
  });
};
