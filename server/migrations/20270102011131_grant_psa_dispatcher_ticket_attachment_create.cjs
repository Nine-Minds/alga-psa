/**
 * Grant `ticket_attachment:create` (MSP-scoped) to existing PSA tenants so default
 * Dispatchers can attach files to tickets without receiving `document:create`.
 *
 * Unlike standard catalog rollouts, this migration deliberately does NOT call
 * `reconcileAllTenants`: that helper re-adds every missing default grant across all
 * default roles and would silently undo intentional administrator edits. Instead:
 *
 *   1. Enumerate PSA tenants (`product_code = 'psa'`).
 *   2. Inside one transaction per tenant, skip and write nothing if the tenant already
 *      has `(ticket_attachment, create, msp=true, client=false)` (already provisioned
 *      or intentionally edited by an administrator).
 *   3. Otherwise insert only that permission row using the catalog description.
 *   4. Grant it to `Admin` only when exactly one unmanaged MSP `Admin` role exists.
 *   5. Grant it to `Dispatcher` only when exactly one unmanaged MSP `Dispatcher` role
 *      exists AND that role still holds `ticket:update`.
 *
 * Insert-only, Citus-safe (plain values with `onConflict(...).ignore()`), idempotent,
 * and isolated per tenant so one failing tenant cannot abort the remaining tenants.
 */

const crypto = require('crypto');
const { getProductPermissions } = require('./utils/permissions/catalog.cjs');
const { tenantDb } = require('./utils/tenantDb.cjs');

const LABEL = 'grant_psa_dispatcher_ticket_attachment_create';
const MIGRATION_TENANT = 'migration:20270102011131_grant_psa_dispatcher_ticket_attachment_create';
const TENANT_ENUMERATION_REASON = 'enumerate PSA tenants to provision ticket_attachment:create';

function findPsaTicketAttachmentCreateEntry() {
  const psaPermissions = getProductPermissions('psa');
  const entry = psaPermissions.find(
    (permission) =>
      permission.resource === 'ticket_attachment'
      && permission.action === 'create'
      && permission.msp === true
      && permission.client === false,
  );
  if (!entry) {
    throw new Error(
      `${LABEL}: the loaded permission catalog does not declare (ticket_attachment, create, msp=true, client=false) `
      + 'for product "psa". Nothing was changed. Ensure server/migrations/utils/permissions/catalog.cjs is up to date '
      + 'and migrate again.',
    );
  }
  return entry;
}

async function provisionTenant(trx, tenant, description) {
  const db = tenantDb(trx, tenant);

  const existingPermission = await db.table('permissions')
    .where({
      resource: 'ticket_attachment',
      action: 'create',
      msp: true,
      client: false,
    })
    .first('permission_id');

  if (existingPermission) {
    return 'alreadyProvisioned';
  }

  const permissionId = crypto.randomUUID();

  // migration-lint: allow 8 - additive insert-only backfill of ticket_attachment:create for PSA tenants not yet provisioned; reconcileAllTenants would re-add unrelated default grants admins removed
  await db.table('permissions')
    .insert({
      tenant,
      permission_id: permissionId,
      resource: 'ticket_attachment',
      action: 'create',
      msp: true,
      client: false,
      description,
    })
    .onConflict(['tenant', 'permission_id'])
    .ignore();

  const grantRows = [];

  const adminRoles = await db.table('roles')
    .where({ role_name: 'Admin', msp: true, client: false })
    .whereNull('managed_by')
    .select('role_id');

  if (adminRoles.length === 1) {
    grantRows.push({
      tenant,
      role_id: adminRoles[0].role_id,
      permission_id: permissionId,
    });
  }

  const dispatcherRoles = await db.table('roles')
    .where({ role_name: 'Dispatcher', msp: true, client: false })
    .whereNull('managed_by')
    .select('role_id');

  if (dispatcherRoles.length === 1) {
    const ticketUpdateQuery = db.table('role_permissions as rp');
    db.tenantJoin(ticketUpdateQuery, 'permissions as p', 'p.permission_id', 'rp.permission_id');
    const hasTicketUpdate = await ticketUpdateQuery
      .where({
        'rp.role_id': dispatcherRoles[0].role_id,
        'p.resource': 'ticket',
        'p.action': 'update',
        'p.msp': true,
        'p.client': false,
      })
      .first('rp.permission_id');

    if (hasTicketUpdate) {
      grantRows.push({
        tenant,
        role_id: dispatcherRoles[0].role_id,
        permission_id: permissionId,
      });
    }
  }

  if (grantRows.length === 0) {
    return 'skipped';
  }

  // migration-lint: allow 8 - additive insert-only grant of ticket_attachment:create to uniquely matched unmanaged Admin and eligible Dispatcher roles (holding ticket:update); plain values with onConflict ignore for Citus safety
  await db.table('role_permissions')
    .insert(grantRows)
    .onConflict(['tenant', 'role_id', 'permission_id'])
    .ignore();

  return 'granted';
}

exports.up = async function up(knex) {
  const entry = findPsaTicketAttachmentCreateEntry();

  const tenants = await tenantDb(knex, MIGRATION_TENANT)
    .unscoped('tenants', TENANT_ENUMERATION_REASON)
    .where({ product_code: 'psa' })
    .orderBy('tenant')
    .select('tenant');

  const counts = {
    granted: 0,
    alreadyProvisioned: 0,
    skipped: 0,
    failed: 0,
  };

  for (const { tenant } of tenants) {
    try {
      const outcome = await knex.transaction((trx) => provisionTenant(trx, tenant, entry.description));
      counts[outcome] += 1;
    } catch (error) {
      counts.failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[${LABEL}] tenant ${tenant} FAILED (left untouched): ${message}`);
    }
  }

  console.log(
    `[${LABEL}] complete across ${tenants.length} PSA tenants: `
    + `granted=${counts.granted}, alreadyProvisioned=${counts.alreadyProvisioned}, `
    + `skipped=${counts.skipped}, failed=${counts.failed}`,
  );
};

exports.down = async function down() {
  throw new Error(
    `${LABEL} is irreversible. Removing ticket_attachment:create or its grants would delete state `
    + 'administrators may have assigned to custom roles or relied on for Dispatchers since. '
    + 'Retiring a permission requires its own reviewed migration — see '
    + 'server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
