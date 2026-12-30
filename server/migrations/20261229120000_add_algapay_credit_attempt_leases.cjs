const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const INDEX = 'algapay_adj_local_work_idx';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  // Keep the constraint replacement atomic while allowing the index to build concurrently.
  await knex.transaction(async (trx) => {
    await trx.raw(`
      ALTER TABLE algapay_adjustment_attempts
        ADD COLUMN IF NOT EXISTS lease_token uuid,
        ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz
    `);
    await trx.raw('ALTER TABLE algapay_adjustment_attempts DROP CONSTRAINT IF EXISTS algapay_adj_attempt_lease_pair');
    await trx.raw(`
      ALTER TABLE algapay_adjustment_attempts
        ADD CONSTRAINT algapay_adj_attempt_lease_pair CHECK (
          (lease_token IS NULL AND lease_expires_at IS NULL)
          OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND command_id IS NULL AND state = 'processing')
        ) NOT VALID
    `);
  });

  await ensureConcurrentIndex(knex, INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
      ON algapay_adjustment_attempts (tenant, updated_at, attempt_id)
      WHERE command_id IS NULL AND state IN ('reserved', 'processing')
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  await knex.transaction(async (trx) => {
    await trx.raw('ALTER TABLE algapay_adjustment_attempts DROP CONSTRAINT IF EXISTS algapay_adj_attempt_lease_pair');
    await trx.raw(`
      ALTER TABLE algapay_adjustment_attempts
        DROP COLUMN IF EXISTS lease_expires_at,
        DROP COLUMN IF EXISTS lease_token
    `);
  });
};
