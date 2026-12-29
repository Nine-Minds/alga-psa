// Validate the bank-method check that 20261228031312 adds NOT VALID, without blocking writes.
exports.up = async function up(knex) {
  const { rows } = await knex.raw(
    "SELECT convalidated FROM pg_constraint WHERE conname = 'payment_methods_stripe_bank_check' AND conrelid = 'payment_methods'::regclass"
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw('ALTER TABLE payment_methods VALIDATE CONSTRAINT payment_methods_stripe_bank_check');
  }
};

// Validation has nothing to undo; 20261228031312's down drops the constraint.
exports.down = async function down() {};

exports.config = { transaction: false };
