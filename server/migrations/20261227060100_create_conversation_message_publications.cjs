const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

const TABLE = 'conversation_message_publications';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.transaction((trx) => trx.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('operation_id').notNullable();
      table.uuid('conversation_id').notNullable();
      table.text('owner_type').notNullable();
      table.uuid('owner_id').notNullable();
      table.uuid('author_id').notNullable();
      table.text('request_hash').notNullable();
      table.uuid('comment_id').notNullable();
      // Assigned inside the same transaction as the claim and the message.
      table.uuid('thread_id');
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'operation_id']);
      table.index(['tenant', 'owner_type', 'owner_id'], 'conversation_message_publications_owner_idx');
    }));
  }
  await ensureTenantDistribution(knex, TABLE);
  await inLockBoundedTransaction(knex, (trx) => ensureCompositeFk(trx, {
    table: TABLE,
    constraint: 'conversation_message_publications_conversation_fk',
    columns: ['tenant', 'conversation_id', 'owner_id'],
    referencedTable: 'conversations',
    referencedColumns: ['tenant', 'conversation_id', 'owner_id'],
  }));
};

exports.down = async function down(knex) {
  if ((await knex.schema.hasTable(TABLE)) && (await knex(TABLE).first())) {
    throw new Error(`Cannot discard retained ${TABLE} rows`);
  }
  await knex.schema.dropTableIfExists(TABLE);
};
