const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  await reconcileAllTenants(knex, {
    label: 'Tax configuration permissions',
    product: 'psa',
    resource: 'tax_configuration',
  });
};

// Keep the permission identities and grants across application rollbacks.
exports.down = async function down() {};
exports.config = { transaction: false };
