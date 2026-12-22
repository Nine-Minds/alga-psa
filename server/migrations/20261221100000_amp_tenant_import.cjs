'use strict';

/**
 * A tenant admin restoring a full export into the tenant they are signed in to.
 *
 * - `migration_job_state` gains `transfer_review`: the package was checked and waits
 *   for the admin to read what it contains and start the import.
 * - `tenants_suspended_reason_check` gains `amp_tenant_import`, the hold a tenant is
 *   under from the start of that import until the admin confirms it. The operator's
 *   `amp_workspace_review` stays a separate reason: neither path accepts the other's.
 *
 * The widened CHECK is added NOT VALID; 20261221100100 validates it. No transaction:
 * `ALTER TYPE ... ADD VALUE` cannot be rolled back inside one.
 */
exports.config = { transaction: false };

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  await knex.raw("ALTER TYPE migration_job_state ADD VALUE IF NOT EXISTS 'transfer_review' AFTER 'inspecting'");
  await knex.raw('ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_suspended_reason_check');
  await knex.raw(`ALTER TABLE tenants ADD CONSTRAINT tenants_suspended_reason_check CHECK (
    (suspended_at IS NULL AND suspended_reason IS NULL) OR
    (suspended_at IS NOT NULL AND suspended_reason IN ('tenant_cancelled', 'amp_workspace_review', 'amp_tenant_import'))
  ) NOT VALID`);
};

/** @param { import("knex").Knex } knex */
exports.down = async function down() {
  throw new Error('The widened suspension reasons and the enum value are not narrowed back: a tenant or a job may hold them');
};
