const { resolve } = require('node:path');
const { ensureConcurrentIndex } = require(require.resolve('./utils/ensureConcurrentIndex.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS bank_name text');
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS bank_account_type text');
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS bank_verification_status text');
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS stripe_setup_intent_id text');
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS stripe_mandate_id text');
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS mandate_accepted_at timestamptz');
  await knex.raw('ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS mandate_acceptance_type text');
  await ensureConcurrentIndex(knex, 'payment_methods_tenant_stripe_setup_intent_id_index', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS payment_methods_tenant_stripe_setup_intent_id_index
      ON payment_methods (tenant, stripe_setup_intent_id)`);
  await ensureConcurrentIndex(knex, 'payment_methods_tenant_stripe_mandate_id_index', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS payment_methods_tenant_stripe_mandate_id_index
      ON payment_methods (tenant, stripe_mandate_id)`);
  // Validated by 20261228035500 so existing rows are checked without blocking writes.
  await knex.raw('ALTER TABLE payment_methods DROP CONSTRAINT IF EXISTS payment_methods_stripe_bank_check');
  await knex.raw(`ALTER TABLE payment_methods ADD CONSTRAINT payment_methods_stripe_bank_check CHECK (
    bank_verification_status IS NULL OR (
      type = 'bank_account' AND provider_type IS NOT DISTINCT FROM 'stripe'
      AND brand IS NULL AND exp_month IS NULL AND exp_year IS NULL
      AND last4 ~ '^[0-9]{4}$'
      AND bank_verification_status IN ('pending','verified','failed','expired')
      AND (status <> 'active' OR (
        bank_verification_status = 'verified' AND stripe_setup_intent_id IS NOT NULL
        AND stripe_mandate_id IS NOT NULL AND mandate_accepted_at IS NOT NULL
        AND (mandate_acceptance_type IN ('online','offline')) IS TRUE
      ))
    )
  ) NOT VALID`);
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS is_ach boolean NOT NULL DEFAULT false');
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS stripe_submission_started_at timestamptz');
  await knex.raw('ALTER TABLE invoice_autopay_attempts ADD COLUMN IF NOT EXISTS ach_returned_at timestamptz');
  await ensureConcurrentIndex(knex, 'invoice_autopay_attempts_tenant_payment_intent_id_index', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS invoice_autopay_attempts_tenant_payment_intent_id_index
      ON invoice_autopay_attempts (tenant, payment_intent_id)`);
};

exports.down = async function down(knex) {
  // Downgraded application code only knows how to charge cards.
  await knex('payment_methods').whereNotNull('bank_verification_status')
    .update({ status: 'requires_update', is_default: false });
  await knex('billing_profile_autopay').whereExists(knex('payment_methods').select(1)
    .whereRaw('payment_methods.tenant = billing_profile_autopay.tenant')
    .whereRaw('payment_methods.payment_method_id = billing_profile_autopay.payment_method_id')
    .whereNotNull('bank_verification_status'))
    .update({ is_enabled: false, disabled_at: knex.fn.now(), disabled_reason: 'ach_unavailable' });
  if (await knex('invoice_autopay_attempts').where({ is_ach: true, status: 'processing' }).first()) {
    throw new Error('Resolve pending Stripe bank debits before rolling back ACH support');
  }
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.dropIndex(['tenant', 'payment_intent_id']);
    table.dropColumns('is_ach', 'stripe_submission_started_at', 'ach_returned_at');
  });
  await knex.raw('ALTER TABLE payment_methods DROP CONSTRAINT payment_methods_stripe_bank_check');
  await knex.schema.alterTable('payment_methods', (table) => {
    table.dropIndex(['tenant', 'stripe_setup_intent_id']);
    table.dropIndex(['tenant', 'stripe_mandate_id']);
    table.dropColumns('bank_name', 'bank_account_type', 'bank_verification_status',
      'stripe_setup_intent_id', 'stripe_mandate_id', 'mandate_accepted_at', 'mandate_acceptance_type');
  });
};

exports.config = { transaction: false };
