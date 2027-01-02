/**
 * Appliance license contracts store an explicit renewal_mode ('auto' for
 * connected subscriptions, 'manual' for air-gapped licenses), but legacy rows
 * were inserted without setting use_tenant_renewal_defaults = false, causing
 * normalizeClientContract to ignore renewal_mode and fall back to the tenant's
 * default renewal mode.
 *
 * Scoped strictly to appliance license contracts carrying the literal
 * 'stripe_sub:' marker. Co-located join on tenant (Citus-safe) and idempotent.
 *
 * @param { import("knex").Knex } knex
 */
exports.up = async function up(knex) {
  // migration-lint: allow R5 - bounded to appliance license contracts (stripe_sub: marker on the distribution tenant); co-located Citus UPDATE avoids cross-shard LIMIT subqueries
  await knex.raw(`
    UPDATE client_contracts cc
    SET use_tenant_renewal_defaults = false,
        updated_at = NOW()
    FROM contracts c
    WHERE cc.tenant = c.tenant
      AND cc.contract_id = c.contract_id
      AND POSITION('stripe_sub:' IN c.contract_description) > 0
      AND cc.use_tenant_renewal_defaults = true
      AND cc.renewal_mode IS NOT NULL
  `);
};

/** @param { import("knex").Knex } _knex */
exports.down = async function down() {
  // Intentional no-op: cannot safely distinguish previously mis-defaulted
  // appliance license contracts from contracts intentionally overriding tenant
  // renewal defaults, and re-running up() is a safe no-op.
};
