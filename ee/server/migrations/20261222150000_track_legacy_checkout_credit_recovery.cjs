exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('invoice_payment_links', 'credit_recovery_checkout')) return;
  await knex.schema.alterTable('invoice_payment_links', (table) => {
    // Link metadata can be replaced while a provider lookup is in flight.
    table.jsonb('credit_recovery_checkout');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('invoice_payment_links', 'credit_recovery_checkout'))) return;
  await knex.schema.alterTable('invoice_payment_links', (table) => {
    table.dropColumn('credit_recovery_checkout');
  });
};
