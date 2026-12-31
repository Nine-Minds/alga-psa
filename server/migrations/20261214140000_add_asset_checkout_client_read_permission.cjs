/**
 * Provision the client-facing `asset_checkout:read` permission (S39 portal "My equipment") for every
 * PSA tenant and grant it to client Admin, Finance and User.
 *
 * Declared in the unified catalog (server/migrations/utils/permissions/catalog.cjs). Narrower than
 * `asset:read`, which is MSP-only. Additive only; reconcileAllTenants covers existing tenants as well
 * as new ones and skips (never fails on) a tenant whose shape blocks reconciliation.
 * See ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); asset_checkout:read (client) is declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_asset_checkout_client_read_permission' });
};

exports.down = async function down() {
  throw new Error(
    'add_asset_checkout_client_read_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to custom roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
