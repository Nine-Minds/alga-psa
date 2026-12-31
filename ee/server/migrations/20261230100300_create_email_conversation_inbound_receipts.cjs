const { resolve } = require('node:path');
const { ensureCompositeFk, ensureTenantDistribution } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE = 'email_conversation_inbound_receipts';
const ROUTES = 'email_conversation_outbound_routes';

exports.up = async function up(knex) {
  // S23's mailbox_id identifies the outgoing sender address. The binding
  // records which receiving provider was connected when the route was issued.
  await knex.raw('ALTER TABLE ?? ADD COLUMN IF NOT EXISTS receiving_provider_id uuid', [ROUTES]);
  await knex.raw('ALTER TABLE ?? ADD COLUMN IF NOT EXISTS token_expires_at timestamptz', [ROUTES]);

  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('provider_id').notNullable();
      table.text('message_id').notNullable();
      table.uuid('conversation_id').notNullable();
      table.uuid('channel_mailbox_id').notNullable();
      table.uuid('publication_id');
      table.text('source_sha256').notNullable();
      table.text('sender_address').notNullable();
      table.specificType('reply_addresses', 'text[]').notNullable();
      table.timestamp('accepted_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'provider_id', 'message_id']);
      table.unique(['tenant', 'publication_id'], 'email_conversation_inbound_publication_key');
      table.index(['tenant', 'conversation_id', 'channel_mailbox_id', 'accepted_at'], 'email_conversation_inbound_channel_idx');
      table.check("source_sha256 ~ '^[0-9a-f]{64}$'", [], 'email_conversation_inbound_digest_check');
    });
  }
  await ensureTenantDistribution(knex, TABLE);
  const foreignKeys = [
    ['email_conversation_inbound_channel_fk', ['tenant', 'conversation_id', 'channel_mailbox_id'],
      'email_conversation_channels', ['tenant', 'conversation_id', 'mailbox_id']],
    ['email_conversation_inbound_publication_fk', ['tenant', 'publication_id'],
      'conversation_message_publications', ['tenant', 'operation_id']],
    ['email_conversation_inbound_provider_fk', ['provider_id', 'tenant'],
      'email_providers', ['id', 'tenant']],
  ];
  for (const [name, columns, parent, parentColumns] of foreignKeys) {
    // A distributed receipt cannot reference a coordinator-local provider.
    // The matcher enforces the tenant/provider binding at publication.
    await ensureCompositeFk(knex, {
      table: TABLE, constraint: name, columns,
      referencedTable: parent, referencedColumns: parentColumns, onDelete: 'CASCADE',
    });
  }
};

exports.down = async function down(knex) {
  await knex.raw('LOCK TABLE ??, ?? IN ACCESS EXCLUSIVE MODE', [ROUTES, TABLE]);
  if (await knex(TABLE).first('tenant') || await knex(ROUTES).whereNotNull('receiving_provider_id').first('tenant')) {
    throw new Error('Cannot discard retained conversation routing evidence');
  }
  await knex.schema.dropTable(TABLE);
  await knex.schema.alterTable(ROUTES, (table) => table.dropColumns('receiving_provider_id', 'token_expires_at'));
};
