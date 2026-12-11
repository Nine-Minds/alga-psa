/**
 * Let a contact group stand in for a client's (or billing profile's) billing
 * contact (contact-groups feature).
 *
 * `billing_contact_group_id` is the group alternative to `billing_contact_id`:
 * the pickers keep the two mutually exclusive, and invoice-style mail resolved
 * through it goes to every active member with an email.
 *
 * No foreign key on purpose: `contact_groups.client_id` already references
 * `clients`, so a `clients -> contact_groups` key would close a cycle in the
 * tenant deletion order. The column is validated on write (the group must
 * belong to the same client) and cleared by group deletion in the application,
 * the same way group deletion clears `tickets.contact_group_id`; readers join
 * through `contact_groups`, so a missing group simply resolves to nothing.
 *
 * The client's *default* group lives next to `primary_contact_id` in the
 * `clients.properties` JSONB (`primary_contact_group_id`) and needs no column.
 *
 * Both tables are distributed in Citus, so the ALTERs run outside a transaction.
 */
const TABLES = ['clients', 'client_billing_profiles'];

exports.up = async function up(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (!(await knex.schema.hasColumn(table, 'billing_contact_group_id'))) {
      await knex.schema.alterTable(table, (t) => {
        t.uuid('billing_contact_group_id').nullable();
      });
    }
  }
};

exports.down = async function down(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (await knex.schema.hasColumn(table, 'billing_contact_group_id')) {
      await knex.schema.alterTable(table, (t) => {
        t.dropColumn('billing_contact_group_id');
      });
    }
  }
};

exports.config = { transaction: false };
