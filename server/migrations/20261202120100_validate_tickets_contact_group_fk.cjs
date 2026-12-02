'use strict';

/**
 * Validates tickets_tenant_contact_group_id_foreign, which
 * 20261202120000_add_contact_group_id_to_tickets added NOT VALID.
 *
 * Runs outside a transaction: VALIDATE scans under SHARE UPDATE EXCLUSIVE while reads and writes
 * continue. Idempotent: an already validated constraint is left alone.
 */
exports.config = { transaction: false };

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tickets'))) return;
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    ['tickets_tenant_contact_group_id_foreign', 'tickets']
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw('ALTER TABLE tickets VALIDATE CONSTRAINT tickets_tenant_contact_group_id_foreign');
  }
};

/** @param { import("knex").Knex } knex */
exports.down = async function down() {
  // A validated constraint is not un-validated; 20261202120000 drops the constraint on rollback.
};
