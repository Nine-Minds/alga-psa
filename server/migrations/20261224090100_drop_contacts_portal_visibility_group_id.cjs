'use strict';

/**
 * Removes `contacts.portal_visibility_group_id`, the one-group-per-contact field that
 * `client_portal_visibility_group_contacts` replaces (filled by the previous migration).
 *
 * Refuses to drop the column while a valid assignment has no membership. The check runs after the
 * constraint statement, which already holds the table lock, so nothing can be assigned in between.
 * DROP COLUMN carries no CASCADE: an object this file does not know about stops it.
 */

const COLUMN = 'portal_visibility_group_id';
const MEMBERSHIPS = 'client_portal_visibility_group_contacts';
const GROUPS = 'client_portal_visibility_groups';

async function assertEveryAssignmentCopied(trx) {
  const { rows: tenants } = await trx.raw(`
    SELECT DISTINCT tenant FROM contacts WHERE ${COLUMN} IS NOT NULL
  `);
  for (const { tenant } of tenants) {
    const { rows: [counts] } = await trx.raw(`
      SELECT count(*) FILTER (WHERE g.group_id IS NOT NULL AND m.group_id IS NULL)::int AS uncopied,
             count(*) FILTER (WHERE g.group_id IS NULL)::int AS invalid
        FROM contacts c
        LEFT JOIN ${GROUPS} g
          ON g.tenant = c.tenant
         AND g.group_id = c.${COLUMN}
         AND g.client_id = c.client_id
        LEFT JOIN ${MEMBERSHIPS} m
          ON m.tenant = c.tenant
         AND m.group_id = c.${COLUMN}
         AND m.contact_name_id = c.contact_name_id
       WHERE c.tenant = ?
         AND c.${COLUMN} IS NOT NULL
    `, [tenant]);
    if (counts.uncopied > 0) {
      throw new Error(
        `contacts.${COLUMN}: ${counts.uncopied} assignment(s) of tenant ${tenant} have no row in ${MEMBERSHIPS}; ` +
          'the column was kept. Copy them (the INSERT in 20261224090000) and run this migration again.'
      );
    }
    if (counts.invalid > 0) {
      console.log(`contacts.${COLUMN}: tenant ${tenant}: discarding ${counts.invalid} assignment(s) to a missing or foreign group`);
    }
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('contacts', COLUMN))) return;

  const { hasCitus, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');
  const citus = await hasCitus(knex);
  await inLockBoundedTransaction(knex, async (trx) => {
    // contacts reaches reference tables through foreign keys, so Citus refuses the default parallel DDL.
    if (citus) await trx.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    // migration-lint: allow 3 - legacy single-group key, its column is removed in this file
    await trx.raw('ALTER TABLE contacts DROP CONSTRAINT IF EXISTS client_portal_contacts_visibility_group_fkey');
    await assertEveryAssignmentCopied(trx);
    // migration-lint: allow 3 - replaced by client_portal_visibility_group_contacts, backfilled by the previous migration
    await trx.raw('ALTER TABLE contacts DROP COLUMN IF EXISTS portal_visibility_group_id');
  });
};

/** One column cannot hold several groups: only contacts with exactly one membership get it back. */
exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE contacts ADD COLUMN IF NOT EXISTS portal_visibility_group_id uuid');
  if (!(await knex.schema.hasTable(MEMBERSHIPS))) return;

  const { rows: tenants } = await knex.raw(`SELECT DISTINCT tenant FROM ${MEMBERSHIPS}`);
  for (const { tenant } of tenants) {
    await knex.raw(`
      UPDATE contacts c
         SET ${COLUMN} = m.group_id
        FROM (
          SELECT contact_name_id, min(group_id::text)::uuid AS group_id
            FROM ${MEMBERSHIPS}
           WHERE tenant = ?
           GROUP BY contact_name_id
          HAVING count(*) = 1
        ) m
       WHERE c.tenant = ?
         AND c.contact_name_id = m.contact_name_id
    `, [tenant, tenant]);
    const { rows: [{ several }] } = await knex.raw(`
      SELECT count(*)::int AS several
        FROM (SELECT contact_name_id FROM ${MEMBERSHIPS} WHERE tenant = ? GROUP BY contact_name_id HAVING count(*) > 1) s
    `, [tenant]);
    if (several > 0) {
      console.log(`contacts.${COLUMN}: tenant ${tenant}: ${several} contact(s) in several groups left empty`);
    }
  }
};

exports.config = { transaction: false };
