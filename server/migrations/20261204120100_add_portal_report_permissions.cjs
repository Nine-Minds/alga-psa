/**
 * Provision the two client-portal report permissions — `warranty_report:read`
 * and `audit_report:read` — in every existing tenant.
 *
 * Both are declared in the catalog with EMPTY `defaultGrants`, so reconciliation
 * inserts the permission rows and not a single role_permissions row: each report
 * stays invisible in every portal until the MSP grants it to a portal role from
 * Settings > Roles (Client Portal view). That is the per-role visibility switch
 * the feature is specified around, so this migration must never grant them —
 * not even to the client-portal Admin role.
 *
 * Additive and per-tenant idempotent. See ./utils/permissions/README.md.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions (server/migrations/utils/permissions/README.md); warranty_report:read and audit_report:read carry empty defaultGrants, so this inserts permission rows only and grants nothing to any role
  await reconcileAllTenants(knex, { label: 'add_portal_report_permissions' });
};

exports.down = async function down() {
  throw new Error(
    'add_portal_report_permissions is irreversible. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
