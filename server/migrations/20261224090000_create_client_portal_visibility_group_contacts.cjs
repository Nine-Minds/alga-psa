'use strict';

/**
 * Contact group membership: a contact can belong to several contact groups.
 *
 *   client_portal_visibility_group_contacts (tenant, group_id, contact_name_id, created_at, created_by)
 *
 * Replaces the single `contacts.portal_visibility_group_id`, which stays unused until a later release. A group
 * belongs to one client; a membership only counts while the contact belongs to that same client, so
 * there is no client column here: readers join the group.
 *
 * Citus: distributed on `tenant`, co-located with the group tables, before the foreign keys are added
 * (their legality depends on the distribution of both sides). ensureCompositeFk skips a key it cannot
 * add, so application code deletes memberships itself and never relies on the cascade alone.
 *
 * Backfill: one co-located INSERT ... SELECT per tenant that has an assignment. An assignment whose
 * group is gone or belongs to another client granted nothing and is not copied.
 */

const TABLE = 'client_portal_visibility_group_contacts';
const GROUPS = 'client_portal_visibility_groups';

exports.up = async function up(knex) {
  const {
    canCreateDistributedTable, ensureCompositeFk, hasCitus, isDistributed,
  } = require('./utils/citusDistribution.cjs');

  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('group_id').notNullable();
      table.uuid('contact_name_id').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.uuid('created_by');

      table.primary(['tenant', 'group_id', 'contact_name_id']);
    });
  }

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_contact
    ON ${TABLE} (tenant, contact_name_id)
  `);

  if (
    (await hasCitus(knex)) &&
    (await canCreateDistributedTable(knex)) &&
    (await isDistributed(knex, GROUPS)) &&
    !(await isDistributed(knex, TABLE))
  ) {
    await knex.raw(`SELECT create_distributed_table('${TABLE}', 'tenant', colocate_with => '${GROUPS}')`);
  }

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: `${TABLE}_group_foreign`,
    columns: ['tenant', 'group_id'],
    referencedTable: GROUPS,
    referencedColumns: ['tenant', 'group_id'],
    onDelete: 'CASCADE',
  });
  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: `${TABLE}_contact_foreign`,
    columns: ['tenant', 'contact_name_id'],
    referencedTable: 'contacts',
    referencedColumns: ['tenant', 'contact_name_id'],
    onDelete: 'CASCADE',
  });

  // Nothing to copy once a later release has removed the column.
  if (!(await knex.schema.hasColumn('contacts', 'portal_visibility_group_id'))) return;

  const { rows: tenants } = await knex.raw(`
    SELECT tenant, count(*)::int AS assigned
      FROM contacts
     WHERE portal_visibility_group_id IS NOT NULL
     GROUP BY tenant
  `);
  for (const { tenant, assigned } of tenants) {
    await knex.raw(`
      INSERT INTO ${TABLE} (tenant, group_id, contact_name_id)
      SELECT c.tenant, c.portal_visibility_group_id, c.contact_name_id
        FROM contacts c
        JOIN ${GROUPS} g
          ON g.tenant = c.tenant
         AND g.group_id = c.portal_visibility_group_id
         AND g.client_id = c.client_id
       WHERE c.tenant = ?
         AND g.tenant = ?
         AND c.portal_visibility_group_id IS NOT NULL
      ON CONFLICT DO NOTHING
    `, [tenant, tenant]);
    const { rows: [{ copied }] } = await knex.raw(`
      SELECT count(*)::int AS copied
        FROM contacts c
        JOIN ${TABLE} m
          ON m.tenant = c.tenant
         AND m.contact_name_id = c.contact_name_id
         AND m.group_id = c.portal_visibility_group_id
       WHERE c.tenant = ?
         AND m.tenant = ?
    `, [tenant, tenant]);
    if (copied !== assigned) {
      console.log(`${TABLE}: tenant ${tenant}: ${assigned - copied} assignment(s) to a missing or foreign group not copied`);
    }
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};

// create_distributed_table cannot run inside a transaction on Citus.
exports.config = { transaction: false };
