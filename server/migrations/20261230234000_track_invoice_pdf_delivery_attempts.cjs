exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE documents ADD COLUMN IF NOT EXISTS invoice_delivery_attempts uuid[]');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('documents', 'invoice_delivery_attempts'))) return;
  // Preserve in-flight and uncertain sends when rolling back to the boolean pin.
  await knex.raw(`
    UPDATE documents SET invoice_delivery_reserved = true
    WHERE cardinality(invoice_delivery_attempts) > 0
  `);
  await knex.raw('ALTER TABLE documents DROP COLUMN IF EXISTS invoice_delivery_attempts');
};
