/**
 * Provision `mcp_event:subscribe` again for every tenant, granted to MSP Admin.
 *
 * 20261221100300 did this already, but on images that did not package the
 * Enterprise permission catalog it reconciled the Community catalog, added
 * nothing and was recorded as done. This rerun refuses to start without the
 * entry, so it cannot be recorded as done the same way. Additive and idempotent;
 * see "Enterprise contributions" in server/migrations/utils/permissions/README.md.
 */

// LEVERAGE: pattern ee-migration-shared-util-require — merged dir (./utils is CE utils) vs standalone ee/server/migrations.
let ACTIVE_PERMISSIONS;
let reconcileAllTenants;
try {
  ({ ACTIVE_PERMISSIONS } = require('./utils/permissions/catalog.cjs'));
  ({ reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs'));
} catch (err) {
  if (err?.code !== 'MODULE_NOT_FOUND') throw err;
  ({ ACTIVE_PERMISSIONS } = require('../../../server/migrations/utils/permissions/catalog.cjs'));
  ({ reconcileAllTenants } = require('../../../server/migrations/utils/permissions/reconcileTenants.cjs'));
}

exports.up = async function up(knex) {
  if (!ACTIVE_PERMISSIONS.some(({ resource, action }) => resource === 'mcp_event' && action === 'subscribe')) {
    throw new Error(
      'backfill_mcp_event_subscribe_permission: the loaded permission catalog has no mcp_event:subscribe, so the '
      + 'Enterprise permission catalog was not packaged with these migrations. Nothing was changed. Provide '
      + 'ee/server/permission-catalog at its checkout path or as utils/permissions/contributions next to the '
      + 'migrations, then migrate again. See server/migrations/utils/permissions/README.md.',
    );
  }

  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); mcp_event:subscribe is declared in ee/server/permission-catalog/mcp-events.cjs
  await reconcileAllTenants(knex, { label: 'backfill_mcp_event_subscribe_permission' });
};

exports.down = async function down() {
  throw new Error(
    'backfill_mcp_event_subscribe_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to custom roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
