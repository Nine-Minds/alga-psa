const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

const TABLE = 'conversation_lineage';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('ticket_id').notNullable();
      table.uuid('destination_comment_id').notNullable();
      table.uuid('destination_conversation_id');
      table.uuid('source_comment_id').notNullable();
      table.uuid('source_conversation_id');
      table.timestamp('source_revision', { useTz: true }).notNullable();
      table.text('source_content_hash').notNullable();
      table.uuid('file_operation_id');
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'destination_comment_id']);
      table.unique(['tenant', 'file_operation_id']);
      table.index(['tenant', 'ticket_id']);
      table.check("source_content_hash ~ '^[0-9a-f]{64}$'");
      table.check('source_comment_id <> destination_comment_id');
    });
  }
  await ensureTenantDistribution(knex, TABLE);
  await inLockBoundedTransaction(knex, async (trx) => {
    await ensureCompositeFk(trx, {
      table: TABLE, constraint: 'conversation_lineage_ticket_fk', columns: ['tenant', 'ticket_id'],
      referencedTable: 'tickets', referencedColumns: ['tenant', 'ticket_id'],
    });
  });
};

// Message and conversation ids are historical references. Their removal must not erase lineage.
exports.down = async function down(knex) {
  await inLockBoundedTransaction(knex, async (trx) => {
    if (!(await trx.schema.hasTable(TABLE))) return;
    if (await trx(TABLE).first()) throw new Error('Cannot discard retained conversation lineage');
    await trx.schema.dropTable(TABLE);
  });
};
