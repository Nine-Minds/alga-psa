exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE documents ADD COLUMN IF NOT EXISTS issued_invoice_key text');
  await dropInvalidIndex(knex, 'documents_tenant_issued_invoice_key_unique');
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS documents_tenant_issued_invoice_key_unique
    ON documents (tenant, issued_invoice_key) WHERE issued_invoice_key IS NOT NULL
  `);
  await knex.raw('ALTER TABLE email_sending_logs ADD COLUMN IF NOT EXISTS pdf_delivery_attempt_id uuid');
  await dropInvalidIndex(knex, 'email_sending_logs_tenant_pdf_attempt_unique');
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS email_sending_logs_tenant_pdf_attempt_unique
    ON email_sending_logs (tenant, pdf_delivery_attempt_id) WHERE pdf_delivery_attempt_id IS NOT NULL
  `);
};

async function dropInvalidIndex(knex, name) {
  const { rows } = await knex.raw(`
    SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass(?) AND NOT indisvalid
  `, [name]);
  if (rows.length) await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [name]);
}

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS email_sending_logs_tenant_pdf_attempt_unique');
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS documents_tenant_issued_invoice_key_unique');
  await knex.raw('ALTER TABLE email_sending_logs DROP COLUMN IF EXISTS pdf_delivery_attempt_id');
  await knex.raw('ALTER TABLE documents DROP COLUMN IF EXISTS issued_invoice_key');
};

exports.config = { transaction: false };
