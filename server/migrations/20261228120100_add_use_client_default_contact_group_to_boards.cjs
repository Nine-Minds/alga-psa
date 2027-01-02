'use strict';

/**
 * Whether new tickets on a board are shared with their client's default contact group.
 *
 * On for every existing and new board. It changes nothing until a client has a default group.
 */

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('boards', 'use_client_default_contact_group')) return;
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE boards ADD COLUMN IF NOT EXISTS use_client_default_contact_group boolean NOT NULL DEFAULT true'));
};

exports.down = async function down(knex) {
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE boards DROP COLUMN IF EXISTS use_client_default_contact_group'));
};
