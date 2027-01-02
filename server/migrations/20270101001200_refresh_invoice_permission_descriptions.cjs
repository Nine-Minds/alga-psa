const { getProductPermissions } = require('./utils/permissions/catalog.cjs');
const { tenantDb } = require('./utils/tenantDb.cjs');

exports.up = async function up(knex) {
  const entries = getProductPermissions('psa').filter(({ resource, action }) =>
    resource === 'invoice' && ['finalize', 'update'].includes(action));
  const tenants = await knex('tenants').where({ product_code: 'psa' }).select('tenant');

  // Refresh existing rows only, as in the catalog's description refresh.
  for (const { tenant } of tenants) {
    for (const { resource, action, msp, client, description } of entries) {
      await tenantDb(knex, tenant).table('permissions')
        .where({ resource, action, msp, client })
        .whereRaw('description IS DISTINCT FROM ?', [description])
        .update({ description });
    }
  }
};

exports.down = async function down() {
  // Keep corrected descriptions on rollback.
};
