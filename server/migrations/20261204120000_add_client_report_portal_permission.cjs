/**
 * Provision `client_report:read` (client portal scope) for every PSA tenant.
 *
 * The client portal's new Reports section is gated on this permission. It is a
 * deliberately separate, client-only resource rather than the existing
 * `reports:read`: every MSP reporting action (helpdeskReportActions,
 * projectReportActions, getDeferredRevenueReport, the report engine's
 * executeReport) matches `reports:read` against rows whose client flag matches
 * the caller's portal, so making that permission client-grantable would have
 * handed portal users the tenant-wide reports as well.
 *
 * Declared in the unified catalog (server/migrations/utils/permissions/catalog.cjs)
 * with NO default grants: the row exists so an MSP admin can grant it to a
 * portal role, and until they do (and separately switch the report on for the
 * portal) nothing changes for any tenant. The grant compiler only wildcards
 * `allMsp` roles over `msp: true` entries, so no portal role — client:Admin
 * included — and no MSP role picks this up from seeding or reconciliation.
 *
 * Additive only: it inserts the missing permission and never deletes. A tenant
 * whose own shape blocks reconciliation is reported and skipped, never fatal.
 * See ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); client_report:read is declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_client_report_portal_permission' });
};

exports.down = async function down() {
  throw new Error(
    'add_client_report_portal_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to portal roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
