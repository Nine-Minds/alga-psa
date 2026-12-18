
const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - provision the new catalog permission per tenant without default grants
  await reconcileAllTenants(knex, { label: 'add_time_entry_edit_others_permission', product: 'psa' });
};

exports.down = async function down() {
  // Keep the catalog entry and any explicit grants. The older application does not check this action.
};

exports.config = { transaction: false };
