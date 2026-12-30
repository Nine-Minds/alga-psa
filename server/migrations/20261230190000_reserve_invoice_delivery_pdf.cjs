exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE documents ADD COLUMN IF NOT EXISTS invoice_delivery_reserved boolean');
  await knex.raw('ALTER TABLE algapay_delivery_records ADD COLUMN IF NOT EXISTS invoice_attachment jsonb');
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE algapay_delivery_records DROP COLUMN IF EXISTS invoice_attachment');
  await knex.raw('ALTER TABLE documents DROP COLUMN IF EXISTS invoice_delivery_reserved');
};
