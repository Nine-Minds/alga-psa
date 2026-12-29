exports.up = async function up(knex) {
  // Registry ownership (extension_registry.owner_tenant_id and its indexes) belongs to
  // 20261226230000_scope_extension_registry_entries.
  if (!await knex.schema.hasTable('extension_bundle_staging')) {
    await knex.schema.createTable('extension_bundle_staging', table => {
      table.uuid('tenant').notNullable();
      table.uuid('id').notNullable();
      table.uuid('principal_id').notNullable();
      table.bigInteger('size_bytes').notNullable();
      table.string('digest', 64);
      table.text('etag');
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'id']);
      table.index(['tenant', 'expires_at']);
    });
  }
  if (!await knex.schema.hasColumn('extension_bundle', 'signature_status')) {
    await knex.schema.alterTable('extension_bundle', table => {
      table.string('signature_status', 16).notNullable().defaultTo('unverified');
    });
  }

  const citus = await knex.raw("select to_regclass('pg_catalog.pg_dist_partition') is not null as installed");
  if (citus.rows[0].installed) {
    const distributed = await knex.raw("select 1 from pg_dist_partition where logicalrelid = 'extension_bundle_staging'::regclass");
    if (distributed.rows.length === 0) {
      await knex.raw("select create_distributed_table('extension_bundle_staging', 'tenant', colocate_with => 'tenants')");
    }
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('extension_bundle_staging');
  await knex.schema.alterTable('extension_bundle', table => table.dropColumn('signature_status'));
};
