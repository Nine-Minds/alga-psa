exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('invoice_autopay_attempts', 'submission_reservation')) return;
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    // Existing processing attempts cannot acquire a new replay window.
    table.jsonb('submission_reservation');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('invoice_autopay_attempts', 'submission_reservation'))) return;
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.dropColumn('submission_reservation');
  });
};
