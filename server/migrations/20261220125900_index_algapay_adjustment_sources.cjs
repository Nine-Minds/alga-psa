'use strict';

const { isFkCompatible } = require('./utils/citusDistribution.cjs');
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

// Extend existing unique identities to support foreign keys that verify source ownership.
const sourceIndexes = [
  ['adjustment_source_allocation_ux', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_source_allocation_ux
    ON algapay_allocation_identities (tenant, connection_id, allocation_id, invoice_id, alga_payment_id, transaction_id, currency_code)`],
  ['adjustment_source_payment_ux', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_source_payment_ux
    ON invoice_payments (tenant, payment_id, invoice_id)`],
  ['adjustment_source_invoice_ux', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_source_invoice_ux
    ON invoices (tenant, invoice_id, client_id, currency_code)`],
  ['adjustment_source_profile_ux', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_source_profile_ux
    ON client_billing_profiles (tenant, billing_profile_id, client_id)`],
  ['adjustment_source_charge_ux', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_source_charge_ux
    ON invoice_charges (tenant, item_id, invoice_id)`],
  ['adjustment_credit_tracking_ux', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_credit_tracking_ux
    ON credit_tracking (tenant, credit_id)`],
];

exports.up = async function up(knex) {
  for (const [name, sql] of sourceIndexes) {
    await ensureConcurrentIndex(knex, name, sql);
  }

  // The ledger is colocated with invoices. On Citus, credit_allocations is
  // local, so its transaction is the enforced distributed link.
  if (await isFkCompatible(knex, 'invoices', 'credit_allocations')) {
    await ensureConcurrentIndex(knex, 'adjustment_credit_allocation_ux', `
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS adjustment_credit_allocation_ux
        ON credit_allocations (tenant, allocation_id, transaction_id)
    `);
  }
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS adjustment_credit_allocation_ux');
  for (const [name] of sourceIndexes) {
    await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [name]);
  }
};

exports.config = { transaction: false };
