/**
 * Persist contract-wide billing timing default on contracts so resuming a draft
 * preserves whether each fixed-fee line and the products line inherits the
 * contract default or explicitly overrides it.
 *
 * Nullable with no backfill so existing/legacy rows remain NULL and fall back
 * to line-based inference on resume.
 *
 * The CHECK constraint is added NOT VALID here and validated in
 * 20261218010100_validate_contracts_billing_timing_check.cjs.
 *
 * @param { import('knex').Knex } knex
 */
exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE contracts
    ADD COLUMN IF NOT EXISTS billing_timing varchar(16)
  `);

  await knex.raw(`
    ALTER TABLE contracts
    DROP CONSTRAINT IF EXISTS contracts_billing_timing_check
  `);
  await knex.raw(`
    ALTER TABLE contracts
    ADD CONSTRAINT contracts_billing_timing_check
    CHECK (billing_timing IS NULL OR billing_timing IN ('arrears', 'advance')) NOT VALID
  `);
};

/** @param { import('knex').Knex } knex */
exports.down = async function down(knex) {
  await knex.raw(`
    ALTER TABLE contracts
    DROP CONSTRAINT IF EXISTS contracts_billing_timing_check
  `);
  await knex.raw(`
    ALTER TABLE contracts
    DROP COLUMN IF EXISTS billing_timing
  `);
};
