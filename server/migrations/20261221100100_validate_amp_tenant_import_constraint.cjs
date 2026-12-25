'use strict';

/**
 * Validates the CHECK that 20261221100000_amp_tenant_import re-added NOT VALID. The new set of
 * reasons is a superset of the old one, so every existing row passes. Outside a transaction:
 * VALIDATE scans under SHARE UPDATE EXCLUSIVE while reads and writes continue.
 */
exports.config = { transaction: false };

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  const { rows } = await knex.raw(
    "SELECT convalidated FROM pg_constraint WHERE conname = 'tenants_suspended_reason_check' AND conrelid = 'tenants'::regclass"
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw('ALTER TABLE tenants VALIDATE CONSTRAINT tenants_suspended_reason_check');
  }
};

/** @param { import("knex").Knex } knex */
exports.down = async function down() {
  // A validated constraint is not un-validated.
};
