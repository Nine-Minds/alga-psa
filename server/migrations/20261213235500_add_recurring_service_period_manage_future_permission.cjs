/**
 * Provision `billing.recurring_service_periods:manage_future` in the unified permission catalog
 * (plan 2026-12-12-empty-recurring-window-resolution, F012).
 *
 * The permission was originally introduced by 20260318194500_add_recurring_service_period_permissions.cjs
 * before the unified permission catalog existed, and was omitted from
 * server/migrations/utils/permissions/catalog.cjs. As a result, tenants provisioned via the unified
 * catalog did not receive `billing.recurring_service_periods:manage_future`, preventing even MSP
 * Admins from skipping or restoring empty recurring service periods.
 *
 * Declared in server/migrations/utils/permissions/catalog.cjs with default-role grants:
 *   AlgaDesk: msp:Admin
 *   PSA:      msp:Admin, msp:Finance, msp:Manager
 *
 * Additive only: inserts missing permissions and default-role grants and never deletes. A tenant
 * whose own shape blocks reconciliation is reported and skipped, never fatal. See
 * ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); billing.recurring_service_periods:manage_future is declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_recurring_service_period_manage_future_permission' });
};

exports.down = async function down() {
  throw new Error(
    'add_recurring_service_period_manage_future_permission is irreversible. Removing the permission and its grants '
    + 'would delete state tenants may have assigned to custom roles since. Retiring a permission requires its own '
    + 'reviewed migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
