'use strict';

/**
 * Validates the two CHECKs that 20261128120000_amp_workspace_import re-added NOT VALID:
 * - tenants_suspended_reason_check gains 'amp_workspace_review' (a superset of the old set);
 * - document_associations_entity_type_check widens the closed enum to a lexical pattern that
 *   every previously allowed value matches.
 *
 * Runs outside a transaction: VALIDATE scans under SHARE UPDATE EXCLUSIVE while reads and writes
 * continue. Idempotent: an already validated constraint is left alone.
 */
exports.config = { transaction: false };

async function needsValidation(knex, table, constraint) {
  if (!(await knex.schema.hasTable(table))) return false;
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [constraint, table]
  );
  return rows.length > 0 && !rows[0].convalidated;
}

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  if (await needsValidation(knex, 'tenants', 'tenants_suspended_reason_check')) {
    await knex.raw('ALTER TABLE tenants VALIDATE CONSTRAINT tenants_suspended_reason_check');
  }
  if (await needsValidation(knex, 'document_associations', 'document_associations_entity_type_check')) {
    await knex.raw('ALTER TABLE document_associations VALIDATE CONSTRAINT document_associations_entity_type_check');
  }
};

/** @param { import("knex").Knex } knex */
exports.down = async function down() {
  // A validated constraint is not un-validated; 20261128120000 is irreversible.
};
