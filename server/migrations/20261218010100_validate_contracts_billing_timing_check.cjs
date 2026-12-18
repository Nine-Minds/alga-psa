exports.config = { transaction: false };

/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE contracts VALIDATE CONSTRAINT contracts_billing_timing_check');
};

// 20261218010000_add_billing_timing_to_contracts.cjs owns and removes this constraint.
exports.down = async function down() {};
