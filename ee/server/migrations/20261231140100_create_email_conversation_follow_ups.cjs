const { resolve } = require('node:path');
const { ensureCompositeFk, ensureTenantDistribution } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE = 'email_conversation_follow_ups';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('source_conversation_id').notNullable();
      table.uuid('source_ticket_id').notNullable();
      table.uuid('destination_conversation_id').notNullable();
      table.uuid('destination_ticket_id').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'source_conversation_id']);
      table.unique(['tenant', 'destination_conversation_id']);
      table.unique(['tenant', 'destination_ticket_id']);
      table.check('source_conversation_id <> destination_conversation_id AND source_ticket_id <> destination_ticket_id');
    });
  }
  await ensureTenantDistribution(knex, TABLE);
  await ensureCompositeFk(knex, {
    table: TABLE, constraint: 'email_conversation_follow_up_source_fk',
    columns: ['tenant', 'source_conversation_id', 'source_ticket_id'],
    referencedTable: 'conversations', referencedColumns: ['tenant', 'conversation_id', 'owner_id'],
    onDelete: 'CASCADE',
  });
  // Retain the destination IDs if it is deleted. An old thread must quarantine
  // in that case, rather than silently create a second follow-up.
};

exports.down = async function down(knex) {
  await knex.raw('LOCK TABLE ?? IN ACCESS EXCLUSIVE MODE', [TABLE]);
  if (await knex(TABLE).first('tenant')) throw new Error('Cannot discard retained email conversation follow-up links');
  await knex.schema.dropTable(TABLE);
};
