exports.up = async function up(knex) {
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    // Only a new, explicitly staged claim proves that submission has not begun.
    // Existing processing attempts remain potentially submitted.
    table.boolean('submission_pending');
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.dropColumn('submission_pending');
  });
};
