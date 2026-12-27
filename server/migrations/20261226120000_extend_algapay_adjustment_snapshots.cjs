const breakdownTables = [
  'algapay_adjustment_components',
  'algapay_adjustment_component_allocations',
];

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE algapay_adjustments ADD COLUMN IF NOT EXISTS staff_notes text');
  await knex.raw('ALTER TABLE algapay_adjustments ADD COLUMN IF NOT EXISTS client_safe_text text');

  // A fractional quantity can round to zero gross while still consuming
  // quantity or discount. Keep that original component and its discount split.
  for (const table of breakdownTables) {
    await knex.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??', [table, `${table}_gross_minor_check`]);
    // migration-lint: allow 2 - The previous positive check proves this relaxed constraint and admission is dark.
    await knex.raw('ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (gross_minor >= 0)', [
      table, `${table}_gross_minor_check`,
    ]);
  }
};

exports.down = async function down() {
  throw new Error('Disable adjustment admission to roll back. Accepted adjustment snapshots must be retained.');
};

exports.config = { transaction: true };
