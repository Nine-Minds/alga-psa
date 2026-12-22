/**
 * Marketplace effective-dated client contract-item quantity-authority bindings
 * (plan pl-1c2265e9, slice S8, features F020, F024).
 *
 * Dark slice: additive, tenant-scoped EE table only. Does NOT alter
 * `client_contracts`, `contract_lines`, `contract_line_service_configuration`,
 * `contract_line_unit_pricing_revisions`, `invoices`, `invoice_charges`,
 * `invoice_charge_details`, or any S1–S6 marketplace table.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE index/constraint, and every composite FOREIGN KEY;
 *   - the table is distributed by `tenant` colocated with `tenants` before
 *     composite foreign keys are added;
 *   - no ON DELETE CASCADE, no ON DELETE SET NULL, no triggers, no RLS policies,
 *     and no Citus-unsupported EXCLUDE constraints.
 */

const { resolve } = require('node:path');
const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE_NAME = 'marketplace_contract_item_bindings';

async function fk(knex, table, suffix, columns, referencedTable, referencedColumns) {
  await ensureCompositeFk(knex, {
    table,
    constraint: `${table}_${suffix}`,
    columns,
    referencedTable,
    referencedColumns,
  });
}

async function ensureCheckConstraint(knex, table, constraintName, expression) {
  if (!(await hasConstraint(knex, table, constraintName))) {
    await knex.raw(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${expression})`
    );
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE_NAME))) {
    await knex.schema.createTable(TABLE_NAME, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('binding_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));

      // Scoped to the actual client contract assignment so reused contract templates/lines never leak across clients.
      table.uuid('client_contract_id').notNullable();
      table.uuid('contract_line_id').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('config_id').nullable();

      // Source/allocation linkage: mapped pool or subscription_term, plus optional explicit supplier offer & cost authority.
      table.uuid('subject_mapping_id').nullable();
      table.uuid('supplier_offer_id').nullable();
      table.text('cost_authority_policy').nullable();

      // Quantity authority & explicit measure/unit (never implied).
      table.text('quantity_authority').notNullable();
      table.text('measure').notNullable();
      table.text('unit_of_measure').notNullable();
      table.bigInteger('stale_after_ms').nullable();

      // Half-open effective interval [effective_start, effective_end) & lifecycle.
      table.timestamp('effective_start', { useTz: true }).notNullable();
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('status').notNullable().defaultTo('active');
      table.text('bound_by').nullable();
      table.text('binding_note').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'binding_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_authority_check',
    `quantity_authority IN ('cost_only', 'contracted', 'procured', 'assigned')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_measure_nonempty_check',
    `length(btrim(measure)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_unit_nonempty_check',
    `length(btrim(unit_of_measure)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_cost_authority_check',
    `cost_authority_policy IS NULL OR cost_authority_policy IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_stale_after_check',
    `stale_after_ms IS NULL OR stale_after_ms > 0`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_interval_check',
    `effective_end IS NULL OR effective_end > effective_start`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_status_check',
    `status IN ('active', 'inactive', 'archived')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_contract_bindings_subject_required_check',
    `quantity_authority NOT IN ('procured', 'assigned') OR subject_mapping_id IS NOT NULL`
  );

  // Prevent duplicate active bindings starting at the same effective instant (both config_id NULL and NOT NULL).
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_contract_bindings_active_no_cfg_ux
     ON ${TABLE_NAME} (tenant, client_contract_id, contract_line_id, service_id, measure, effective_start)
     WHERE config_id IS NULL AND status = 'active'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_contract_bindings_active_cfg_ux
     ON ${TABLE_NAME} (tenant, client_contract_id, contract_line_id, service_id, config_id, measure, effective_start)
     WHERE config_id IS NOT NULL AND status = 'active'`
  );

  // Lookup indexes for contract-item resolution and source/offer reverse lookups.
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_contract_bindings_scope_idx
     ON ${TABLE_NAME} (tenant, client_contract_id, contract_line_id, service_id, status, effective_start)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_contract_bindings_subject_idx
     ON ${TABLE_NAME} (tenant, subject_mapping_id)
     WHERE subject_mapping_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_contract_bindings_offer_idx
     ON ${TABLE_NAME} (tenant, supplier_offer_id)
     WHERE supplier_offer_id IS NOT NULL`
  );

  // Citus distribution colocated with `tenants` before adding composite foreign keys.
  await ensureTenantDistribution(knex, TABLE_NAME);

  await ensureCompositeFk(knex, {
    table: TABLE_NAME,
    constraint: `${TABLE_NAME}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    TABLE_NAME,
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    TABLE_NAME,
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    TABLE_NAME,
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    TABLE_NAME,
    'config_fk',
    ['tenant', 'config_id'],
    'contract_line_service_configuration',
    ['tenant', 'config_id']
  );
  await fk(
    knex,
    TABLE_NAME,
    'subject_mapping_fk',
    ['tenant', 'subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    TABLE_NAME,
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
