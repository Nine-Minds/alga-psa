/**
 * Marketplace supplier offers, dated costs, and independent catalog mappings
 * (plan pl-1c2265e9, slice S4, features F010, F011, F012).
 *
 * Dark slice: additive, tenant-scoped EE tables only. Does NOT alter
 * `service_catalog`, `vendor_products`, `product_inventory_settings`,
 * `vendors`, `clients`, or any S1 marketplace evidence table.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE index/constraint, and every composite FOREIGN KEY;
 *   - every table is distributed by `tenant` colocated with `tenants` before
 *     composite foreign keys are added;
 *   - provider-linked rows carry composite FKs `(tenant, connection_id, ...)`
 *     so PostgreSQL rejects cross-tenant and cross-connection links (23503);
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
  'marketplace_supplier_offers',
  'marketplace_offer_costs',
  'marketplace_account_mappings',
  'marketplace_subject_mappings',
  'marketplace_mapping_reviews',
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
  // ── 1. Supplier Offers (F010) ────────────────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_supplier_offers'))) {
    await knex.schema.createTable('marketplace_supplier_offers', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('supplier_offer_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      // Stable tenant-scoped identity (provider-derived or manual/CSV key).
      table.text('offer_key').notNullable();
      table.uuid('vendor_id').nullable();
      table.uuid('service_id').nullable();
      // Optional provider-backed identity link (both set when provider-backed).
      table.uuid('connection_id').nullable();
      table.uuid('external_identity_id').nullable();
      table.text('account_scope').nullable();
      table.text('provider_namespace').nullable();
      table.text('vendor_sku').nullable();
      table.text('offer_name').notNullable();
      table.text('billing_term').nullable();
      table.text('commitment_term').nullable();
      table.text('unit_of_measure').nullable();
      // ISO 4217 uppercase 3-letter currency code when known; never defaulted.
      table.specificType('currency_code', 'varchar(3)').nullable();
      table.text('mapping_status').notNullable().defaultTo('unmapped');
      // Explicit source-of-authority policy for multi-source cost resolution.
      table.text('cost_authority_policy').nullable();
      table.text('resolved_by').nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolution_note').nullable();
      table.timestamp('last_replayed_at', { useTz: true }).nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'supplier_offer_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_supplier_offers',
    'marketplace_supplier_offers_mapping_status_check',
    `mapping_status IN ('mapped', 'unmapped', 'ambiguous', 'archived')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_supplier_offers',
    'marketplace_supplier_offers_service_link_check',
    `(mapping_status = 'mapped' AND service_id IS NOT NULL) OR (mapping_status IN ('unmapped', 'ambiguous') AND service_id IS NULL) OR (mapping_status = 'archived')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_supplier_offers',
    'marketplace_supplier_offers_identity_conn_check',
    `external_identity_id IS NULL OR connection_id IS NOT NULL`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_supplier_offers',
    'marketplace_supplier_offers_currency_check',
    `currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_supplier_offers',
    'marketplace_supplier_offers_cost_authority_check',
    `cost_authority_policy IS NULL OR cost_authority_policy IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_supplier_offers_key_ux
     ON marketplace_supplier_offers (tenant, offer_key)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_supplier_offers_ext_identity_ux
     ON marketplace_supplier_offers (tenant, connection_id, external_identity_id)
     WHERE external_identity_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_supplier_offers_service_idx
     ON marketplace_supplier_offers (tenant, service_id)
     WHERE service_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_supplier_offers_vendor_service_idx
     ON marketplace_supplier_offers (tenant, vendor_id, service_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_supplier_offers_status_idx
     ON marketplace_supplier_offers (tenant, mapping_status)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_supplier_offers_vendor_sku_idx
     ON marketplace_supplier_offers (tenant, vendor_sku)
     WHERE vendor_sku IS NOT NULL`
  );

  // ── 2. Dated Supplier Costs & Statement Charges (F011) ───────────────────
  if (!(await knex.schema.hasTable('marketplace_offer_costs'))) {
    await knex.schema.createTable('marketplace_offer_costs', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('cost_entry_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('supplier_offer_id').notNullable();
      table.text('source_kind').notNullable();
      table.text('finality').notNullable();
      table.text('entry_kind').notNullable().defaultTo('unit_cost');
      // Explicit unit and ISO-4217 currency — never defaulted, never inferred FX.
      table.text('unit').notNullable();
      table.specificType('currency_code', 'varchar(3)').notNullable();
      // Full precision numeric(20, 6) matching S1 marketplace_observations.
      table.specificType('unit_cost', 'numeric(20, 6)').nullable();
      table.specificType('quantity', 'numeric(20, 6)').nullable();
      table.specificType('total_amount', 'numeric(20, 6)').nullable();
      // Dual-time semantics: half-open [effective_start, effective_end) + basis + observed_at.
      table.timestamp('effective_start', { useTz: true }).notNullable();
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('effective_date_basis').notNullable();
      table.timestamp('observed_at', { useTz: true }).notNullable();
      // Statement period and obligation key for reconciling final statements vs estimates.
      table.timestamp('statement_period_start', { useTz: true }).nullable();
      table.timestamp('statement_period_end', { useTz: true }).nullable();
      table.text('obligation_key').nullable();
      // Observation & evidence provenance for idempotent replay.
      table.uuid('connection_id').nullable();
      table.uuid('observation_id').nullable();
      table.text('source_evidence_ref').notNullable();
      table.text('source_revision').nullable();
      table.text('content_fingerprint').notNullable();
      // Manual cost attribution (required when source_kind = 'manual').
      table.text('attributed_by').nullable();
      table.text('attribution_note').nullable();
      // Lifecycle & superseding chain.
      table.text('status').notNullable().defaultTo('active');
      table.uuid('superseded_by_cost_entry_id').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'cost_entry_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_source_kind_check',
    `source_kind IN ('provider_api', 'csv_import', 'statement', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_finality_check',
    `finality IN ('estimated', 'final')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_entry_kind_check',
    `entry_kind IN ('unit_cost', 'statement_charge')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_currency_check',
    `currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_amount_check',
    `(entry_kind = 'unit_cost' AND unit_cost IS NOT NULL AND unit_cost >= 0) OR (entry_kind = 'statement_charge' AND (total_amount IS NOT NULL OR unit_cost IS NOT NULL))`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_effective_interval_check',
    `effective_end IS NULL OR effective_end > effective_start`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_effective_basis_check',
    `effective_date_basis IN ('source_effective', 'first_observed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_statement_period_check',
    `(statement_period_start IS NULL AND statement_period_end IS NULL) OR (statement_period_start IS NOT NULL AND statement_period_end IS NOT NULL AND statement_period_end > statement_period_start)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_observation_conn_check',
    `observation_id IS NULL OR connection_id IS NOT NULL`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_manual_attribution_check',
    `source_kind <> 'manual' OR (attributed_by IS NOT NULL AND length(btrim(attributed_by)) > 0 AND attribution_note IS NOT NULL AND length(btrim(attribution_note)) > 0)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_status_check',
    `status IN ('active', 'superseded', 'void')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_offer_costs',
    'marketplace_offer_costs_no_self_supersede_check',
    `superseded_by_cost_entry_id IS NULL OR superseded_by_cost_entry_id <> cost_entry_id`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_offer_costs_replay_ux
     ON marketplace_offer_costs (tenant, supplier_offer_id, source_kind, content_fingerprint)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_offer_costs_offer_source_time_idx
     ON marketplace_offer_costs (tenant, supplier_offer_id, source_kind, effective_start)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_offer_costs_offer_finality_time_idx
     ON marketplace_offer_costs (tenant, supplier_offer_id, finality, effective_start)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_offer_costs_obligation_idx
     ON marketplace_offer_costs (tenant, obligation_key)
     WHERE obligation_key IS NOT NULL`
  );

  // ── 3. Supplier Account Mappings (F012) ──────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_account_mappings'))) {
    await knex.schema.createTable('marketplace_account_mappings', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('account_mapping_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('connection_id').notNullable();
      table.text('account_scope').notNullable();
      table.text('provider_namespace').notNullable();
      table.text('scope_kind').notNullable().defaultTo('unassigned');
      table.uuid('client_id').nullable();
      table.uuid('vendor_id').nullable();
      table.text('mapping_status').notNullable().defaultTo('unmapped');
      table.text('resolved_by').nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolution_note').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'account_mapping_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_account_mappings',
    'marketplace_account_mappings_scope_kind_check',
    `scope_kind IN ('client', 'shared_pool', 'unassigned')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_account_mappings',
    'marketplace_account_mappings_mapping_status_check',
    `mapping_status IN ('mapped', 'unmapped', 'ambiguous', 'archived')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_account_mappings',
    'marketplace_account_mappings_client_scope_check',
    `(scope_kind = 'client' AND client_id IS NOT NULL) OR (scope_kind IN ('shared_pool', 'unassigned') AND client_id IS NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_account_mappings',
    'marketplace_account_mappings_status_scope_check',
    `(mapping_status = 'mapped' AND scope_kind IN ('client', 'shared_pool')) OR (mapping_status IN ('unmapped', 'ambiguous') AND scope_kind = 'unassigned') OR (mapping_status = 'archived')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_account_mappings_scope_ux
     ON marketplace_account_mappings (tenant, connection_id, account_scope, provider_namespace)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_account_mappings_client_idx
     ON marketplace_account_mappings (tenant, client_id)
     WHERE client_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_account_mappings_status_idx
     ON marketplace_account_mappings (tenant, mapping_status)`
  );

  // ── 4. Independent Subscription & Pool Subject Mappings (F012) ───────────
  if (!(await knex.schema.hasTable('marketplace_subject_mappings'))) {
    await knex.schema.createTable('marketplace_subject_mappings', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('subject_mapping_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('connection_id').notNullable();
      table.uuid('external_identity_id').notNullable();
      table.text('subject_family').notNullable();
      table.uuid('service_id').nullable();
      table.uuid('supplier_offer_id').nullable();
      table.text('unit_of_measure').nullable();
      table.text('billing_term').nullable();
      table.text('commitment_term').nullable();
      table.text('mapping_status').notNullable().defaultTo('unmapped');
      table.text('resolved_by').nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolution_note').nullable();
      table.timestamp('last_replayed_at', { useTz: true }).nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'subject_mapping_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_subject_mappings',
    'marketplace_subject_mappings_family_check',
    `subject_family IN ('subscription_term', 'pool')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_subject_mappings',
    'marketplace_subject_mappings_pool_no_offer_check',
    `subject_family <> 'pool' OR supplier_offer_id IS NULL`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_subject_mappings',
    'marketplace_subject_mappings_status_check',
    `mapping_status IN ('mapped', 'unmapped', 'ambiguous', 'archived')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_subject_mappings',
    'marketplace_subject_mappings_target_check',
    `(mapping_status = 'mapped' AND (service_id IS NOT NULL OR supplier_offer_id IS NOT NULL)) OR (mapping_status IN ('unmapped', 'ambiguous') AND service_id IS NULL AND supplier_offer_id IS NULL) OR (mapping_status = 'archived')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_subject_mappings_identity_ux
     ON marketplace_subject_mappings (tenant, connection_id, external_identity_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_subject_mappings_service_idx
     ON marketplace_subject_mappings (tenant, subject_family, service_id)
     WHERE service_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_subject_mappings_offer_idx
     ON marketplace_subject_mappings (tenant, supplier_offer_id)
     WHERE supplier_offer_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_subject_mappings_status_idx
     ON marketplace_subject_mappings (tenant, subject_family, mapping_status)`
  );

  // ── 5. Unmapped & Ambiguous Mapping Review Queue (F012) ──────────────────
  if (!(await knex.schema.hasTable('marketplace_mapping_reviews'))) {
    await knex.schema.createTable('marketplace_mapping_reviews', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('review_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('subject_kind').notNullable();
      table.text('subject_key').notNullable();
      table.text('review_status').notNullable().defaultTo('unmapped');
      table.uuid('connection_id').nullable();
      table.uuid('external_identity_id').nullable();
      table.uuid('supplier_offer_id').nullable();
      table.uuid('account_mapping_id').nullable();
      table.uuid('subject_mapping_id').nullable();
      table.text('account_scope').nullable();
      table.text('provider_namespace').nullable();
      table.text('external_id').nullable();
      table.text('external_sku').nullable();
      table.text('display_name').nullable();
      table.text('reason_code').notNullable();
      table.text('reason_detail').notNullable();
      table.jsonb('candidate_ids').notNullable().defaultTo('[]');
      table.jsonb('candidates').notNullable().defaultTo('[]');
      table.jsonb('retained_evidence_refs').notNullable().defaultTo('[]');
      table.integer('occurrence_count').notNullable().defaultTo(1);
      table
        .timestamp('first_seen_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('last_seen_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.text('resolved_target_kind').nullable();
      table.uuid('resolved_target_id').nullable();
      table.text('resolved_by').nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolution_note').nullable();
      table.timestamp('last_replayed_at', { useTz: true }).nullable();
      table.integer('replay_count').notNullable().defaultTo(0);
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'review_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_mapping_reviews',
    'marketplace_mapping_reviews_subject_kind_check',
    `subject_kind IN ('offer', 'account', 'subscription_term', 'pool')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_mapping_reviews',
    'marketplace_mapping_reviews_status_check',
    `review_status IN ('unmapped', 'ambiguous', 'resolved', 'dismissed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_mapping_reviews',
    'marketplace_mapping_reviews_identity_conn_check',
    `external_identity_id IS NULL OR connection_id IS NOT NULL`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_mapping_reviews',
    'marketplace_mapping_reviews_counts_check',
    `occurrence_count >= 1 AND replay_count >= 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_mapping_reviews',
    'marketplace_mapping_reviews_resolved_target_kind_check',
    `resolved_target_kind IS NULL OR resolved_target_kind IN ('product', 'supplier_offer', 'client', 'shared_pool')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_mapping_reviews',
    'marketplace_mapping_reviews_resolved_provenance_check',
    `review_status <> 'resolved' OR (resolved_by IS NOT NULL AND length(btrim(resolved_by)) > 0 AND resolved_at IS NOT NULL)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_mapping_reviews_subject_ux
     ON marketplace_mapping_reviews (tenant, subject_kind, subject_key)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_mapping_reviews_status_kind_idx
     ON marketplace_mapping_reviews (tenant, review_status, subject_kind)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_mapping_reviews_connection_idx
     ON marketplace_mapping_reviews (tenant, connection_id)
     WHERE connection_id IS NOT NULL`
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

  // marketplace_supplier_offers FKs
  await fk(
    knex,
    'marketplace_supplier_offers',
    'vendor_fk',
    ['tenant', 'vendor_id'],
    'vendors',
    ['tenant', 'vendor_id']
  );
  await fk(
    knex,
    'marketplace_supplier_offers',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    'marketplace_supplier_offers',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_supplier_offers',
    'external_identity_fk',
    ['tenant', 'connection_id', 'external_identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );

  // marketplace_offer_costs FKs
  await fk(
    knex,
    'marketplace_offer_costs',
    'offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
  await fk(
    knex,
    'marketplace_offer_costs',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_offer_costs',
    'observation_fk',
    ['tenant', 'connection_id', 'observation_id'],
    'marketplace_observations',
    ['tenant', 'connection_id', 'observation_id']
  );
  await fk(
    knex,
    'marketplace_offer_costs',
    'superseded_by_fk',
    ['tenant', 'superseded_by_cost_entry_id'],
    'marketplace_offer_costs',
    ['tenant', 'cost_entry_id']
  );

  // marketplace_account_mappings FKs
  await fk(
    knex,
    'marketplace_account_mappings',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_account_mappings',
    'client_fk',
    ['tenant', 'client_id'],
    'clients',
    ['tenant', 'client_id']
  );
  await fk(
    knex,
    'marketplace_account_mappings',
    'vendor_fk',
    ['tenant', 'vendor_id'],
    'vendors',
    ['tenant', 'vendor_id']
  );

  // marketplace_subject_mappings FKs
  await fk(
    knex,
    'marketplace_subject_mappings',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_subject_mappings',
    'external_identity_fk',
    ['tenant', 'connection_id', 'external_identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );
  await fk(
    knex,
    'marketplace_subject_mappings',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    'marketplace_subject_mappings',
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );

  // marketplace_mapping_reviews FKs
  await fk(
    knex,
    'marketplace_mapping_reviews',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_mapping_reviews',
    'external_identity_fk',
    ['tenant', 'connection_id', 'external_identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );
  await fk(
    knex,
    'marketplace_mapping_reviews',
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
  await fk(
    knex,
    'marketplace_mapping_reviews',
    'account_mapping_fk',
    ['tenant', 'account_mapping_id'],
    'marketplace_account_mappings',
    ['tenant', 'account_mapping_id']
  );
  await fk(
    knex,
    'marketplace_mapping_reviews',
    'subject_mapping_fk',
    ['tenant', 'subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
};

exports.down = async function down(knex) {
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
