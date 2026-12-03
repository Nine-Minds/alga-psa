/**
 * Contact groups: named bundles of a client's contacts (contact-groups feature).
 *
 * A group belongs to exactly one client and holds members from that client's
 * contact list. Selecting a group on a ticket fans out to every *active* member
 * (inactive contacts stay addressable individually but never receive group
 * mail); per-recipient authorization is enforced at send/render time in
 * application code, not here.
 *
 * Mirrors `asset_groups` (20261009124000): tenant-scoped composite keys, no
 * RLS (isolation is app-layer + Citus distribution), membership cascades with
 * the group. `notes_document_id` follows the contacts pattern
 * (20260105120000): column + partial index, no FK, because Citus refuses
 * ON DELETE SET NULL on a distributed-to-distributed FK carrying the
 * distribution key; document cleanup lives in the group note actions.
 *
 * `created_by` intentionally carries no FK (same bargain as asset_groups):
 * user deletion must not disturb group history.
 */

const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('contact_groups'))) {
    await knex.schema.createTable('contact_groups', (table) => {
      table.uuid('tenant').notNullable().references('tenant').inTable('tenants');
      table.uuid('group_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('client_id').notNullable();
      table.text('name').notNullable();
      table.text('description').nullable();
      table.uuid('notes_document_id').nullable();
      table.uuid('created_by').nullable();
      table.boolean('is_inactive').notNullable().defaultTo(false);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'group_id']);
      table.unique(['tenant', 'client_id', 'name'], 'contact_groups_tenant_client_name_uk');
      table.foreign(['tenant', 'client_id']).references(['tenant', 'client_id']).inTable('clients');
      table.index(['tenant', 'client_id'], 'idx_contact_groups_client');
      table.index(['tenant', 'notes_document_id'], 'idx_contact_groups_notes_document');
    });
  }

  if (!(await knex.schema.hasTable('contact_group_members'))) {
    await knex.schema.createTable('contact_group_members', (table) => {
      table.uuid('tenant').notNullable().references('tenant').inTable('tenants');
      table.uuid('group_id').notNullable();
      table.uuid('contact_name_id').notNullable();
      table.timestamp('added_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.uuid('added_by').nullable();
      // Member order is user-editable: the first active member is the group's
      // single address wherever only one fits (e.g. the Stripe customer email).
      table.integer('position').notNullable().defaultTo(0);

      table.primary(['tenant', 'group_id', 'contact_name_id']);
      table.foreign(['tenant', 'group_id']).references(['tenant', 'group_id']).inTable('contact_groups').onDelete('CASCADE');
      table.foreign(['tenant', 'contact_name_id']).references(['tenant', 'contact_name_id']).inTable('contacts').onDelete('CASCADE');
      table.index(['tenant', 'contact_name_id'], 'idx_contact_group_members_contact');
    });
  }

  await ensureTenantDistribution(knex, 'contact_groups');
  await ensureTenantDistribution(knex, 'contact_group_members');
};

exports.down = async function down() {
  throw new Error('create_contact_groups is forward-only; drop the tables in a later contract migration');
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
