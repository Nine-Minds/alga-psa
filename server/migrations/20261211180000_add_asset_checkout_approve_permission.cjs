/**
 * Provision `asset_checkout:approve` for every PSA tenant (plan 2026-11-09-asset-checkout-parity,
 * S24 / F091).
 *
 * The entry is declared in the unified catalog
 * (server/migrations/utils/permissions/catalog.cjs) as MSP-only with default grants for
 * PSA `msp:Admin` and `msp:Manager` (excluding `msp:Technician` so technicians request
 * checkouts and managers/admins approve them).
 *
 * Additive only: inserts the missing permission and default-role grants and never deletes.
 * A tenant whose own shape blocks reconciliation is reported and skipped, never fatal.
 * See ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); asset_checkout:approve is declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_asset_checkout_approve_permission' });
};

exports.down = async function down() {
  throw new Error(
    'add_asset_checkout_approve_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to custom roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
