'use strict';

/**
 * Marketplace idempotent contract-item quantity application ledger
 * (plan pl-1c2265e9, slice S10, feature F023).
 *
 * Dark slice: additive, tenant-scoped EE ledger table recording idempotent
 * marketplace quantity applications (standing next-boundary revisions and
 * dated mid-period true-up adjustment sets) for configured `procured` and
 * `assigned` contract-item bindings.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` leads the PRIMARY KEY, every UNIQUE index, and
 *     every composite FOREIGN KEY;
 *   - distributed by `tenant` colocated with `tenants` before adding FKs;
 *   - no ON DELETE CASCADE, no ON DELETE SET NULL, no triggers, no RLS, and
 *     no Citus-unsupported EXCLUDE constraints;
 *   - `revision_id` is stored as a reference ID (matching S7
 *     `marketplace_pricing_publications.revision_id`) so ordinary billing
 *     revision lifecycle cleanup is unobstructed.
 */

const { resolve } = require('node:path');
const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const TABLE_NAME = 'marketplace_quantity_applications';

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
        .uuid('application_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('application_fingerprint').notNullable();

      table.uuid('binding_id').notNullable();
      table.uuid('client_contract_id').notNullable();
      table.uuid('contract_line_id').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('config_id').notNullable();

      table.text('quantity_authority').notNullable();
      table.text('proration_mode').notNullable();
      table.date('period_start').notNullable();
      table.date('period_end').notNullable();
      table.date('effective_period_start').notNullable();

      table.integer('baseline_quantity').notNullable();
      table.integer('standing_quantity').notNullable();
      table.text('preserved_price_policy').notNullable();
      table.bigInteger('preserved_unit_rate_cents').nullable();

      table.uuid('revision_id').nullable();
      table.integer('revision_version').nullable();
      table.integer('segment_count').notNullable().defaultTo(0);
      table.jsonb('adjustment_ids').notNullable().defaultTo('[]');
      table.bigInteger('total_adjustment_cents').notNullable().defaultTo(0);
      table.jsonb('evidence_summary').notNullable().defaultTo('{}');

      table.text('status').notNullable().defaultTo('applied');
      table.text('applied_by').nullable();
      table
        .timestamp('applied_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'application_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_quantity_applications_authority_check',
    `quantity_authority IN ('procured', 'assigned')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_quantity_applications_proration_mode_check',
    `proration_mode IN ('prorated_mid_period', 'boundary_only')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_quantity_applications_price_policy_check',
    `preserved_price_policy IN ('override', 'catalog')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_quantity_applications_status_check',
    `status IN ('applied', 'noop')`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_quantity_applications_quantity_check',
    `baseline_quantity >= 0 AND standing_quantity >= 0 AND segment_count >= 0`
  );
  await ensureCheckConstraint(
    knex,
    TABLE_NAME,
    'marketplace_quantity_applications_period_check',
    `period_end > period_start`
  );

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_quantity_applications_fingerprint_ux
     ON ${TABLE_NAME} (tenant, application_fingerprint)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_quantity_applications_binding_period_idx
     ON ${TABLE_NAME} (tenant, binding_id, period_start, applied_at DESC)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_quantity_applications_scope_boundary_idx
     ON ${TABLE_NAME} (tenant, client_contract_id, contract_line_id, effective_period_start)`
  );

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
    'binding_fk',
    ['tenant', 'binding_id'],
    'marketplace_contract_item_bindings',
    ['tenant', 'binding_id']
  );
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
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
