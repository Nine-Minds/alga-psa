exports.up = async function up(knex) {
  if (!await knex.schema.hasTable('algapay_accounting_reconciliations')) {
    await knex.schema.createTable('algapay_accounting_reconciliations', table => {
      table.uuid('tenant').notNullable();
      table.uuid('op_id').notNullable();
      table.text('state').notNullable().defaultTo('queued');
      table.text('reason').nullable();
      table.uuid('revision').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('lease_token').nullable();
      table.timestamp('lease_until', { useTz: true }).nullable();
      table.jsonb('evidence').nullable();
      table.jsonb('pending_inbound').notNullable().defaultTo('[]');
      table.jsonb('manual_resolution').nullable();
      table.primary(['tenant', 'op_id']);
      table.index(['tenant', 'state']);
    });
  }

  if (!await knex.schema.hasTable('algapay_accounting_steps')) {
    await knex.schema.createTable('algapay_accounting_steps', table => {
      table.uuid('tenant').notNullable();
      table.uuid('op_id').notNullable();
      table.text('step').notNullable();
      table.text('reference').notNullable();
      table.uuid('effect_id').notNullable();
      table.jsonb('remote_record').notNullable();
      table.jsonb('prerequisite_ids').notNullable();
      table.text('adapter_type').notNullable();
      table.text('organisation_id').notNullable();
      table.text('entity_type').notNullable();
      table.text('remote_id').notNullable();
      table.unique(['tenant', 'adapter_type', 'organisation_id', 'entity_type', 'remote_id'], { indexName: 'algapay_accounting_remote_key' });
      table.primary(['tenant', 'op_id', 'step', 'reference']);
      table.unique(['tenant', 'step', 'reference'], { indexName: 'algapay_accounting_step_effect_key' });
    });
  }

  if (!await knex.schema.hasTable('algapay_accounting_evidence')) {
    await knex.schema.createTable('algapay_accounting_evidence', table => {
      table.uuid('tenant').notNullable();
      table.uuid('op_id').notNullable();
      table.uuid('event_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('kind').notNullable();
      table.jsonb('evidence').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'op_id', 'event_id']);
      table.index(['tenant', 'op_id', 'kind', 'created_at']);
    });
  }

  const { rows: [extensions] } = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS citus"
  );
  if (extensions.citus) await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
  for (const table of ['algapay_accounting_reconciliations', 'algapay_accounting_steps', 'algapay_accounting_evidence']) {
    if (extensions.citus) {
      await knex.raw("SELECT create_distributed_table(?, 'tenant', colocate_with => 'accounting_sync_operations')", [table]);
    }
    await knex.raw('ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (tenant, op_id) REFERENCES accounting_sync_operations (tenant, op_id) ON DELETE CASCADE', [table, `${table}_op_fk`]);
  }
};

exports.down = async function down() {
  throw new Error('Retain reconciliation and evidence when rolling back adjustment admission.');
};

exports.config = { transaction: true };
