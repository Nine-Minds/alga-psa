const BATCH_SIZE = 500;

exports.up = async function up(knex) {
  const tenants = await knex('tenants').select('tenant');

  for (const { tenant } of tenants) {
    const orphans = knex('tenant_external_entity_mappings as mapping')
      .where({ 'mapping.tenant': tenant, 'mapping.alga_entity_type': 'service' })
      .whereNotExists(
        knex('service_catalog as service')
          .select(knex.raw('1'))
          .where('service.tenant', tenant)
          .whereRaw('service.service_id::text = mapping.alga_entity_id')
      );

    while (true) {
      const ids = await orphans.clone().orderBy('mapping.id').limit(BATCH_SIZE).pluck('mapping.id');
      if (ids.length === 0) break;
      await orphans.clone().whereIn('mapping.id', ids).del();
    }
  }
};

exports.down = async function down() {};
