/**
 * Audit writers supply the owning tenant explicitly. The legacy trigger
 * replaced that value with connection-local state, which can outlive a
 * request on a pooled PostgreSQL connection.
 *
 * Run after older application and job processes have drained, before updated
 * processes serve traffic. Older processes omit tenant on some inserts and
 * cannot write after this migration has run.
 */
exports.up = async function up(knex) {
  await knex.raw('DROP TRIGGER IF EXISTS set_tenant_on_audit_log_insert ON audit_logs');
  await knex.raw('DROP FUNCTION IF EXISTS set_tenant_from_current_setting()');
};

exports.down = async function down() {
  throw new Error('Restoring the audit tenant trigger would reintroduce cross-tenant misattribution');
};
