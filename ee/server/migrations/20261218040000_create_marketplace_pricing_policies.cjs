/**
 * Marketplace pricing policies, immutable policy versions, scoped product and
 * contract-item assignments, and durable pricing decision provenance
 * (plan pl-1c2265e9, slice S6, features F015, F016, F018).
 *
 * Dark slice: additive, tenant-scoped EE tables only. Does NOT alter
 * `service_catalog`, `service_prices`, `catalog_price_books`, `client_contracts`,
 * `contract_lines`, `contract_line_service_configuration`,
 * `contract_line_unit_pricing_revisions`, or any S1/S4 marketplace table.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE index/constraint, and every composite FOREIGN KEY;
 *   - every table is distributed by `tenant` colocated with `tenants` before
 *     composite foreign keys are added;
 *   - no ON DELETE CASCADE, no ON DELETE SET NULL, no triggers, no RLS policies.
 */

const { resolve } = require('node:path');
const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

// Creation order == dependency order; `down` drops in reverse order.
const CREATION_ORDER = [
  'marketplace_pricing_policies',
  'marketplace_pricing_policy_versions',
  'marketplace_pricing_policy_assignments',
  'marketplace_pricing_decisions',
];

const timestamps = (knex, table) => {
  table
    .timestamp('created_at', { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
  table
    .timestamp('updated_at', { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
};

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
  // ── 1. Reusable Pricing Policy Definitions (F015) ────────────────────────
  if (!(await knex.schema.hasTable('marketplace_pricing_policies'))) {
    await knex.schema.createTable('marketplace_pricing_policies', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('policy_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('policy_key').notNullable();
      table.text('policy_name').notNullable();
      table.text('description').nullable();
      table.text('status').notNullable().defaultTo('active');
      table.text('created_by').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'policy_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policies',
    'marketplace_pricing_policies_key_nonempty_check',
    `length(btrim(policy_key)) > 0 AND length(btrim(policy_name)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policies',
    'marketplace_pricing_policies_status_check',
    `status IN ('active', 'archived')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_policies_key_ux
     ON marketplace_pricing_policies (tenant, policy_key)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_policies_status_idx
     ON marketplace_pricing_policies (tenant, status)`
  );

  // ── 2. Immutable Effective-Dated Policy Versions (F015, F018) ────────────
  if (!(await knex.schema.hasTable('marketplace_pricing_policy_versions'))) {
    await knex.schema.createTable('marketplace_pricing_policy_versions', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('policy_version_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('policy_id').notNullable();
      table.integer('version_number').notNullable();
      table.text('pricing_mode').notNullable();
      // Exact numeric(20, 6): markup >= 0; target_margin >= 0 AND < 1; NULL otherwise.
      table.specificType('rate_decimal', 'numeric(20, 6)').nullable();
      // Fixed unit price (exact decimal + currency minor units) when pricing_mode = 'fixed_rate'.
      table.specificType('fixed_unit_price', 'numeric(20, 6)').nullable();
      table.bigInteger('fixed_unit_rate_minor_units').nullable();
      // Explicit ISO-4217 currency code; required for fixed_rate, optional constraint otherwise.
      table.specificType('currency_code', 'varchar(3)').nullable();
      // Optional explicit unit-of-measure compatibility constraint.
      table.text('unit_of_measure').nullable();
      // Optional cost source-of-authority constraint ('provider_api' | 'csv_import' | 'statement' | 'manual').
      table.text('cost_authority_policy').nullable();
      table.text('repricing_timing').notNullable().defaultTo('next_service_period_boundary');
      // Stored metadata for S7 publication; S6 never auto-writes to billing tables.
      table.boolean('auto_apply').notNullable().defaultTo(false);
      // Half-open effective interval [effective_start, effective_end).
      table.timestamp('effective_start', { useTz: true }).notNullable();
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.jsonb('metadata').notNullable().defaultTo('{}');
      table.primary(['tenant', 'policy_version_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_num_check',
    `version_number >= 1`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_mode_check',
    `pricing_mode IN ('markup', 'target_margin', 'fixed_rate', 'catalog_price')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_currency_check',
    `currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_unit_check',
    `unit_of_measure IS NULL OR length(btrim(unit_of_measure)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_cost_authority_check',
    `cost_authority_policy IS NULL OR cost_authority_policy IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_timing_check',
    `repricing_timing IN ('next_service_period_boundary', 'renewal_only')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_interval_check',
    `effective_end IS NULL OR effective_end > effective_start`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_versions',
    'marketplace_pricing_policy_versions_params_check',
    `(pricing_mode = 'markup' AND rate_decimal IS NOT NULL AND rate_decimal >= 0 AND fixed_unit_price IS NULL AND fixed_unit_rate_minor_units IS NULL) OR ` +
      `(pricing_mode = 'target_margin' AND rate_decimal IS NOT NULL AND rate_decimal >= 0 AND rate_decimal < 1 AND fixed_unit_price IS NULL AND fixed_unit_rate_minor_units IS NULL) OR ` +
      `(pricing_mode = 'fixed_rate' AND rate_decimal IS NULL AND fixed_unit_price IS NOT NULL AND fixed_unit_price >= 0 AND fixed_unit_rate_minor_units IS NOT NULL AND fixed_unit_rate_minor_units >= 0 AND currency_code IS NOT NULL) OR ` +
      `(pricing_mode = 'catalog_price' AND rate_decimal IS NULL AND fixed_unit_price IS NULL AND fixed_unit_rate_minor_units IS NULL)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_policy_versions_policy_num_ux
     ON marketplace_pricing_policy_versions (tenant, policy_id, version_number)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_policy_versions_effective_idx
     ON marketplace_pricing_policy_versions (tenant, policy_id, effective_start)`
  );

  // ── 3. Scoped Product & Client Contract-Item Assignments (F016) ──────────
  if (!(await knex.schema.hasTable('marketplace_pricing_policy_assignments'))) {
    await knex.schema.createTable('marketplace_pricing_policy_assignments', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('assignment_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('scope_kind').notNullable();
      table.uuid('service_id').notNullable();
      // Scoped to the specific client assignment so reused contract templates/lines never leak across clients.
      table.uuid('client_contract_id').nullable();
      table.uuid('contract_line_id').nullable();
      table.uuid('config_id').nullable();
      // Binding can reference a reusable policy or carry a contract-item fixed-rate agreement override.
      table.text('pricing_override_mode').notNullable().defaultTo('policy');
      table.uuid('policy_id').nullable();
      table.specificType('fixed_unit_price', 'numeric(20, 6)').nullable();
      table.bigInteger('fixed_unit_rate_minor_units').nullable();
      table.specificType('fixed_currency_code', 'varchar(3)').nullable();
      table.text('fixed_unit_of_measure').nullable();
      // Explicit cost basis selection for multi-offer products/pools.
      table.uuid('supplier_offer_id').nullable();
      table.text('cost_authority_policy').nullable();
      table.text('repricing_timing_override').nullable();
      // Half-open effective interval [effective_start, effective_end).
      table.timestamp('effective_start', { useTz: true }).notNullable();
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('status').notNullable().defaultTo('active');
      table.text('assigned_by').nullable();
      table.text('assignment_note').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'assignment_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_scope_kind_check',
    `scope_kind IN ('product', 'contract_item')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_scope_target_check',
    `(scope_kind = 'product' AND client_contract_id IS NULL AND contract_line_id IS NULL AND config_id IS NULL) OR ` +
      `(scope_kind = 'contract_item' AND client_contract_id IS NOT NULL AND contract_line_id IS NOT NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_override_mode_check',
    `pricing_override_mode IN ('policy', 'fixed_rate')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_fixed_currency_check',
    `fixed_currency_code IS NULL OR fixed_currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_fixed_unit_check',
    `fixed_unit_of_measure IS NULL OR length(btrim(fixed_unit_of_measure)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_override_params_check',
    `(pricing_override_mode = 'policy' AND policy_id IS NOT NULL AND fixed_unit_price IS NULL AND fixed_unit_rate_minor_units IS NULL AND fixed_currency_code IS NULL) OR ` +
      `(pricing_override_mode = 'fixed_rate' AND scope_kind = 'contract_item' AND policy_id IS NULL AND fixed_unit_price IS NOT NULL AND fixed_unit_price >= 0 AND fixed_unit_rate_minor_units IS NOT NULL AND fixed_unit_rate_minor_units >= 0 AND fixed_currency_code IS NOT NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_cost_authority_check',
    `cost_authority_policy IS NULL OR cost_authority_policy IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_timing_override_check',
    `repricing_timing_override IS NULL OR repricing_timing_override IN ('next_service_period_boundary', 'renewal_only')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_interval_check',
    `effective_end IS NULL OR effective_end > effective_start`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_policy_assignments',
    'marketplace_pricing_assignments_status_check',
    `status IN ('active', 'inactive', 'archived')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_assignments_product_active_ux
     ON marketplace_pricing_policy_assignments (tenant, service_id, effective_start)
     WHERE scope_kind = 'product' AND status = 'active'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_assignments_contract_item_no_cfg_ux
     ON marketplace_pricing_policy_assignments (tenant, client_contract_id, contract_line_id, service_id, effective_start)
     WHERE scope_kind = 'contract_item' AND config_id IS NULL AND status = 'active'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_assignments_contract_item_cfg_ux
     ON marketplace_pricing_policy_assignments (tenant, client_contract_id, contract_line_id, service_id, config_id, effective_start)
     WHERE scope_kind = 'contract_item' AND config_id IS NOT NULL AND status = 'active'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_assignments_product_idx
     ON marketplace_pricing_policy_assignments (tenant, service_id, status, effective_start)
     WHERE scope_kind = 'product'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_assignments_contract_item_idx
     ON marketplace_pricing_policy_assignments (tenant, client_contract_id, contract_line_id, service_id, status, effective_start)
     WHERE scope_kind = 'contract_item'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_assignments_policy_idx
     ON marketplace_pricing_policy_assignments (tenant, policy_id)
     WHERE policy_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_assignments_offer_idx
     ON marketplace_pricing_policy_assignments (tenant, supplier_offer_id)
     WHERE supplier_offer_id IS NOT NULL`
  );

  // ── 4. Durable Idempotent Pricing Decisions & Provenance (F018) ──────────
  if (!(await knex.schema.hasTable('marketplace_pricing_decisions'))) {
    await knex.schema.createTable('marketplace_pricing_decisions', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('decision_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      // Canonical hash over normalized inputs for idempotent replay.
      table.text('decision_fingerprint').notNullable();
      table.text('scope_kind').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('client_contract_id').nullable();
      table.uuid('contract_line_id').nullable();
      table.uuid('config_id').nullable();
      // Policy & assignment provenance.
      table.uuid('assignment_id').nullable();
      table.uuid('policy_id').nullable();
      table.uuid('policy_version_id').nullable();
      table.integer('policy_version_number').nullable();
      table.text('precedence_source').notNullable();
      table.text('pricing_mode').notNullable();
      table.specificType('rate_decimal', 'numeric(20, 6)').nullable();
      table.text('repricing_timing').notNullable();
      // Matches Alga billing date semantics (service_prices.effective_date / contract_line_unit_pricing_revisions.effective_period_start).
      table.date('resolved_effective_date').notNullable();
      table.timestamp('evaluation_as_of', { useTz: true }).notNullable();
      // Cost evidence provenance (preserved for S7 publication and audit/profitability reads).
      table.uuid('supplier_offer_id').nullable();
      table.uuid('cost_entry_id').nullable();
      table.text('cost_source_kind').nullable();
      table.text('cost_finality').nullable();
      table.text('cost_evidence_ref').nullable();
      table.text('cost_content_fingerprint').nullable();
      table.timestamp('cost_effective_start', { useTz: true }).nullable();
      table.timestamp('cost_observed_at', { useTz: true }).nullable();
      table.specificType('unit_cost', 'numeric(20, 6)').nullable();
      table.text('unit_of_measure').nullable();
      table.specificType('currency_code', 'varchar(3)').notNullable();
      // Exact unrounded sell price (numeric(20, 6)) and currency-rounded minor units.
      table.specificType('computed_unit_price', 'numeric(20, 6)').notNullable();
      table.bigInteger('sell_unit_rate_minor_units').notNullable();
      table.smallint('currency_fraction_digits').notNullable();
      table.jsonb('decision_payload').notNullable().defaultTo('{}');
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.primary(['tenant', 'decision_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_fingerprint_check',
    `length(btrim(decision_fingerprint)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_scope_kind_check',
    `scope_kind IN ('product', 'contract_item')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_scope_target_check',
    `(scope_kind = 'product' AND client_contract_id IS NULL AND contract_line_id IS NULL AND config_id IS NULL) OR ` +
      `(scope_kind = 'contract_item' AND client_contract_id IS NOT NULL AND contract_line_id IS NOT NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_precedence_check',
    `precedence_source IN ('contract_item_fixed', 'contract_item_override', 'product_policy', 'catalog_default')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_mode_check',
    `pricing_mode IN ('markup', 'target_margin', 'fixed_rate', 'catalog_price')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_timing_check',
    `repricing_timing IN ('next_service_period_boundary', 'renewal_only')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_policy_version_check',
    `(policy_version_id IS NULL AND policy_version_number IS NULL) OR (policy_version_id IS NOT NULL AND policy_id IS NOT NULL AND policy_version_number IS NOT NULL AND policy_version_number >= 1)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_cost_source_check',
    `cost_source_kind IS NULL OR cost_source_kind IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_cost_finality_check',
    `cost_finality IS NULL OR cost_finality IN ('estimated', 'final')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_cost_provenance_check',
    `pricing_mode NOT IN ('markup', 'target_margin') OR (` +
      `supplier_offer_id IS NOT NULL AND cost_entry_id IS NOT NULL AND unit_cost IS NOT NULL AND unit_cost >= 0 AND ` +
      `cost_source_kind IS NOT NULL AND cost_finality IS NOT NULL AND cost_evidence_ref IS NOT NULL AND ` +
      `cost_content_fingerprint IS NOT NULL AND cost_effective_start IS NOT NULL AND cost_observed_at IS NOT NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_currency_check',
    `currency_code ~ '^[A-Z]{3}$' AND currency_fraction_digits >= 0 AND currency_fraction_digits <= 6`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_decisions',
    'marketplace_pricing_decisions_amounts_check',
    `(unit_cost IS NULL OR unit_cost >= 0) AND computed_unit_price >= 0 AND sell_unit_rate_minor_units >= 0`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_decisions_fingerprint_ux
     ON marketplace_pricing_decisions (tenant, decision_fingerprint)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_decisions_scope_effective_idx
     ON marketplace_pricing_decisions (tenant, scope_kind, service_id, resolved_effective_date)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_decisions_contract_item_idx
     ON marketplace_pricing_decisions (tenant, client_contract_id, contract_line_id, service_id, resolved_effective_date)
     WHERE client_contract_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_decisions_policy_version_idx
     ON marketplace_pricing_decisions (tenant, policy_version_id)
     WHERE policy_version_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_decisions_cost_entry_idx
     ON marketplace_pricing_decisions (tenant, cost_entry_id)
     WHERE cost_entry_id IS NOT NULL`
  );

  // ── Citus distribution first, then composite foreign keys ────────────────
  for (const name of CREATION_ORDER) {
    await ensureTenantDistribution(knex, name);
  }

  for (const name of CREATION_ORDER) {
    await ensureCompositeFk(knex, {
      table: name,
      constraint: `${name}_tenant_foreign`,
      columns: ['tenant'],
      referencedTable: 'tenants',
      referencedColumns: ['tenant'],
    });
  }

  // marketplace_pricing_policy_versions FKs
  await fk(
    knex,
    'marketplace_pricing_policy_versions',
    'policy_fk',
    ['tenant', 'policy_id'],
    'marketplace_pricing_policies',
    ['tenant', 'policy_id']
  );

  // marketplace_pricing_policy_assignments FKs
  await fk(
    knex,
    'marketplace_pricing_policy_assignments',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    'marketplace_pricing_policy_assignments',
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    'marketplace_pricing_policy_assignments',
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    'marketplace_pricing_policy_assignments',
    'config_fk',
    ['tenant', 'config_id'],
    'contract_line_service_configuration',
    ['tenant', 'config_id']
  );
  await fk(
    knex,
    'marketplace_pricing_policy_assignments',
    'policy_fk',
    ['tenant', 'policy_id'],
    'marketplace_pricing_policies',
    ['tenant', 'policy_id']
  );
  await fk(
    knex,
    'marketplace_pricing_policy_assignments',
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );

  // marketplace_pricing_decisions FKs
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'config_fk',
    ['tenant', 'config_id'],
    'contract_line_service_configuration',
    ['tenant', 'config_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'assignment_fk',
    ['tenant', 'assignment_id'],
    'marketplace_pricing_policy_assignments',
    ['tenant', 'assignment_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'policy_fk',
    ['tenant', 'policy_id'],
    'marketplace_pricing_policies',
    ['tenant', 'policy_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'policy_version_fk',
    ['tenant', 'policy_version_id'],
    'marketplace_pricing_policy_versions',
    ['tenant', 'policy_version_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
  await fk(
    knex,
    'marketplace_pricing_decisions',
    'cost_entry_fk',
    ['tenant', 'cost_entry_id'],
    'marketplace_offer_costs',
    ['tenant', 'cost_entry_id']
  );
};

exports.down = async function down(knex) {
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
