'use strict';

const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

// Storage for the tax provider seam. Money is bigint minor units.
//
// tax_provider_documents and tax_provider_line_results describe an invoice as it
// stands, so they go with the invoice or the line (ON DELETE CASCADE).
//
// tax_provider_operations is the outbound queue. Deleting an invoice must still
// void it at the provider, so the queue has NO foreign key to invoices or to
// tax_provider_documents, and each row names the provider and document itself.

const DOCUMENTS = 'tax_provider_documents';
const OPERATIONS = 'tax_provider_operations';
const LINE_RESULTS = 'tax_provider_line_results';

exports.config = { transaction: false };

exports.up = async (knex) => {
  // One CREATE TABLE statement each, so a table never exists without its keys.
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${DOCUMENTS} (
      tenant uuid NOT NULL,
      invoice_id uuid NOT NULL,
      provider text NOT NULL,
      document_code text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      input_version integer NOT NULL DEFAULT 1,
      last_error text,
      total_amount bigint,
      taxable_amount bigint,
      tax_amount bigint,
      calculated_at timestamptz,
      committed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT tax_provider_documents_pkey PRIMARY KEY (tenant, invoice_id),
      CONSTRAINT tax_provider_documents_status_check
        CHECK (status IN ('pending', 'calculated', 'failed', 'committed', 'voided'))
    )
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${OPERATIONS} (
      tenant uuid NOT NULL,
      operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL,
      provider text NOT NULL,
      document_code text NOT NULL,
      operation text NOT NULL,
      sequence_number integer NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_error text,
      payload jsonb,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT tax_provider_operations_pkey PRIMARY KEY (tenant, operation_id),
      CONSTRAINT tax_provider_operations_order_unique UNIQUE (tenant, invoice_id, sequence_number),
      CONSTRAINT tax_provider_operations_operation_check
        CHECK (operation IN ('calculate', 'commit', 'reopen', 'void', 'refund'))
    )
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${LINE_RESULTS} (
      tenant uuid NOT NULL,
      line_result_id uuid NOT NULL DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL,
      item_id uuid NOT NULL,
      jurisdiction_type text,
      jurisdiction_code text,
      jurisdiction_name text,
      tax_name text,
      rate_percent numeric(12,8),
      taxable_amount bigint,
      tax_amount bigint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT tax_provider_line_results_pkey PRIMARY KEY (tenant, line_result_id)
    )
  `);

  for (const table of [DOCUMENTS, OPERATIONS, LINE_RESULTS]) {
    await ensureTenantDistribution(knex, table);
  }

  // For a worker looking for due operations. Status values are the queue's to
  // define, so the index is not partial.
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS tax_provider_operations_due_idx
      ON ${OPERATIONS} (tenant, status, next_attempt_at)
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS tax_provider_line_results_invoice_idx
      ON ${LINE_RESULTS} (tenant, invoice_id)
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS tax_provider_line_results_item_idx
      ON ${LINE_RESULTS} (tenant, item_id)
  `);

  const keys = [
    [DOCUMENTS, 'tax_provider_documents_invoice_fk', 'invoice_id', 'invoices', 'invoice_id'],
    [LINE_RESULTS, 'tax_provider_line_results_invoice_fk', 'invoice_id', 'invoices', 'invoice_id'],
    [LINE_RESULTS, 'tax_provider_line_results_charge_fk', 'item_id', 'invoice_charges', 'item_id'],
  ];
  for (const [table, constraint, column, referencedTable, referencedColumn] of keys) {
    await inLockBoundedTransaction(knex, (trx) => ensureCompositeFk(trx, {
      table,
      constraint,
      columns: ['tenant', column],
      referencedTable,
      referencedColumns: ['tenant', referencedColumn],
      onDelete: 'CASCADE',
    }));
  }
};

exports.down = async (knex) => {
  for (const table of [OPERATIONS, LINE_RESULTS, DOCUMENTS]) {
    if (await knex.schema.hasTable(table) && await knex(table).first()) {
      throw new Error(`Cannot discard retained tax provider records in ${table}`);
    }
  }
  for (const table of [OPERATIONS, LINE_RESULTS, DOCUMENTS]) {
    await inLockBoundedTransaction(knex, (trx) => trx.raw('DROP TABLE IF EXISTS ??', [table]));
  }
};
