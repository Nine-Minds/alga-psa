/**
 * Marketplace pricing publication provenance and durable conflict/failure review
 * issues (plan pl-1c2265e9, slice S7, features F017, F019).
 *
 * Dark slice: additive, tenant-scoped EE tables only. Does NOT alter
 * `service_catalog`, `service_prices`, `catalog_price_books`, `client_contracts`,
 * `contract_lines`, `contract_line_service_configuration`,
 * `contract_line_unit_pricing_revisions`, or any S1/S4/S6 marketplace table.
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
  'marketplace_pricing_publications',
  'marketplace_pricing_review_issues',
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
  // ── 1. Durable Pricing Publication Provenance & Idempotency Ledger (F017) ──
  if (!(await knex.schema.hasTable('marketplace_pricing_publications'))) {
    await knex.schema.createTable('marketplace_pricing_publications', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('publication_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      // Canonical SHA-256 fingerprint for idempotent replay (zero duplicate writes).
      table.text('publication_fingerprint').notNullable();
      table.uuid('decision_id').notNullable();
      table.text('decision_fingerprint').notNullable();
      table.text('scope_kind').notNullable();
      table.text('target_kind').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('client_contract_id').nullable();
      table.uuid('contract_line_id').nullable();
      table.uuid('config_id').nullable();
      table.uuid('assignment_id').nullable();
      table.uuid('policy_id').nullable();
      table.uuid('policy_version_id').nullable();
      table.integer('policy_version_number').nullable();
      table.text('authorization_mode').notNullable();
      table.text('authorized_by').nullable();
      table.text('preview_token').nullable();
      table.date('resolved_effective_date').notNullable();
      table.specificType('currency_code', 'varchar(3)').notNullable();
      table.bigInteger('sell_unit_rate_minor_units').notNullable();
      // Standing quantity preserved independently when writing a contract-item price revision.
      table.integer('preserved_quantity').nullable();
      table.text('price_policy').nullable();
      // Reference IDs to core billing rows (no restrictive FK so ordinary catalog/revision cleanup stays unobstructed).
      table.uuid('service_price_id').nullable();
      table.boolean('default_rate_updated').notNullable().defaultTo(false);
      table.uuid('revision_id').nullable();
      table.integer('revision_version').nullable();
      table.text('status').notNullable().defaultTo('applied');
      table.jsonb('impact_summary').notNullable().defaultTo('{}');
      table.jsonb('metadata').notNullable().defaultTo('{}');
      table
        .timestamp('published_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      timestamps(knex, table);
      table.primary(['tenant', 'publication_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_fingerprints_check',
    `length(btrim(publication_fingerprint)) > 0 AND length(btrim(decision_fingerprint)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_scope_kind_check',
    `scope_kind IN ('product', 'contract_item')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_target_kind_check',
    `target_kind IN ('catalog_price', 'contract_item_revision')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_scope_target_check',
    `(scope_kind = 'product' AND target_kind = 'catalog_price' AND client_contract_id IS NULL AND contract_line_id IS NULL AND config_id IS NULL AND revision_id IS NULL) OR ` +
      `(scope_kind = 'contract_item' AND target_kind = 'contract_item_revision' AND client_contract_id IS NOT NULL AND contract_line_id IS NOT NULL AND service_price_id IS NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_auth_mode_check',
    `authorization_mode IN ('manual_authorized', 'auto_apply')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_currency_check',
    `currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_rate_qty_check',
    `sell_unit_rate_minor_units >= 0 AND (preserved_quantity IS NULL OR preserved_quantity >= 0)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_price_policy_check',
    `price_policy IS NULL OR price_policy IN ('override', 'catalog')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_revision_version_check',
    `revision_version IS NULL OR revision_version >= 1`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_status_check',
    `status IN ('applied', 'noop_fixed', 'noop_unchanged')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_publications',
    'marketplace_pricing_publications_policy_version_check',
    `(policy_version_id IS NULL AND policy_version_number IS NULL) OR ` +
      `(policy_version_id IS NOT NULL AND policy_id IS NOT NULL AND policy_version_number IS NOT NULL AND policy_version_number >= 1)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_publications_fingerprint_ux
     ON marketplace_pricing_publications (tenant, publication_fingerprint)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_publications_decision_idx
     ON marketplace_pricing_publications (tenant, decision_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_publications_catalog_boundary_idx
     ON marketplace_pricing_publications (tenant, service_id, currency_code, resolved_effective_date)
     WHERE scope_kind = 'product'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_publications_contract_boundary_idx
     ON marketplace_pricing_publications (tenant, client_contract_id, contract_line_id, service_id, resolved_effective_date)
     WHERE scope_kind = 'contract_item'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_publications_revision_idx
     ON marketplace_pricing_publications (tenant, revision_id)
     WHERE revision_id IS NOT NULL`
  );

  // ── 2. Durable Conflict & Failure Review Issues (F019) ────────────────────
  if (!(await knex.schema.hasTable('marketplace_pricing_review_issues'))) {
    await knex.schema.createTable('marketplace_pricing_review_issues', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('issue_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      // Deterministic fingerprint so replaying the same conflict updates occurrence metadata instead of duplicating.
      table.text('issue_fingerprint').notNullable();
      table.text('issue_code').notNullable();
      table.text('status').notNullable().defaultTo('open');
      table.text('scope_kind').notNullable();
      table.uuid('service_id').notNullable();
      table.uuid('client_contract_id').nullable();
      table.uuid('contract_line_id').nullable();
      table.uuid('config_id').nullable();
      table.uuid('assignment_id').nullable();
      table.uuid('policy_id').nullable();
      table.uuid('policy_version_id').nullable();
      table.uuid('decision_id').nullable();
      table.uuid('supplier_offer_id').nullable();
      table.uuid('cost_entry_id').nullable();
      table.date('effective_date').nullable();
      table.specificType('currency_code', 'varchar(3)').nullable();
      table.text('conflicting_entity_type').nullable();
      table.text('conflicting_entity_id').nullable();
      table.text('summary').notNullable();
      table.text('remediation_guidance').notNullable();
      table.jsonb('details').notNullable().defaultTo('{}');
      table.integer('occurrence_count').notNullable().defaultTo(1);
      table
        .timestamp('first_detected_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('last_detected_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolved_by').nullable();
      table.text('resolution_note').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'issue_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_nonempty_check',
    `length(btrim(issue_fingerprint)) > 0 AND length(btrim(summary)) > 0 AND length(btrim(remediation_guidance)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_code_check',
    `issue_code IN (` +
      `'missing_cost', 'unit_mismatch', 'currency_mismatch', 'invalid_margin', ` +
      `'ambiguous_authority', 'competing_price_book', 'pending_manual_revision', ` +
      `'concurrent_policy_edit', 'billed_period_protected', 'shared_template_conflict', ` +
      `'unauthorized_auto_apply', 'ineligible_target')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_status_check',
    `status IN ('open', 'resolved', 'dismissed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_scope_kind_check',
    `scope_kind IN ('product', 'contract_item')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_scope_target_check',
    `(scope_kind = 'product' AND client_contract_id IS NULL AND contract_line_id IS NULL AND config_id IS NULL) OR ` +
      `(scope_kind = 'contract_item' AND client_contract_id IS NOT NULL AND contract_line_id IS NOT NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_currency_check',
    `currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_conflict_type_check',
    `conflicting_entity_type IS NULL OR conflicting_entity_type IN (` +
      `'catalog_price_book', 'service_price', 'contract_line_unit_pricing_revision', ` +
      `'pricing_policy_version', 'pricing_assignment', 'client_contract', ` +
      `'service_period', 'supplier_offer', 'offer_cost')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_occurrence_check',
    `occurrence_count >= 1 AND last_detected_at >= first_detected_at`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pricing_review_issues',
    'marketplace_pricing_review_issues_resolution_check',
    `(status = 'open' AND resolved_at IS NULL) OR (status IN ('resolved', 'dismissed') AND resolved_at IS NOT NULL)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pricing_review_issues_open_fingerprint_ux
     ON marketplace_pricing_review_issues (tenant, issue_fingerprint)
     WHERE status = 'open'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_review_issues_status_code_idx
     ON marketplace_pricing_review_issues (tenant, status, issue_code)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_review_issues_service_idx
     ON marketplace_pricing_review_issues (tenant, service_id, status)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pricing_review_issues_contract_item_idx
     ON marketplace_pricing_review_issues (tenant, client_contract_id, contract_line_id, service_id, status)
     WHERE client_contract_id IS NOT NULL`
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

  // marketplace_pricing_publications FKs
  await fk(
    knex,
    'marketplace_pricing_publications',
    'decision_fk',
    ['tenant', 'decision_id'],
    'marketplace_pricing_decisions',
    ['tenant', 'decision_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'config_fk',
    ['tenant', 'config_id'],
    'contract_line_service_configuration',
    ['tenant', 'config_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'assignment_fk',
    ['tenant', 'assignment_id'],
    'marketplace_pricing_policy_assignments',
    ['tenant', 'assignment_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'policy_fk',
    ['tenant', 'policy_id'],
    'marketplace_pricing_policies',
    ['tenant', 'policy_id']
  );
  await fk(
    knex,
    'marketplace_pricing_publications',
    'policy_version_fk',
    ['tenant', 'policy_version_id'],
    'marketplace_pricing_policy_versions',
    ['tenant', 'policy_version_id']
  );

  // marketplace_pricing_review_issues FKs
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'config_fk',
    ['tenant', 'config_id'],
    'contract_line_service_configuration',
    ['tenant', 'config_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'assignment_fk',
    ['tenant', 'assignment_id'],
    'marketplace_pricing_policy_assignments',
    ['tenant', 'assignment_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'policy_fk',
    ['tenant', 'policy_id'],
    'marketplace_pricing_policies',
    ['tenant', 'policy_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'policy_version_fk',
    ['tenant', 'policy_version_id'],
    'marketplace_pricing_policy_versions',
    ['tenant', 'policy_version_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'decision_fk',
    ['tenant', 'decision_id'],
    'marketplace_pricing_decisions',
    ['tenant', 'decision_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
  await fk(
    knex,
    'marketplace_pricing_review_issues',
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
