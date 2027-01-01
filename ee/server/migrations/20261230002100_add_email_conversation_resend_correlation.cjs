const { resolve } = require('node:path');
const { ensureDistributedConcurrentIndex } = require(require.resolve('./utils/ensureDistributedConcurrentIndex.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE = 'email_conversation_send_operations';
const RECEIPT_KEY = 'email_conversation_resend_receipt_key';
const DUE_INDEX = 'email_conversation_resend_due_idx';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE ??
      ADD COLUMN IF NOT EXISTS resend_provider_id text,
      ADD COLUMN IF NOT EXISTS resend_email_id text,
      ADD COLUMN IF NOT EXISTS resend_wire_check_at timestamptz
  `, [TABLE]);
  await ensureDistributedConcurrentIndex(knex, TABLE, RECEIPT_KEY, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${RECEIPT_KEY}
      ON ${TABLE} (tenant, resend_provider_id, resend_email_id)
  `);
  await ensureDistributedConcurrentIndex(knex, TABLE, DUE_INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${DUE_INDEX}
      ON ${TABLE} (tenant, resend_wire_check_at)
      WHERE resend_wire_check_at IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    await trx.raw('LOCK TABLE ?? IN ACCESS EXCLUSIVE MODE', [TABLE]);
    if (await trx.schema.hasColumn(TABLE, 'resend_wire_check_at')
      && await trx(TABLE).whereNotNull('resend_wire_check_at').first('tenant')) {
      throw new Error('Cannot discard unresolved Resend threading evidence');
    }

    // PostgreSQL and Citus drop dependent indexes and the earlier receipt
    // constraint when their columns are removed.
    await trx.raw(`
      ALTER TABLE ??
        DROP COLUMN IF EXISTS resend_provider_id,
        DROP COLUMN IF EXISTS resend_email_id,
        DROP COLUMN IF EXISTS resend_wire_check_at
    `, [TABLE]);
  });
};
