/**
 * Refresh the `rmm:execute_command` description from the catalog. Description only.
 *
 * The permission now gates reboot, scripts and remote control for every RMM
 * provider, not only Datto, and the old tooltip told admins otherwise.
 *
 * This deliberately does not call reconcileAllTenants: that sync also re-adds
 * missing default-role grants, which would hand remote command access back to a
 * role an admin removed it from. Only `permissions.description` is written, and
 * only on rows that already exist and differ from the catalog.
 */

const { ACTIVE_PERMISSIONS } = require('./utils/permissions/catalog.cjs');

exports.up = async function up(knex) {
  const entry = ACTIVE_PERMISSIONS.find(
    (permission) => permission.resource === 'rmm' && permission.action === 'execute_command'
  );
  const tenants = await knex('tenants').select('tenant');

  for (const { tenant } of tenants) {
    // migration-lint: allow 8 - description-only refresh of one existing catalog permission per tenant; no inserts, deletes or grant changes
    await knex('permissions')
      .where({ tenant, resource: entry.resource, action: entry.action, msp: entry.msp, client: entry.client })
      .whereRaw('description IS DISTINCT FROM ?', [entry.description])
      .update({ description: entry.description });
  }
};

exports.down = async function down() {
  // Descriptions are display text; the previous wording is not restored.
};
