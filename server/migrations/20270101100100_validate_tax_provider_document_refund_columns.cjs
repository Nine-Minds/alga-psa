'use strict';

/**
 * Validates `tax_provider_documents_tax_date_source_check` added NOT VALID by
 * 20270101100000_add_tax_provider_document_refund_columns.cjs.
 *
 * Runs outside a transaction so VALIDATE scans under SHARE UPDATE EXCLUSIVE
 * while reads and writes continue. Idempotent: an already-validated constraint
 * is left alone.
 */
exports.config = { transaction: false };

const TABLE = 'tax_provider_documents';
const CONSTRAINT = 'tax_provider_documents_tax_date_source_check';

exports.up = async (knex) => {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [CONSTRAINT, TABLE],
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${CONSTRAINT}`);
  }
};

exports.down = async () => {
  // A validated constraint is not un-validated; 20270101100000's down removes it.
};
