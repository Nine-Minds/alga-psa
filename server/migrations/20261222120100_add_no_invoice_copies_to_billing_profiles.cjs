'use strict';

/**
 * "Do not send copies for this profile." A profile with no copy recipients of its own uses the
 * client's list, so an empty list cannot also mean "none": this switch says it explicitly.
 */

const TABLE = 'client_billing_profiles';
const COLUMN = 'no_invoice_copies';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');
  await inLockBoundedTransaction(knex, (trx) =>
    trx.schema.alterTable(TABLE, (table) => {
      table.boolean(COLUMN).notNullable().defaultTo(false);
    }));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropColumn(COLUMN);
  });
};

// ALTER TABLE on a Citus-distributed table must not share a transaction with other DDL.
exports.config = { transaction: false };
