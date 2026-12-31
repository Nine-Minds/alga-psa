/**
 * Provision the AlgaPay permissions (plan pl-9b55ce36, slice S2):
 *   algapay:manage_connection  (msp:Admin)
 *   algapay:refund             (msp:Admin, msp:Finance)
 *   algapay:withdraw           (msp:Admin, msp:Finance)
 *
 * Declared in the unified catalog (server/migrations/utils/permissions/catalog.cjs).
 * Reversible: down removes only these three rows and their grants. Additive: up inserts the missing permission rows and their default grants for the new keys and
 * never deletes or changes grants on existing permissions. Nothing checks these permissions yet.
 * See ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); algapay:* is declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_algapay_permissions' });
};

exports.down = async function down(knex) {
  // Reverses only what `up` created: the three algapay permission rows and the grants on them.
  // The slice is dark, so nothing has been able to check these keys; no other permission is touched.
  const ids = knex('permissions')
    .where({ resource: 'algapay' })
    .whereIn('action', ['manage_connection', 'refund', 'withdraw'])
    .select('permission_id');
  await knex('role_permissions').whereIn('permission_id', ids).del();
  await knex('permissions')
    .where({ resource: 'algapay' })
    .whereIn('action', ['manage_connection', 'refund', 'withdraw'])
    .del();
};

exports.config = { transaction: false };
