/**
 * Immutable invoice-linked marketplace licence evidence snapshots & segment rows
 * (plan pl-1c2265e9, slice S12, features F026, F027).
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, UNIQUE
 *     index, and composite FOREIGN KEY;
 *   - both tables are distributed by `tenant` colocated with `tenants` BEFORE
 *     composite FKs are added;
 *   - no ON DELETE CASCADE, no ON DELETE SET NULL, no triggers, no RLS policies,
 *     and no Citus-unsupported EXCLUDE constraints;
 *   - segment references to mutable/replaceable rows (charges, details,
 *     adjustments, products, contracts, bindings, offers, costs, policies,
 *     decisions, publications, revisions, subject mappings) are stored as
 *     indexed reference columns without restrictive FKs so draft charge
 *     replacement, catalog cleanup, or historical replay never breaks FK
 *     constraints.
 */

const { resolve } = require('node:path');
const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const SNAPSHOTS_TABLE = 'marketplace_invoice_evidence_snapshots';
const SEGMENTS_TABLE = 'marketplace_invoice_evidence_snapshot_segments';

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
  // 1. Snapshot header (1 per marketplace-bound invoice)
  if (!(await knex.schema.hasTable(SNAPSHOTS_TABLE))) {
    await knex.schema.createTable(SNAPSHOTS_TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('snapshot_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('invoice_id').notNullable();
      table.uuid('client_id').notNullable();

      // Captured invoice header identity & totals at capture/finalization time
      table.text('invoice_number').nullable();
      table.text('invoice_status').notNullable();
      table.text('snapshot_status').notNullable().defaultTo('draft');
      table.string('currency_code', 3).notNullable();
      table.integer('currency_fraction_digits').notNullable().defaultTo(2);
      table.date('billing_period_start').nullable();
      table.date('billing_period_end').nullable();
      table.bigInteger('subtotal_minor_units').notNullable().defaultTo(0);
      table.bigInteger('tax_minor_units').notNullable().defaultTo(0);
      table.bigInteger('total_amount_minor_units').notNullable().defaultTo(0);

      // S11 4-component version stamp captured/verified with this snapshot
      table.text('version_token').notNullable();
      table.text('source_version').notNullable();
      table.text('policy_version').notNullable();
      table.text('draft_state_version').notNullable();
      table.text('contract_revision_version').notNullable();

      table.jsonb('binding_ids').notNullable().defaultTo('[]');
      table.integer('segment_count').notNullable().defaultTo(0);

      table
        .timestamp('captured_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.text('captured_by').nullable();
      table.timestamp('finalized_at', { useTz: true }).nullable();
      table.text('finalized_by').nullable();

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'snapshot_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    SNAPSHOTS_TABLE,
    'mies_snapshot_status_check',
    `snapshot_status IN ('draft', 'finalized')`
  );
  await ensureCheckConstraint(
    knex,
    SNAPSHOTS_TABLE,
    'mies_finalized_invariant_check',
    `(
      (snapshot_status = 'finalized' AND finalized_at IS NOT NULL)
      OR (snapshot_status = 'draft' AND finalized_at IS NULL)
    )`
  );
  await ensureCheckConstraint(
    knex,
    SNAPSHOTS_TABLE,
    'mies_currency_code_check',
    `currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    SNAPSHOTS_TABLE,
    'mies_currency_fraction_digits_check',
    `currency_fraction_digits >= 0 AND currency_fraction_digits <= 6`
  );
  await ensureCheckConstraint(
    knex,
    SNAPSHOTS_TABLE,
    'mies_segment_count_check',
    `segment_count >= 0`
  );
  await ensureCheckConstraint(
    knex,
    SNAPSHOTS_TABLE,
    'mies_version_stamp_nonempty_check',
    `length(btrim(version_token)) > 0
     AND length(btrim(source_version)) > 0
     AND length(btrim(policy_version)) > 0
     AND length(btrim(draft_state_version)) > 0
     AND length(btrim(contract_revision_version)) > 0`
  );

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_invoice_evidence_snapshots_invoice_ux
     ON ${SNAPSHOTS_TABLE} (tenant, invoice_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_invoice_evidence_snapshots_client_status_idx
     ON ${SNAPSHOTS_TABLE} (tenant, client_id, snapshot_status)`
  );

  // Distribute colocated with `tenants` BEFORE adding composite FKs.
  await ensureTenantDistribution(knex, SNAPSHOTS_TABLE);

  await ensureCompositeFk(knex, {
    table: SNAPSHOTS_TABLE,
    constraint: `${SNAPSHOTS_TABLE}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    SNAPSHOTS_TABLE,
    'invoice_fk',
    ['tenant', 'invoice_id'],
    'invoices',
    ['tenant', 'invoice_id']
  );
  await fk(
    knex,
    SNAPSHOTS_TABLE,
    'client_fk',
    ['tenant', 'client_id'],
    'clients',
    ['tenant', 'client_id']
  );

  // 2. Per-segment immutable evidence rows
  if (!(await knex.schema.hasTable(SEGMENTS_TABLE))) {
    await knex.schema.createTable(SEGMENTS_TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('segment_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('snapshot_id').notNullable();
      table.uuid('invoice_id').notNullable();
      table.integer('segment_ordinal').notNullable();

      // Dates & quantity
      table.text('segment_kind').notNullable();
      table.date('segment_start').notNullable();
      table.date('segment_end').notNullable();
      table.decimal('quantity', 20, 6).notNullable();
      table.decimal('prior_quantity', 20, 6).nullable();
      table.decimal('quantity_delta', 20, 6).nullable();

      // Denormalized product identity as of capture time (immune to later edits)
      table.uuid('service_id').notNullable();
      table.text('product_name').notNullable();
      table.text('product_sku').nullable();
      table.text('unit_of_measure').notNullable();
      table.text('line_description').notNullable();

      // Contract item, binding & invoice charge references (indexed, no restrictive FKs)
      table.uuid('client_id').notNullable();
      table.uuid('client_contract_id').notNullable();
      table.uuid('contract_line_id').notNullable();
      table.uuid('config_id').nullable();
      table.uuid('binding_id').notNullable();
      table.text('quantity_authority').notNullable();
      table.text('measure').notNullable();
      table.uuid('invoice_charge_item_id').nullable();
      table.uuid('invoice_charge_detail_id').nullable();
      table.uuid('settled_adjustment_id').nullable();

      // Sell rate & amounts
      table.string('sell_currency_code', 3).notNullable();
      table.bigInteger('sell_unit_rate_minor_units').notNullable();
      table.decimal('sell_unit_rate_decimal', 20, 6).notNullable();
      table.bigInteger('sell_net_amount_minor_units').notNullable();
      table.bigInteger('sell_tax_amount_minor_units').notNullable().defaultTo(0);

      // Pricing basis & policy provenance
      table.text('pricing_mode').notNullable();
      table.text('precedence_source').notNullable();
      table.uuid('policy_id').nullable();
      table.uuid('policy_version_id').nullable();
      table.integer('policy_version_number').nullable();
      table.decimal('rate_decimal', 20, 6).nullable();
      table.text('repricing_timing').nullable();
      table.uuid('pricing_decision_id').nullable();
      table.uuid('pricing_publication_id').nullable();

      // Source versions & evidence provenance
      table.uuid('revision_id').nullable();
      table.integer('revision_version').nullable();
      table.text('segment_key').nullable();
      table.uuid('subject_mapping_id').nullable();
      table.jsonb('observation_ids').notNullable().defaultTo('[]');
      table.jsonb('share_ids').notNullable().defaultTo('[]');
      table.jsonb('evidence_refs').notNullable().defaultTo('[]');

      // Wholesale cost & margin (internal projection only; never exposed to clients)
      table.uuid('supplier_offer_id').nullable();
      table.uuid('cost_entry_id').nullable();
      table.text('cost_source_kind').nullable();
      table.text('cost_finality').nullable();
      table.string('cost_currency_code', 3).nullable();
      table.decimal('cost_unit_rate', 20, 6).nullable();
      table.decimal('cost_total_amount', 20, 6).nullable();
      table.timestamp('cost_effective_start', { useTz: true }).nullable();
      table.timestamp('cost_observed_at', { useTz: true }).nullable();
      table.bigInteger('margin_amount_minor_units').nullable();
      table.decimal('margin_rate_decimal', 20, 6).nullable();
      table.text('margin_status').notNullable();

      // Proration metadata
      table.boolean('is_prorated').notNullable().defaultTo(false);
      table.integer('covered_days').nullable();
      table.integer('period_days').nullable();
      table.decimal('proration_factor', 20, 6).notNullable().defaultTo('1.000000');
      table.text('proration_basis').nullable();

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'segment_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_segment_ordinal_check',
    `segment_ordinal >= 0`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_segment_kind_check',
    `segment_kind IN ('recurring', 'contract_change')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_segment_bounds_check',
    `segment_end >= segment_start`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_sell_currency_code_check',
    `sell_currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_pricing_mode_check',
    `pricing_mode IN ('markup', 'target_margin', 'fixed_rate', 'catalog_price')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_precedence_source_check',
    `precedence_source IN ('contract_item_fixed', 'contract_item_override', 'product_policy', 'catalog_default')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_repricing_timing_check',
    `repricing_timing IS NULL OR repricing_timing IN ('next_service_period_boundary', 'renewal_only')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_cost_source_kind_check',
    `cost_source_kind IS NULL OR cost_source_kind IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_cost_finality_check',
    `cost_finality IS NULL OR cost_finality IN ('estimated', 'final')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_cost_currency_code_check',
    `cost_currency_code IS NULL OR cost_currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_margin_status_check',
    `margin_status IN ('computed', 'missing_cost', 'currency_mismatch', 'not_applicable')`
  );
  await ensureCheckConstraint(
    knex,
    SEGMENTS_TABLE,
    'miess_proration_days_check',
    `(covered_days IS NULL OR covered_days >= 0) AND (period_days IS NULL OR period_days > 0)`
  );

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_invoice_evidence_snapshot_segments_ord_ux
     ON ${SEGMENTS_TABLE} (tenant, snapshot_id, segment_ordinal)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_invoice_evidence_snapshot_segments_invoice_idx
     ON ${SEGMENTS_TABLE} (tenant, invoice_id, segment_ordinal)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_invoice_evidence_snapshot_segments_binding_idx
     ON ${SEGMENTS_TABLE} (tenant, binding_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_invoice_evidence_snapshot_segments_contract_idx
     ON ${SEGMENTS_TABLE} (tenant, client_contract_id, contract_line_id, service_id)`
  );

  // Distribute colocated with `tenants` BEFORE adding composite FKs.
  await ensureTenantDistribution(knex, SEGMENTS_TABLE);

  await ensureCompositeFk(knex, {
    table: SEGMENTS_TABLE,
    constraint: `${SEGMENTS_TABLE}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    SEGMENTS_TABLE,
    'snapshot_fk',
    ['tenant', 'snapshot_id'],
    SNAPSHOTS_TABLE,
    ['tenant', 'snapshot_id']
  );
  await fk(
    knex,
    SEGMENTS_TABLE,
    'invoice_fk',
    ['tenant', 'invoice_id'],
    'invoices',
    ['tenant', 'invoice_id']
  );
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(SEGMENTS_TABLE);
  await knex.schema.dropTableIfExists(SNAPSHOTS_TABLE);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
