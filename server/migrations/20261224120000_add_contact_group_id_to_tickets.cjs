'use strict';

/**
 * A ticket can carry one contact group of its client, next to its requester.
 *
 * Step 1 of 2 (additive, lock-safe, idempotent): the nullable column, a partial index built
 * concurrently, and the foreign key added NOT VALID. 20261224120100 validates the key.
 *
 * The key has no delete action: a composite SET NULL would also null `tenant`, and Citus refuses it
 * on a distributed table. Deleting a group clears its tickets in application code
 * (packages/core/src/config/deletion/contactGroupCleanup.ts).
 */

const { hasConstraint, inLockBoundedTransaction, isFkCompatible } = require('./utils/citusDistribution.cjs');
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const GROUPS = 'client_portal_visibility_groups';
const INDEX = 'idx_tickets_tenant_contact_group';
const FOREIGN_KEY = 'tickets_contact_group_foreign';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('tickets', 'contact_group_id'))) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.raw('ALTER TABLE tickets ADD COLUMN IF NOT EXISTS contact_group_id uuid NULL'));
  }

  await ensureConcurrentIndex(knex, INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON tickets (tenant, contact_group_id)
    WHERE contact_group_id IS NOT NULL
  `);

  if (await hasConstraint(knex, 'tickets', FOREIGN_KEY)) return;
  if (!(await isFkCompatible(knex, 'tickets', GROUPS))) {
    console.log(`tickets and ${GROUPS} have incompatible distribution - skipping foreign key ${FOREIGN_KEY}`);
    return;
  }
  await inLockBoundedTransaction(knex, async (trx) => {
    await trx.raw(`ALTER TABLE tickets DROP CONSTRAINT IF EXISTS ${FOREIGN_KEY}`);
    await trx.raw(`
      ALTER TABLE tickets
      ADD CONSTRAINT ${FOREIGN_KEY} FOREIGN KEY (tenant, contact_group_id)
      REFERENCES ${GROUPS} (tenant, group_id) NOT VALID
    `);
  });
};

exports.down = async function down(knex) {
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw(`ALTER TABLE tickets DROP CONSTRAINT IF EXISTS ${FOREIGN_KEY}`));
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE tickets DROP COLUMN IF EXISTS contact_group_id'));
};
