const { resolve } = require('node:path');
const { ensureTenantDistribution, inLockBoundedTransaction } =
  require(require.resolve('./utils/citusDistribution.cjs', {
    paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
  }));

const TABLE = 'conversation_ai_runs';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw("ALTER TYPE comment_author_type ADD VALUE IF NOT EXISTS 'ai'"));
  if (!await knex.schema.hasTable(TABLE)) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('run_id').notNullable();
      // Identifiers remain available for audit if a source or destination is deleted.
      table.uuid('asker_id').notNullable();
      table.uuid('ticket_id').notNullable();
      table.text('output_kind').notNullable();
      table.uuid('output_conversation_id');
      table.string('output_fingerprint', 64).notNullable();
      table.jsonb('sources').notNullable();
      table.text('status').notNullable().defaultTo('running');
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('completed_at', { useTz: true });
      table.primary(['tenant', 'run_id']);
      table.check(`(output_kind = 'conversation' AND output_conversation_id IS NOT NULL)
        OR (output_kind = 'ticket_stream' AND output_conversation_id IS NULL)`);
      table.check(`(status = 'running' AND completed_at IS NULL)
        OR (status IN ('succeeded', 'discarded', 'failed') AND completed_at IS NOT NULL)`);
    });
  }
  await ensureTenantDistribution(knex, TABLE);
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable(TABLE) && await knex(TABLE).first('run_id')) {
    throw new Error(`Cannot discard retained ${TABLE} rows`);
  }
  await knex.schema.dropTableIfExists(TABLE);
  // PostgreSQL has no additive reversal for an enum label. Preserve it
  // for any AI comments already retained.
};
