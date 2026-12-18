
const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - provision the new catalog permission per tenant without default grants
  await reconcileAllTenants(knex, { label: 'add_time_entry_edit_others_permission', product: 'psa' });
};

exports.down = async function down() {
  throw new Error('Cannot remove time_entry:edit_others without reviewing custom role assignments.');
};

exports.config = { transaction: false };
