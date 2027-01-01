'use strict';

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

// Settings and invoice columns for the tax provider seam (an outside service
// such as Avalara that calculates invoice tax). All are nullable with no
// default: NULL means no provider, so existing tenants behave as before.
// invoices.tax_source is separate and unchanged.
const COLUMNS = [
  // [table, column]
  ['tenant_settings', 'default_tax_provider'],
  // NULL inherits the tenant default; the value 'none' is an explicit choice.
  ['client_tax_settings', 'tax_provider_override'],
  ['invoices', 'tax_provider'],
  // The provider's tax code for a service, and the tenant default for it.
  ['service_catalog', 'provider_tax_code'],
  ['tenant_settings', 'default_provider_tax_code'],
];

// Each ALTER takes ACCESS EXCLUSIVE on a hot table, so each gets its own
// lock-bounded transaction and the migration stays safe to re-run.
exports.config = { transaction: false };

exports.up = async (knex) => {
  // Written out so the migration lint can read each statement.
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS default_tax_provider text'));
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE client_tax_settings ADD COLUMN IF NOT EXISTS tax_provider_override text'));
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tax_provider text'));
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS provider_tax_code text'));
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS default_provider_tax_code text'));
};

exports.down = async (knex) => {
  // Check everything before dropping anything.
  for (const [table, column] of COLUMNS) {
    if (await knex.schema.hasColumn(table, column) && await knex(table).whereNotNull(column).first(column)) {
      throw new Error(`Cannot discard tax provider settings held in ${table}.${column}`);
    }
  }
  for (const [table, column] of COLUMNS) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.raw('ALTER TABLE ?? DROP COLUMN IF EXISTS ??', [table, column]));
  }
};
