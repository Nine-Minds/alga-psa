/**
 * Provision `mcp_event:subscribe` for every tenant, granted to the MSP Admin role.
 * Declared in ee/server/permission-catalog/mcp-events.cjs. Additive only; see
 * server/migrations/utils/permissions/README.md.
 */

// LEVERAGE: pattern ee-migration-shared-util-require — merged dir (./utils is CE utils) vs standalone ee/server/migrations.
let reconcileAllTenants;
try {
  ({ reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs'));
} catch (err) {
  if (err?.code !== 'MODULE_NOT_FOUND') throw err;
  ({ reconcileAllTenants } = require('../../../server/migrations/utils/permissions/reconcileTenants.cjs'));
}

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); mcp_event:subscribe is declared in ee/server/permission-catalog/mcp-events.cjs
  await reconcileAllTenants(knex, { label: 'add_mcp_event_subscribe_permission' });
};

exports.down = async function down() {
  throw new Error(
    'add_mcp_event_subscribe_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to custom roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
