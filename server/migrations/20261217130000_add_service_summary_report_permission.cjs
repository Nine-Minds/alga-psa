/**
 * Provision `service_summary_report:read` (client portal scope) for every PSA tenant.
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
 * Only insert the new identity. Full reconciliation would also restore
 * unrelated default grants and overwrite customized descriptions.
 */
const { randomUUID } = require('node:crypto');
const { tenantDb } = require('./utils/tenantDb.cjs');
const { listTenantsForProduct } = require('./utils/permissions/syncPermissionCatalog.cjs');
const { ACTIVE_PERMISSIONS } = require('./utils/permissions/catalog.cjs');

exports.up = async function up(knex) {
  const identity = { resource: 'service_summary_report', action: 'read', msp: false, client: true };
  const { description } = ACTIVE_PERMISSIONS.find(entry =>
    entry.resource === identity.resource && entry.action === identity.action && entry.client && !entry.msp);
  for (const tenant of await listTenantsForProduct(knex, 'psa')) {
    const db = tenantDb(knex, tenant);
    if (await db.table('permissions').where(identity).first('permission_id')) continue;
    // migration-lint: allow 8 - provision only the catalogued service_summary_report:read permission without reconciling revoked grants
    await db.table('permissions').insert({ tenant, permission_id: randomUUID(), ...identity, description });
  }
};

exports.down = async function down() {
  throw new Error(
    'add_service_summary_report_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to portal roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
