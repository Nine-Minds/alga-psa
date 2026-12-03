/**
 * Grant `document:delete` to the co-managed Seat Technician role in every tenant that has it.
 *
 * Declared in the capability role's grant list (server/migrations/utils/permissions/roleGrants.cjs). The
 * permission is RBAC only: the seat rules (packages/co-managed/src/seatAuthority.ts) still let a technician
 * delete just the documents they created, for their own client, attached to no ticket outside their scope.
 *
 * Additive only. A tenant without the seat role is skipped (the role is a grant target only where seat
 * admission created it). See ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  await reconcileAllTenants(knex, { label: 'grant_seat_technician_document_delete' });
};

exports.down = async function down() {
  throw new Error(
    'grant_seat_technician_document_delete is irreversible. Retiring a grant requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
