exports.up = async function up(knex) {
  await knex.schema.alterTable('payment_methods', (table) => {
    table.text('bank_name');
    table.text('bank_account_type');
    table.text('bank_verification_status');
    table.text('stripe_setup_intent_id');
    table.text('stripe_mandate_id');
    table.timestamp('mandate_accepted_at', { useTz: true });
    table.text('mandate_acceptance_type');
    table.index(['tenant', 'stripe_setup_intent_id']);
    table.index(['tenant', 'stripe_mandate_id']);
  });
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
  )`);
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.boolean('is_ach').notNullable().defaultTo(false);
    table.timestamp('stripe_submission_started_at', { useTz: true });
    table.timestamp('ach_returned_at', { useTz: true });
    table.index(['tenant', 'payment_intent_id']);
  });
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
