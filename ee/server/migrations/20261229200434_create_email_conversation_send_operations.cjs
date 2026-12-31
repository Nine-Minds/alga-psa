const { resolve } = require('node:path');
const { ensureTenantDistribution } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE = 'email_conversation_send_operations';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('operation_id').notNullable();
    table.uuid('conversation_id').notNullable();
    table.uuid('author_id').notNullable();
    table.integer('draft_revision').notNullable();
    table.jsonb('reviewed_envelope').notNullable();
    table.text('envelope_hash').notNullable();
    table.text('state').notNullable();
    table.boolean('outcome_unknown').notNullable().defaultTo(false);
    table.uuid('comment_id');
    table.uuid('thread_id');
    table.timestamp('created_at', { useTz: true }).notNullable();
    table.timestamp('updated_at', { useTz: true }).notNullable();
    table.primary(['tenant', 'operation_id']);
    table.index(['tenant', 'conversation_id'], 'email_conversation_send_operations_conversation_idx');
    table.check('draft_revision >= 1', [], 'email_conversation_send_operations_revision_check');
    table.check("envelope_hash ~ '^[0-9a-f]{64}$'", [], 'email_conversation_send_operations_hash_check');
    table.check("state IN ('reviewed', 'pending', 'sending', 'sent', 'failed', 'superseded')",
      [], 'email_conversation_send_operations_state_check');
    table.check(`
      (comment_id IS NULL) = (thread_id IS NULL)
      AND (state NOT IN ('pending', 'sending', 'sent', 'failed') OR comment_id IS NOT NULL)
      AND (state <> 'reviewed' OR comment_id IS NULL)
      AND (NOT outcome_unknown OR comment_id IS NOT NULL)
    `, [], 'email_conversation_send_operations_result_check');
  });
  await ensureTenantDistribution(knex, TABLE);
  await knex.schema.alterTable(TABLE, (table) => {
    table.foreign(['tenant', 'conversation_id'], 'email_conversation_send_operations_channel_fk')
      .references(['tenant', 'conversation_id']).inTable('email_conversation_channels').onDelete('CASCADE');
  });
};

exports.down = async function down(knex) {
  if (await knex(TABLE).first()) throw new Error('Cannot discard retained email conversation sends');
  await knex.schema.dropTable(TABLE);
};
