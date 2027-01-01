const { resolve } = require('node:path');
const { ensureTenantDistribution } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE = 'email_conversation_held_sources';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      // The inbound_email_quarantine row. Deliberately no foreign key: this row is the only
      // record of the stored object, so it must outlive the record the retention job prunes.
      table.uuid('quarantine_id').notNullable();
      table.uuid('provider_id').notNullable();
      table.text('message_id_hash').notNullable();
      table.text('object_key').notNullable();
      table.text('source_sha256').notNullable();
      table.bigInteger('source_size_bytes').notNullable();
      // The matcher's own verdict. A release must be refusable from this row alone.
      table.text('reason').notNullable();
      table.boolean('sender_authenticated').notNullable();
      table.jsonb('evidence').notNullable();
      table.timestamp('held_at', { useTz: true }).notNullable();
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.timestamp('purged_at', { useTz: true });
      table.text('resolution');
      table.uuid('resolved_by');
      table.timestamp('resolved_at', { useTz: true });
      table.primary(['tenant', 'quarantine_id']);
      table.unique(['tenant', 'provider_id', 'message_id_hash'], {
        indexName: 'email_conversation_held_message_key',
      });
      table.check("source_sha256 ~ '^[0-9a-f]{64}$'", [], 'email_conversation_held_digest_check');
    });
    await knex.raw(`CREATE INDEX email_conversation_held_unpurged_idx
      ON ${TABLE} (tenant, expires_at) WHERE purged_at IS NULL`);
  }
  await ensureTenantDistribution(knex, TABLE);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw('LOCK TABLE ?? IN ACCESS EXCLUSIVE MODE', [TABLE]);
  if (await knex(TABLE).first('tenant')) {
    throw new Error('Cannot discard the record of held conversation replies');
  }
  await knex.schema.dropTable(TABLE);
};
