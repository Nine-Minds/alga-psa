'use strict';

/**
 * Marks one contact group of a client as the default for its new tickets.
 *
 * The mark is on the group and not on the client, so it can only name a group of the same client and
 * goes away with the group. A constant default is a catalog-only change, so the distributed table
 * needs no backfill; the partial unique index leads with the distribution column.
 */

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const GROUPS = 'client_portal_visibility_groups';
const INDEX = 'ux_client_portal_visibility_groups_client_default';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(GROUPS, 'is_client_default'))) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.raw(`ALTER TABLE ${GROUPS} ADD COLUMN IF NOT EXISTS is_client_default boolean NOT NULL DEFAULT false`));
  }

  await ensureConcurrentIndex(knex, INDEX, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON ${GROUPS} (tenant, client_id)
    WHERE is_client_default
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw(`ALTER TABLE ${GROUPS} DROP COLUMN IF EXISTS is_client_default`));
};
