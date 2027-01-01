// migration-lint: allow 6 - Only adds the nullable submission_reservation column if missing; no ACH migration reads or writes it, so the schema is the same before or after 20261228031312 and 20261228035400.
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
