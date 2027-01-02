exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('invoice_autopay_attempts', 'submission_pending')) return;
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    // Only a new, explicitly staged claim proves that submission has not begun.
    // Existing processing attempts remain potentially submitted.
    table.boolean('submission_pending');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('invoice_autopay_attempts', 'submission_pending'))) return;
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.dropColumn('submission_pending');
  });
};
