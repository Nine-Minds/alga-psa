/**
 * Per-mailbox allowlist of Authentication-Results authserv-ids that the mailbox's own
 * receiving MTA stamps. NULL / empty means "trust nothing": a generic IMAP mailbox cannot
 * prove who wrote its Authentication-Results header, so header-based sender attribution
 * stays closed until an admin names the authserv-id of their MTA.
 *
 * Nullable jsonb with no default and no backfill: an add-column on the distributed table
 * is a metadata-only change on Citus (no table rewrite, no per-shard data work).
 *
 * @param { import("knex").Knex } knex
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('imap_email_provider_config', 'trusted_authserv_ids'))) {
    await knex.schema.alterTable('imap_email_provider_config', (table) => {
      table.jsonb('trusted_authserv_ids').nullable();
    });
  }
};

/** @param { import("knex").Knex } knex */
exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('imap_email_provider_config', 'trusted_authserv_ids')) {
    await knex.schema.alterTable('imap_email_provider_config', (table) => {
      table.dropColumn('trusted_authserv_ids');
    });
  }
};
