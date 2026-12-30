const { resolve } = require('node:path');
const helpers = { paths: [__dirname, resolve(__dirname, '../../../server/migrations')] };
const { inLockBoundedTransaction } = require(require.resolve('./utils/citusDistribution.cjs', helpers));
const { ensureConcurrentIndex } = require(require.resolve('./utils/ensureConcurrentIndex.cjs', helpers));

const INDEX = 'conversation_ai_runs_operation_idx';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await inLockBoundedTransaction(knex, async trx => {
    await trx.raw(`
      ALTER TABLE conversation_ai_runs
        ADD COLUMN IF NOT EXISTS operation_id uuid,
        ADD COLUMN IF NOT EXISTS request_fingerprint varchar(64)
    `);
  });
  await ensureConcurrentIndex(knex, INDEX, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
      ON conversation_ai_runs (tenant, operation_id)
  `);
};

exports.down = async function down(knex) {
  await inLockBoundedTransaction(knex, async trx => {
    if (await trx('conversation_ai_runs').whereNotNull('operation_id').first('run_id')) {
      throw new Error('Cannot discard retained Ask AI operation receipts');
    }
    await trx.raw(`
      ALTER TABLE conversation_ai_runs
        DROP COLUMN IF EXISTS operation_id,
        DROP COLUMN IF EXISTS request_fingerprint
    `);
  });
};
