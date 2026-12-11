/**
 * Add contact_group_id to tickets (contact-groups feature).
 *
 * Selecting a contact group on a ticket works the way assigned_team_id works:
 * the ticket carries the group identity, and every *active* member receives the
 * ticket's client-facing mail through the email fanout (per-recipient contact
 * authorization is enforced at send/render time, not by this column). The
 * requester stays a single contact — `contact_name_id` is untouched.
 *
 * The FK is co-located (both tables are distributed by `tenant`). Group
 * deletion clears ticket references in the application before deleting the
 * group; a composite-key SET NULL would also null the non-null tenant column
 * and is unsupported for distributed Citus tables.
 *
 * NOTE: tickets is distributed in Citus, so ALTER TABLE must run outside a
 * transaction.
 */
exports.up = async function up(knex) {
  const hasColumn = await knex.schema.hasColumn('tickets', 'contact_group_id');
  if (!hasColumn) {
    await knex.schema.alterTable('tickets', (table) => {
      table.uuid('contact_group_id').nullable();
    });
  }

  await knex.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_tenant_contact_group
    ON tickets (tenant, contact_group_id)
    WHERE contact_group_id IS NOT NULL
  `);

  const fk = await knex.raw(`
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tickets_tenant_contact_group_id_foreign'
  `);
  if (fk.rows.length === 0) {
    // NOT VALID skips the scan of existing tickets while holding the lock;
    // 20261202120100_validate_tickets_contact_group_fk validates it under a
    // SHARE UPDATE EXCLUSIVE lock.
    await knex.raw(`
      ALTER TABLE tickets
      ADD CONSTRAINT tickets_tenant_contact_group_id_foreign
      FOREIGN KEY (tenant, contact_group_id)
      REFERENCES contact_groups (tenant, group_id)
      NOT VALID
    `);
  }
};

exports.down = async function down(knex) {
  const fk = await knex.raw(`
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tickets_tenant_contact_group_id_foreign'
  `);
  if (fk.rows.length > 0) {
    await knex.raw('ALTER TABLE tickets DROP CONSTRAINT tickets_tenant_contact_group_id_foreign');
  }

  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_tickets_tenant_contact_group');

  const hasColumn = await knex.schema.hasColumn('tickets', 'contact_group_id');
  if (hasColumn) {
    await knex.schema.alterTable('tickets', (table) => {
      table.dropColumn('contact_group_id');
    });
  }
};

exports.config = { transaction: false };
