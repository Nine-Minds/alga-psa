const { resolve } = require('node:path');
const { ensureTenantDistribution, hasConstraint } = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const { ensureDistributedConcurrentIndex } = require(require.resolve('./utils/ensureDistributedConcurrentIndex.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const ROUTES = 'email_conversation_outbound_routes';
const OPERATIONS = 'email_conversation_send_operations';
const CHANNELS = 'email_conversation_channels';

const CHANNEL_KEY = 'email_conversation_channels_route_key';
const OPERATION_KEY = 'email_conversation_operations_route_key';
const PENDING_INDEX = 'email_conversation_operations_pending_idx';
const SENDING_INDEX = 'email_conversation_operations_sending_idx';
const CHANNEL_FK = 'email_conversation_outbound_channel_fk';
const OPERATION_FK = 'email_conversation_outbound_operation_fk';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE ?? ADD COLUMN IF NOT EXISTS failure_code text', [OPERATIONS]);

  // PostgreSQL accepts these non-partial unique indexes as FK targets.
  await ensureDistributedConcurrentIndex(knex, CHANNELS, CHANNEL_KEY, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${CHANNEL_KEY}
      ON ${CHANNELS} (tenant, conversation_id, mailbox_id)
  `);
  await ensureDistributedConcurrentIndex(knex, OPERATIONS, OPERATION_KEY, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${OPERATION_KEY}
      ON ${OPERATIONS} (tenant, operation_id, conversation_id)
  `);
  await ensureDistributedConcurrentIndex(knex, OPERATIONS, PENDING_INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${PENDING_INDEX}
      ON ${OPERATIONS} (tenant, updated_at, operation_id)
      WHERE state = 'pending'
  `);
  await ensureDistributedConcurrentIndex(knex, OPERATIONS, SENDING_INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${SENDING_INDEX}
      ON ${OPERATIONS} (tenant, conversation_id, updated_at)
      WHERE state = 'sending'
  `);

  // Knex emits separate statements for the table, its constraints and indexes.
  // Commit them together with distribution and the foreign keys.
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable(ROUTES))) {
      await trx.schema.createTable(ROUTES, (table) => {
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
    }
    await ensureTenantDistribution(trx, ROUTES);
    if (!(await hasConstraint(trx, ROUTES, CHANNEL_FK))) {
      await trx.schema.alterTable(ROUTES, (table) => {
        table.foreign(['tenant', 'conversation_id', 'mailbox_id'], CHANNEL_FK)
          .references(['tenant', 'conversation_id', 'mailbox_id']).inTable(CHANNELS).onDelete('CASCADE');
      });
    }
    if (!(await hasConstraint(trx, ROUTES, OPERATION_FK))) {
      await trx.schema.alterTable(ROUTES, (table) => {
        table.foreign(['tenant', 'operation_id', 'conversation_id'], OPERATION_FK)
          .references(['tenant', 'operation_id', 'conversation_id']).inTable(OPERATIONS).onDelete('CASCADE');
      });
    }
  });
};

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    // Block delivery writes between the evidence check and the destructive DDL.
    const hasRoutes = await trx.schema.hasTable(ROUTES);
    await trx.raw('LOCK TABLE ??, ?? IN ACCESS EXCLUSIVE MODE', [CHANNELS, OPERATIONS]);
    if (hasRoutes) await trx.raw('LOCK TABLE ?? IN ACCESS EXCLUSIVE MODE', [ROUTES]);
    if ((hasRoutes && await trx(ROUTES).first('tenant'))
      || await trx(OPERATIONS).whereIn('state', ['sending', 'sent', 'failed']).first('tenant')) {
      throw new Error('Cannot discard retained email delivery evidence');
    }

    await trx.schema.dropTableIfExists(ROUTES);
    // Earlier builds used named unique constraints backed by indexes of the same names.
    await trx.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??', [CHANNELS, CHANNEL_KEY]);
    await trx.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??', [OPERATIONS, OPERATION_KEY]);
    await trx.raw('DROP INDEX IF EXISTS ??', [CHANNEL_KEY]);
    await trx.raw('DROP INDEX IF EXISTS ??', [OPERATION_KEY]);
    await trx.raw('DROP INDEX IF EXISTS ??', [PENDING_INDEX]);
    await trx.raw('DROP INDEX IF EXISTS ??', [SENDING_INDEX]);
    await trx.raw('ALTER TABLE ?? DROP COLUMN IF EXISTS failure_code', [OPERATIONS]);
  });
};
