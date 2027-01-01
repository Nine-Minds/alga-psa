/**
 * Marketplace reconciliation issue lifecycle & chronological history tables
 * (plan pl-1c2265e9, slice S9, feature F022).
 *
 * Dark slice: additive, tenant-scoped EE tables only. Does NOT alter
 * existing catalogue, contract, invoice, or S1–S8 marketplace tables.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE index/constraint, and every composite FOREIGN KEY;
 *   - both tables are distributed by `tenant` colocated with `tenants` before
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

const ISSUES_TABLE = 'marketplace_reconciliation_issues';
const HISTORY_TABLE = 'marketplace_reconciliation_issue_history';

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
  // ── 1. marketplace_reconciliation_issues ──────────────────────────────────
  if (!(await knex.schema.hasTable(ISSUES_TABLE))) {
    await knex.schema.createTable(ISSUES_TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('issue_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));

      // Deterministic identity so repeated replays update the same issue and
      // recurrences reopen the original issue while preserving first_occurred_at.
      table.text('issue_fingerprint').notNullable();

      // Scope & links (composite FKs added after Citus distribution).
      table.uuid('binding_id').notNullable();
      table.uuid('client_id').notNullable();
      table.uuid('client_contract_id').notNullable();
      table.uuid('contract_line_id').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('config_id').nullable();
      table.uuid('subject_mapping_id').nullable();
      table.uuid('supplier_offer_id').nullable();

      // Optional provider/source attribution for S14 workflow trigger payloads.
      table.text('provider_key').nullable();
      table.uuid('connection_id').nullable();
      table.uuid('source_id').nullable();

      // Period [period_start, period_end) & measure.
      table.timestamp('period_start', { useTz: true }).notNullable();
      table.timestamp('period_end', { useTz: true }).notNullable();
      table.text('measure').notNullable();
      table.text('unit_of_measure').notNullable();

      // Classification & evidence (actionable S8 variances only).
      table.text('issue_code').notNullable();
      table.text('severity').notNullable();
      table.text('scope').notNullable();
      table.text('summary').notNullable();
      table.jsonb('details').notNullable().defaultTo('{}');
      table.jsonb('evidence_refs').notNullable().defaultTo('[]');
      table.jsonb('provenance').notNullable().defaultTo('{}');
      table.jsonb('last_good_evidence').notNullable().defaultTo('{}');

      // Hold impact snapshot.
      table.boolean('affects_quantity_mutation').notNullable().defaultTo(false);
      table.boolean('affects_derived_charge').notNullable().defaultTo(false);
      table.boolean('blocks_billing').notNullable().defaultTo(false);

      // Lifecycle state & timestamps.
      table.text('status').notNullable().defaultTo('open');
      table.timestamp('first_occurred_at', { useTz: true }).notNullable();
      table.timestamp('opened_at', { useTz: true }).notNullable();
      table.timestamp('last_occurred_at', { useTz: true }).notNullable();
      table.integer('occurrence_count').notNullable().defaultTo(1);
      table.integer('reopen_count').notNullable().defaultTo(0);

      table.timestamp('acknowledged_at', { useTz: true }).nullable();
      table.text('acknowledged_by').nullable();
      table.text('acknowledged_reason').nullable();

      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolved_by').nullable();
      table.text('resolution_kind').nullable();
      table.text('resolution_reason').nullable();

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'issue_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_fingerprint_nonempty_check',
    `length(btrim(issue_fingerprint)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_provider_key_nonempty_check',
    `provider_key IS NULL OR length(btrim(provider_key)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_source_requires_connection_check',
    `source_id IS NULL OR connection_id IS NOT NULL`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_period_interval_check',
    `period_end > period_start`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_measure_nonempty_check',
    `length(btrim(measure)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_unit_nonempty_check',
    `length(btrim(unit_of_measure)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_issue_code_check',
    `issue_code IN (
      'over_allocated',
      'billed_quantity_variance',
      'conflicting_identity_claim',
      'unallocated_pool_assignment',
      'missing_evidence',
      'stale_evidence',
      'incomplete_coverage',
      'missing_price_evidence',
      'stale_price_evidence',
      'currency_mismatch',
      'ambiguous_cost_basis',
      'unit_mismatch',
      'overlapping_authority'
    )`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_severity_check',
    `severity IN ('warning', 'blocking')`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_scope_check',
    `scope IN ('contract_item', 'pool', 'pricing')`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_summary_nonempty_check',
    `length(btrim(summary)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_status_check',
    `status IN ('open', 'acknowledged', 'resolved')`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_occurrence_count_check',
    `occurrence_count >= 1`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_reopen_count_check',
    `reopen_count >= 0`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_acknowledged_invariant_check',
    `(
      status = 'acknowledged'
      AND acknowledged_at IS NOT NULL
      AND acknowledged_by IS NOT NULL
      AND length(btrim(acknowledged_by)) > 0
      AND acknowledged_reason IS NOT NULL
      AND length(btrim(acknowledged_reason)) > 0
    ) OR (
      status <> 'acknowledged'
      AND acknowledged_at IS NULL
      AND acknowledged_by IS NULL
      AND acknowledged_reason IS NULL
    )`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_resolution_kind_check',
    `resolution_kind IS NULL OR resolution_kind IN ('reconciliation_cleared', 'mapping_repaired', 'operator_resolved')`
  );
  await ensureCheckConstraint(
    knex,
    ISSUES_TABLE,
    'mri_resolved_invariant_check',
    `(
      status = 'resolved'
      AND resolved_at IS NOT NULL
      AND resolution_kind IS NOT NULL
      AND resolution_reason IS NOT NULL
      AND length(btrim(resolution_reason)) > 0
      AND (
        resolution_kind <> 'operator_resolved'
        OR (resolved_by IS NOT NULL AND length(btrim(resolved_by)) > 0)
      )
    ) OR (
      status <> 'resolved'
      AND resolved_at IS NULL
      AND resolved_by IS NULL
      AND resolution_kind IS NULL
      AND resolution_reason IS NULL
    )`
  );

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_reconciliation_issues_fingerprint_ux
     ON ${ISSUES_TABLE} (tenant, issue_fingerprint)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_reconciliation_issues_status_occurred_idx
     ON ${ISSUES_TABLE} (tenant, status, last_occurred_at)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_reconciliation_issues_binding_period_idx
     ON ${ISSUES_TABLE} (tenant, binding_id, period_start, period_end, status)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_reconciliation_issues_client_status_idx
     ON ${ISSUES_TABLE} (tenant, client_id, status)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_reconciliation_issues_subject_idx
     ON ${ISSUES_TABLE} (tenant, subject_mapping_id)
     WHERE subject_mapping_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_reconciliation_issues_offer_idx
     ON ${ISSUES_TABLE} (tenant, supplier_offer_id)
     WHERE supplier_offer_id IS NOT NULL`
  );

  // ── 2. marketplace_reconciliation_issue_history ───────────────────────────
  if (!(await knex.schema.hasTable(HISTORY_TABLE))) {
    await knex.schema.createTable(HISTORY_TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('history_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('issue_id').notNullable();
      table.integer('sequence_number').notNullable();
      table.text('event_type').notNullable();
      table.text('from_status').nullable();
      table.text('to_status').notNullable();
      table.boolean('transitioned_into_open').notNullable();
      table.text('actor').nullable();
      table.text('reason').notNullable();
      table.text('resolution_kind').nullable();
      table.jsonb('evidence_refs').notNullable().defaultTo('[]');
      table.jsonb('details').notNullable().defaultTo('{}');
      table.timestamp('occurred_at', { useTz: true }).notNullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'history_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_sequence_positive_check',
    `sequence_number >= 1`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_event_type_check',
    `event_type IN ('opened', 'acknowledged', 'resolved', 'reopened')`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_from_status_check',
    `from_status IS NULL OR from_status IN ('open', 'acknowledged', 'resolved')`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_to_status_check',
    `to_status IN ('open', 'acknowledged', 'resolved')`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_transitioned_into_open_check',
    `transitioned_into_open = (event_type IN ('opened', 'reopened'))`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_transition_coherence_check',
    `(
      (event_type = 'opened' AND from_status IS NULL AND to_status = 'open')
      OR (event_type = 'acknowledged' AND from_status = 'open' AND to_status = 'acknowledged')
      OR (event_type = 'resolved' AND from_status IN ('open', 'acknowledged') AND to_status = 'resolved')
      OR (event_type = 'reopened' AND from_status = 'resolved' AND to_status = 'open')
    )`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_reason_nonempty_check',
    `length(btrim(reason)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    HISTORY_TABLE,
    'mrih_resolution_kind_check',
    `resolution_kind IS NULL OR resolution_kind IN ('reconciliation_cleared', 'mapping_repaired', 'operator_resolved')`
  );

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_reconciliation_issue_history_seq_ux
     ON ${HISTORY_TABLE} (tenant, issue_id, sequence_number)`
  );

  // ── 3. Citus distribution colocated with `tenants` BEFORE composite FKs ───
  await ensureTenantDistribution(knex, ISSUES_TABLE);
  await ensureTenantDistribution(knex, HISTORY_TABLE);

  // Composite FKs on marketplace_reconciliation_issues
  await ensureCompositeFk(knex, {
    table: ISSUES_TABLE,
    constraint: `${ISSUES_TABLE}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    ISSUES_TABLE,
    'binding_fk',
    ['tenant', 'binding_id'],
    'marketplace_contract_item_bindings',
    ['tenant', 'binding_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'client_fk',
    ['tenant', 'client_id'],
    'clients',
    ['tenant', 'client_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'config_fk',
    ['tenant', 'config_id'],
    'contract_line_service_configuration',
    ['tenant', 'config_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'subject_mapping_fk',
    ['tenant', 'subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    ISSUES_TABLE,
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );

  // Composite FKs on marketplace_reconciliation_issue_history
  await ensureCompositeFk(knex, {
    table: HISTORY_TABLE,
    constraint: `${HISTORY_TABLE}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    HISTORY_TABLE,
    'issue_fk',
    ['tenant', 'issue_id'],
    ISSUES_TABLE,
    ['tenant', 'issue_id']
  );
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(HISTORY_TABLE);
  await knex.schema.dropTableIfExists(ISSUES_TABLE);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
