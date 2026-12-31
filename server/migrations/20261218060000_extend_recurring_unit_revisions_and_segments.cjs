'use strict';

/**
 * Expand-only recurring-unit companion tables for assignment-scoped revisions
 * and multi-segment mid-period true-up adjustments:
 *   1. `contract_assignment_unit_pricing_revisions` stores per-client-assignment
 *      (`client_contract_id NOT NULL`) revisions so multiple client assignments
 *      sharing a contract template/line never mutate the shared template or
 *      bleed revisions across sibling clients. Template/line-scoped revisions
 *      remain untouched in `contract_line_unit_pricing_revisions` with its
 *      baseline unique constraint preserved intact for N-1 blue/green safety.
 *   2. `contract_recurring_unit_adjustment_segments` stores dated multi-segment
 *      mid-period true-up adjustments (`segment_key NOT NULL`,
 *      `segment_end_date NOT NULL`) targeting the same canonical next-boundary
 *      revision so two or more dated mid-period quantity changes inside one
 *      service period each contribute their exact covered days without
 *      collapsing. Legacy single-change adjustments remain untouched in
 *      `contract_recurring_unit_adjustments` with its baseline unique
 *      constraint preserved intact for N-1 blue/green safety.
 *   3. Nullable `client_contract_id` on `contract_line_unit_pricing_revision_history`
 *      records assignment scope in the append-only audit log without dropping
 *      or altering any existing constraint.
 *
 * Strictly expand-only and N-1 blue/green compatible:
 *   - No baseline tables, columns, or PK/UNIQUE constraints are dropped or narrowed.
 *   - Existing rows are untouched and zero billable data is created.
 *   - Both companion tables lead every PK/UNIQUE/index with `tenant` and are
 *     distributed by `tenant` colocated with `tenants` on Citus.
 */

const {
  ensureTenantDistribution,
  hasConstraint,
} = require('./utils/citusDistribution.cjs');

const HISTORY = 'contract_line_unit_pricing_revision_history';
const ASSIGNMENT_REVISIONS = 'contract_assignment_unit_pricing_revisions';
const ADJUSTMENT_SEGMENTS = 'contract_recurring_unit_adjustment_segments';

async function ensureCheckConstraint(knex, table, constraintName, expression) {
  if (!(await hasConstraint(knex, table, constraintName))) {
    await knex.raw(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${expression})`,
    );
  }
}

exports.up = async function up(knex) {
  // 1. Optional assignment scoping on append-only revision history (N-1 safe).
  if (await knex.schema.hasTable(HISTORY)) {
    await knex.raw(`ALTER TABLE ${HISTORY} ADD COLUMN IF NOT EXISTS client_contract_id uuid`);
  }

  // 2. Assignment-scoped recurring-unit revisions companion table.
  if (!(await knex.schema.hasTable(ASSIGNMENT_REVISIONS))) {
    await knex.schema.createTable(ASSIGNMENT_REVISIONS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('revision_id').defaultTo(knex.raw('gen_random_uuid()')).notNullable();
      table.uuid('client_contract_id').notNullable();
      table.uuid('contract_line_id').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('config_id').notNullable();
      table.integer('quantity').notNullable();
      table.bigint('unit_rate_cents').nullable();
      table.text('price_policy').notNullable().defaultTo('override');
      table.integer('version').notNullable().defaultTo(1);
      table.date('effective_period_start').notNullable();
      table.date('mid_period_effective_date').nullable();
      table.text('idempotency_key').nullable();
      table.text('request_fingerprint').nullable();
      table.text('created_by').nullable();
      table.text('updated_by').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'revision_id']);
    });
  }

  if (!(await hasConstraint(knex, ASSIGNMENT_REVISIONS, 'contract_assignment_unit_pricing_revisions_effective_unique'))) {
    await knex.raw(`
      ALTER TABLE ${ASSIGNMENT_REVISIONS}
      ADD CONSTRAINT contract_assignment_unit_pricing_revisions_effective_unique
      UNIQUE (tenant, client_contract_id, contract_line_id, service_id, config_id, effective_period_start)
    `);
  }
  await ensureCheckConstraint(
    knex,
    ASSIGNMENT_REVISIONS,
    'contract_assignment_unit_pricing_revisions_quantity_check',
    'quantity >= 0',
  );
  await ensureCheckConstraint(
    knex,
    ASSIGNMENT_REVISIONS,
    'contract_assignment_unit_pricing_revisions_rate_check',
    'unit_rate_cents IS NULL OR unit_rate_cents >= 0',
  );
  await ensureCheckConstraint(
    knex,
    ASSIGNMENT_REVISIONS,
    'contract_assignment_unit_pricing_revisions_price_policy_check',
    `price_policy IN ('override', 'catalog')`,
  );
  await ensureCheckConstraint(
    knex,
    ASSIGNMENT_REVISIONS,
    'contract_assignment_unit_pricing_revisions_version_check',
    'version >= 1',
  );

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_contract_assignment_unit_pricing_revisions_line_effective
    ON ${ASSIGNMENT_REVISIONS} (tenant, contract_line_id, client_contract_id, effective_period_start)
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_contract_assignment_unit_pricing_revisions_config
    ON ${ASSIGNMENT_REVISIONS} (tenant, config_id)
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_contract_assignment_unit_pricing_revisions_idempotency_key
    ON ${ASSIGNMENT_REVISIONS} (tenant, client_contract_id, contract_line_id, service_id, config_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `);

  await ensureTenantDistribution(knex, ASSIGNMENT_REVISIONS);

  // 3. Multi-segment mid-period true-up adjustments companion table.
  if (!(await knex.schema.hasTable(ADJUSTMENT_SEGMENTS))) {
    await knex.schema.createTable(ADJUSTMENT_SEGMENTS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('adjustment_id').defaultTo(knex.raw('gen_random_uuid()')).notNullable();
      table.uuid('contract_line_id').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('config_id').notNullable();
      table.uuid('contract_id').nullable();
      table.uuid('client_contract_id').nullable();
      table.uuid('client_id').nullable();
      table.text('currency_code').notNullable().defaultTo('USD');
      table.uuid('revision_id').notNullable();
      table.integer('revision_version').notNullable();
      table.date('adjustment_period_start').notNullable();
      table.date('adjustment_period_end').notNullable();
      table.date('mid_period_effective_date').notNullable();
      table.date('segment_end_date').notNullable();
      table.text('segment_key').notNullable();
      table.integer('previous_quantity').notNullable();
      table.integer('new_quantity').notNullable();
      table.integer('quantity_delta').notNullable();
      table.bigint('unit_rate_cents').notNullable();
      table.integer('covered_days').notNullable();
      table.integer('full_period_days').notNullable();
      table.bigint('amount_cents').notNullable();
      table.text('price_policy').notNullable().defaultTo('override');
      table.text('reason').notNullable();
      table.text('status').notNullable().defaultTo('pending');
      table.uuid('settled_invoice_id').nullable();
      table.uuid('settled_charge_id').nullable();
      table.timestamp('settled_at', { useTz: true }).nullable();
      table.text('created_by').nullable();
      table.text('updated_by').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'adjustment_id']);
    });
  }

  if (!(await hasConstraint(knex, ADJUSTMENT_SEGMENTS, 'contract_recurring_unit_adjustment_segments_revision_segment_ux'))) {
    await knex.raw(`
      ALTER TABLE ${ADJUSTMENT_SEGMENTS}
      ADD CONSTRAINT contract_recurring_unit_adjustment_segments_revision_segment_ux
      UNIQUE (tenant, revision_id, segment_key)
    `);
  }
  await ensureCheckConstraint(
    knex,
    ADJUSTMENT_SEGMENTS,
    'contract_recurring_unit_adjustment_segments_status_check',
    `status IN ('pending', 'settled', 'cancelled')`,
  );
  await ensureCheckConstraint(
    knex,
    ADJUSTMENT_SEGMENTS,
    'contract_recurring_unit_adjustment_segments_days_check',
    'full_period_days > 0 AND covered_days >= 0 AND covered_days <= full_period_days',
  );
  await ensureCheckConstraint(
    knex,
    ADJUSTMENT_SEGMENTS,
    'contract_recurring_unit_adjustment_segments_period_check',
    'adjustment_period_end > adjustment_period_start AND segment_end_date > mid_period_effective_date AND mid_period_effective_date >= adjustment_period_start AND segment_end_date <= adjustment_period_end',
  );
  await ensureCheckConstraint(
    knex,
    ADJUSTMENT_SEGMENTS,
    'contract_recurring_unit_adjustment_segments_price_policy_check',
    `price_policy IN ('override', 'catalog')`,
  );

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_contract_recurring_unit_adjustment_segments_assignment_line
    ON ${ADJUSTMENT_SEGMENTS} (tenant, client_contract_id, contract_line_id, status)
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_contract_recurring_unit_adjustment_segments_line_status
    ON ${ADJUSTMENT_SEGMENTS} (tenant, contract_line_id, status)
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_contract_recurring_unit_adjustment_segments_settled_charge
    ON ${ADJUSTMENT_SEGMENTS} (tenant, settled_charge_id)
    WHERE settled_charge_id IS NOT NULL
  `);

  await ensureTenantDistribution(knex, ADJUSTMENT_SEGMENTS);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(ADJUSTMENT_SEGMENTS);
  await knex.schema.dropTableIfExists(ASSIGNMENT_REVISIONS);

  if (await knex.schema.hasTable(HISTORY)) {
    await knex.raw(`ALTER TABLE ${HISTORY} DROP COLUMN IF EXISTS client_contract_id`);
  }
};

// create_distributed_table and Citus distributed DDL must not run inside a transaction.
exports.config = { transaction: false };
