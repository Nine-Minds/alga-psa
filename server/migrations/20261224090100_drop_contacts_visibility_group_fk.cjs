'use strict';

/**
 * Releases `contacts.portal_visibility_group_id`, the one-group-per-contact field that
 * `client_portal_visibility_group_contacts` replaces (filled by the previous migration).
 *
 * Only the foreign key goes, so that deleting a group is not blocked by a value nothing reads any
 * more. The column stays because the release still running during a blue/green rollout selects it.
 * A later release removes it. That release must not copy its values into memberships again: they
 * are frozen from here on and would bring back memberships that have since been removed.
 */

const COLUMN = 'portal_visibility_group_id';
const MEMBERSHIPS = 'client_portal_visibility_group_contacts';

exports.up = async function up(knex) {
  const { hasCitus, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');
  const citus = await hasCitus(knex);
  await inLockBoundedTransaction(knex, async (trx) => {
    // contacts reaches reference tables through foreign keys, so Citus refuses the default parallel DDL.
    if (citus) await trx.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    // migration-lint: allow 3 - legacy single-group key, nothing reads or writes its column any more
    await trx.raw('ALTER TABLE contacts DROP CONSTRAINT IF EXISTS client_portal_contacts_visibility_group_fkey');
  });
};

/**
 * Brings the column up to date for the previous release. One column cannot hold several groups:
 * only contacts with exactly one membership get a value. The foreign key is not restored.
 */
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(MEMBERSHIPS))) return;

  const { rows: tenants } = await knex.raw(`
    SELECT tenant FROM ${MEMBERSHIPS}
    UNION
    SELECT tenant FROM contacts WHERE ${COLUMN} IS NOT NULL
  `);
  for (const { tenant } of tenants) {
    await knex.transaction(async (trx) => {
      await trx.raw(`UPDATE contacts SET ${COLUMN} = NULL WHERE tenant = ? AND ${COLUMN} IS NOT NULL`, [tenant]);
      await trx.raw(`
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
    });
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
