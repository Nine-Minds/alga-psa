/**
 * Provision `ticket:correct_sla` for every PSA tenant
 * (ee/docs/plans/2026-11-17-sla-correction-accountability).
 *
 * The permission gates correcting a ticket's recorded SLA outcome. It is
 * dedicated on purpose: `ticket:update` lets a technician work a ticket, and
 * `sla_policy:update` edits policy settings; neither should imply the right to
 * rewrite a recorded SLA result. The server-side guard
 * (`authorizeTicketSlaCorrection` in @alga-psa/authorization) additionally
 * requires `ticket:update` and record-level access to the specific ticket.
 *
 * The entry is declared in the unified catalog
 * (server/migrations/utils/permissions/catalog.cjs) with its default grants
 * (PSA msp:Admin and, where the tenant still has it, msp:Manager). This
 * migration reconciles existing tenants against the catalog; on a fresh
 * database the onboarding seeds already run against the current catalog, so it
 * writes nothing.
 *
 * Additive only: it inserts the missing permission and default-role grants and
 * never deletes. A tenant whose own shape blocks reconciliation is reported and
 * skipped, never fatal. See ./utils/permissions/reconcileTenants.cjs.
 */

const { reconcileAllTenants } = require('./utils/permissions/reconcileTenants.cjs');

exports.up = async function up(knex) {
  // migration-lint: allow 8 - reconcileAllTenants is the repo-standard, additive, per-tenant-idempotent way to provision catalog permissions and their default grants (server/migrations/utils/permissions/README.md, "Adding a permission"); ticket:correct_sla is declared in catalog.cjs
  await reconcileAllTenants(knex, { label: 'add_ticket_correct_sla_permission' });
};

exports.down = async function down() {
  throw new Error(
    'add_ticket_correct_sla_permission is irreversible. Removing the permission and its grants would delete '
    + 'state tenants may have assigned to custom roles since. Retiring a permission requires its own reviewed '
    + 'migration — see server/migrations/utils/permissions/README.md.',
  );
};

exports.config = { transaction: false };
