const { repairTenant } = require('./20270101100000_repair_contract_line_service_configurations.cjs');
const { tenantDb } = require('./utils/tenantDb.cjs');

// Commit the distributed DDL before the per-tenant, locked repair batches.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  for (const table of ['contract_line_service_configuration', 'contract_template_line_service_configuration']) {
    await knex.raw('ALTER TABLE ?? ADD COLUMN IF NOT EXISTS usage_pool_only boolean NOT NULL DEFAULT false', [table]);
  }

  await knex.raw('ALTER TABLE contract_line_service_configuration ADD COLUMN IF NOT EXISTS repair_effective_from date');

  let repaired = 0;
  let repairedPoolUsage = 0;
  let hourlyWithoutCurrentPrice = 0;
  let existingUsageWithPool = 0;
  const unresolved = {};
  for (const tenant of await knex('tenants').orderBy('tenant').pluck('tenant')) {
    const metrics = await repairPoolMemberships(knex, tenant);
    repaired += metrics.repaired;
    repairedPoolUsage += metrics.repairedPoolUsage;
    hourlyWithoutCurrentPrice += metrics.hourlyWithoutCurrentPrice;
    existingUsageWithPool += metrics.existingUsageWithPool;
    for (const [reason, count] of Object.entries(metrics.unresolved)) {
      unresolved[reason] = (unresolved[reason] ?? 0) + count;
    }
  }
  console.log(`Contract line service configuration forward repair: ${repaired} repaired (${repairedPoolUsage} pool-only Usage), ${hourlyWithoutCurrentPrice} repaired hourly memberships without a current catalog rate, ${existingUsageWithPool} existing additive Usage configurations overlapping pools retained, unresolved by reason ${JSON.stringify(unresolved)}`);
};

async function repairPoolMemberships(knex, tenant, { today } = {}) {
  const metrics = await repairTenant(knex, tenant, { repairPoolUsage: true, today });
  const db = tenantDb(knex, tenant);
  const query = db.table('contract_line_service_configuration as cfg');
  db.tenantJoin(query, 'contract_line_buckets as pool', 'cfg.contract_line_id', 'pool.contract_line_id');
  db.tenantJoin(query, 'contract_line_bucket_services as member', 'pool.bucket_id', 'member.bucket_id', {
    type: 'left',
    on(join) {
      join.andOn('pool.contract_line_id', '=', 'member.contract_line_id')
        .andOn('cfg.service_id', '=', 'member.service_id');
    },
  });
  // Overlap can be intentional, and older orphan repair left no provenance.
  // Count candidates for review, without modifying any existing configuration.
  const { count } = await query.where({ 'cfg.configuration_type': 'Usage', 'cfg.usage_pool_only': false })
    .where(function () {
      this.where('pool.covers_all_services', true).orWhereNotNull('member.service_id');
    })
    .countDistinct('cfg.config_id as count').first();
  return { ...metrics, existingUsageWithPool: Number(count) };
}

exports.repairTenant = repairPoolMemberships;

exports.down = async function down() {
  // Preserve persisted billing semantics and any edits to the repaired rows.
};
