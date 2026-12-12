/**
 * Provision the `license` permissions (create, read, update, delete) for PSA tenants
 * (plan 2026-11-09-asset-checkout-parity, F046 / S15).
 *
 * The permissions are declared in the unified catalog
 * (server/migrations/utils/permissions/catalog.cjs) with their default-role grants:
 *   PSA:
 *     - license:create -> msp:Admin, msp:Manager, msp:Technician
 *     - license:read   -> msp:Admin, msp:Dispatcher, msp:Finance, msp:Manager, msp:Project Manager, msp:Technician
 *     - license:update -> msp:Admin, msp:Manager, msp:Technician
 *     - license:delete -> msp:Admin
 *
 * This migration reconciles every existing tenant against that catalog so databases provisioned
 * before the catalog entries existed gain the permissions and their grants. On a fresh database the
 * earlier reconciliation migrations already run against the current catalog, so this writes nothing.
 *
 * Additive only: it inserts the missing permissions and default-role grants and never deletes. A
 * tenant whose own shape blocks reconciliation is reported and skipped, never fatal. See
 * ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); license:create, license:read, license:update, and license:delete are declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_license_permissions' });
};

exports.down = async function down() {
  throw new Error(
    'add_license_permissions is irreversible. Removing the permissions and their grants would delete '
    + 'state tenants may have assigned to custom roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
