'use strict';

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

// Refund tax-date provenance on tax_provider_documents (PRD §3.6, slice S12).
// All columns are nullable with no default so existing invoice rows stay NULL.
// The CHECK constraint is added NOT VALID here and validated in
// 20270101100100_validate_tax_provider_document_refund_columns.cjs.
const TABLE = 'tax_provider_documents';
const CONSTRAINT = 'tax_provider_documents_tax_date_source_check';
const COLUMNS = ['tax_date', 'tax_date_source', 'original_document_code'];

// Each ALTER takes ACCESS EXCLUSIVE on an existing table, so each gets its own
// lock-bounded transaction and the migration stays safe to re-run.
exports.config = { transaction: false };

exports.up = async (knex) => {
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tax_provider_documents ADD COLUMN IF NOT EXISTS tax_date text'));
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tax_provider_documents ADD COLUMN IF NOT EXISTS tax_date_source text'));
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tax_provider_documents ADD COLUMN IF NOT EXISTS original_document_code text'));

  const { rows } = await knex.raw(
    "SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = 'tax_provider_documents'::regclass LIMIT 1",
    [CONSTRAINT],
  );
  if (rows.length === 0) {
    await inLockBoundedTransaction(knex, (trx) => trx.raw(`
      ALTER TABLE tax_provider_documents
        ADD CONSTRAINT tax_provider_documents_tax_date_source_check
        CHECK (tax_date_source IS NULL OR tax_date_source IN ('original_invoice', 'credit_note')) NOT VALID
    `));
  }
};

exports.down = async (knex) => {
  for (const column of COLUMNS) {
    if (await knex.schema.hasColumn(TABLE, column) && await knex(TABLE).whereNotNull(column).first(column)) {
      throw new Error(`Cannot discard tax provider refund metadata held in ${TABLE}.${column}`);
    }
  }
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tax_provider_documents DROP CONSTRAINT IF EXISTS tax_provider_documents_tax_date_source_check'));
  for (const column of COLUMNS) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.raw('ALTER TABLE ?? DROP COLUMN IF EXISTS ??', [TABLE, column]));
  }
};
