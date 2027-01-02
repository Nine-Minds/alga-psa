const { resolve } = require('node:path');
const { ensureConcurrentIndex } = require(require.resolve('./utils/ensureConcurrentIndex.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

exports.up = async (knex) => {
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS ach_effects jsonb NOT NULL DEFAULT \'{}\'');
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS ach_work_after timestamptz');
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS ach_review_at timestamptz');
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS ach_parked_method_at timestamptz');
  await ensureConcurrentIndex(knex, 'invoice_autopay_ach_work_idx', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS invoice_autopay_ach_work_idx ON invoice_autopay_attempts
      (tenant, ach_work_after, attempt_id) WHERE is_ach AND (status = 'processing' OR ach_effects <> '{}'::jsonb)`);
};

exports.down = async (knex) => {
  if (await knex('invoice_autopay_attempts').whereRaw("ach_effects <> '{}'::jsonb").first('attempt_id')) {
    throw new Error('Finish outstanding Stripe ACH effects before rolling back the migration');
  }
  await knex.raw('DROP INDEX invoice_autopay_ach_work_idx');
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.dropColumns('ach_effects', 'ach_work_after', 'ach_review_at', 'ach_parked_method_at');
  });
};

exports.config = { transaction: false };
