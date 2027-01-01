'use strict';

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('invoices', 'finalization_id'))) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.schema.alterTable('invoices', (table) => table.uuid('finalization_id')));
  }
  // Historical delivery rows retain NULL because their finalization cannot be inferred from a date.
  if (!(await knex.schema.hasColumn('invoice_email_deliveries', 'invoice_finalization_id'))) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.schema.alterTable('invoice_email_deliveries', (table) => table.uuid('invoice_finalization_id')));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('invoice_email_deliveries', 'invoice_finalization_id')) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.schema.alterTable('invoice_email_deliveries', (table) => table.dropColumn('invoice_finalization_id')));
  }
  if (await knex.schema.hasColumn('invoices', 'finalization_id')) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.schema.alterTable('invoices', (table) => table.dropColumn('finalization_id')));
  }
};

// Keep distributed ALTER TABLE statements in separate transactions.
exports.config = { transaction: false };
