/**
 * Marketplace shared-pool funding links and effective-dated client allocation shares
 * (plan pl-1c2265e9, slice S5, features F013, F014).
 *
 * Dark slice: additive, tenant-scoped EE tables only. Does NOT alter any S1 or S4
 * marketplace tables, `service_catalog`, `clients`, `contracts`, or billing tables.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE index/constraint, and every composite FOREIGN KEY;
 *   - every table is distributed by `tenant` colocated with `tenants` before
 *     composite foreign keys are added;
 *   - composite FKs `(tenant, ...)` and `(tenant, connection_id, ...)` reject
 *     cross-tenant and cross-connection links with PostgreSQL SQLSTATE 23503;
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

// Creation order == dependency order; `down` drops in reverse order.
const CREATION_ORDER = [
  'marketplace_pool_funding_links',
  'marketplace_pool_allocation_shares',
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
  // ── 1. Pool Funding Links (F014) ─────────────────────────────────────────
  // Links one or more mapped procurement `subscription_term` subject mappings
  // to a single mapped consumption `pool` subject mapping sharing the same
  // canonical `service_catalog` product and compatible unit of measure.
  if (!(await knex.schema.hasTable('marketplace_pool_funding_links'))) {
    await knex.schema.createTable('marketplace_pool_funding_links', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('funding_link_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('pool_subject_mapping_id').notNullable();
      table.uuid('subscription_subject_mapping_id').notNullable();
      table.uuid('service_id').notNullable();
      table.text('unit_of_measure').nullable();
      table.text('status').notNullable().defaultTo('active');
      // Half-open funding effectiveness window [effective_start, effective_end).
      table
        .timestamp('effective_start', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('linked_by').nullable();
      table
        .timestamp('linked_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.text('unlinked_by').nullable();
      table.timestamp('unlinked_at', { useTz: true }).nullable();
      table.text('link_note').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'funding_link_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_funding_links',
    'marketplace_pool_funding_links_distinct_subjects_check',
    `pool_subject_mapping_id <> subscription_subject_mapping_id`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_funding_links',
    'marketplace_pool_funding_links_status_check',
    `status IN ('active', 'inactive')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_funding_links',
    'marketplace_pool_funding_links_interval_check',
    `effective_end IS NULL OR effective_end > effective_start`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pool_funding_links_pair_ux
     ON marketplace_pool_funding_links (tenant, pool_subject_mapping_id, subscription_subject_mapping_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pool_funding_links_pool_idx
     ON marketplace_pool_funding_links (tenant, pool_subject_mapping_id, status)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pool_funding_links_sub_idx
     ON marketplace_pool_funding_links (tenant, subscription_subject_mapping_id, status)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pool_funding_links_service_idx
     ON marketplace_pool_funding_links (tenant, service_id)`
  );

  // ── 2. Effective-Dated Pool Allocation Shares (F013) ─────────────────────
  // Persists effective-dated allocation outcomes (`unique`, `unallocated`,
  // `conflicting`) for stable allocation subjects within a consumption pool.
  // Half-open [effective_start, effective_end) intervals enforce exact
  // transfer boundaries with zero gap and zero double-attribution.
  if (!(await knex.schema.hasTable('marketplace_pool_allocation_shares'))) {
    await knex.schema.createTable('marketplace_pool_allocation_shares', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('allocation_share_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('pool_subject_mapping_id').notNullable();
      table.text('allocation_subject_key').notNullable();
      table.text('assignee_external_id').nullable();
      // Optional S1 evidence provenance links (tenant + connection scoped).
      table.uuid('connection_id').nullable();
      table.uuid('assignment_identity_id').nullable();
      table.uuid('source_observation_id').nullable();
      // Explicit allocation outcome state.
      table.text('allocation_status').notNullable();
      table.uuid('client_id').nullable();
      table.jsonb('candidate_client_ids').notNullable().defaultTo('[]');
      table.boolean('is_held').notNullable().defaultTo(false);
      // Exact numeric precision matching S1/S4 (`numeric(20, 6)`).
      table.specificType('quantity', 'numeric(20, 6)').notNullable();
      table.text('unit').notNullable();
      // Dual-time semantics: half-open [effective_start, effective_end) + basis + observed_at.
      table.timestamp('effective_start', { useTz: true }).notNullable();
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('effective_date_basis').notNullable();
      table.timestamp('observed_at', { useTz: true }).notNullable();
      // Resolver confidence & partition provenance.
      table.specificType('confidence_score', 'numeric(5, 4)').nullable();
      table.text('confidence_level').nullable();
      table.text('resolver_key').notNullable();
      table.text('partition_rule_ref').nullable();
      table.text('reason_code').nullable();
      table.text('reason_detail').nullable();
      table.text('source_evidence_ref').nullable();
      // Explicit operator conflict-resolution provenance.
      table.text('resolved_by').nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolution_note').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'allocation_share_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_subject_key_check',
    `length(btrim(allocation_subject_key)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_unit_check',
    `length(btrim(unit)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_status_check',
    `allocation_status IN ('unique', 'unallocated', 'conflicting')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_status_client_check',
    `(allocation_status = 'unique' AND client_id IS NOT NULL) OR (allocation_status IN ('unallocated', 'conflicting') AND client_id IS NULL)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_held_check',
    `(allocation_status = 'conflicting' AND is_held = true) OR (allocation_status <> 'conflicting' AND is_held = false)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_candidates_check',
    `jsonb_typeof(candidate_client_ids) = 'array' AND ((allocation_status = 'conflicting' AND jsonb_array_length(candidate_client_ids) >= 2) OR (allocation_status = 'unallocated' AND jsonb_array_length(candidate_client_ids) = 0) OR (allocation_status = 'unique'))`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_quantity_check',
    `quantity >= 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_interval_check',
    `effective_end IS NULL OR effective_end > effective_start`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_basis_check',
    `effective_date_basis IN ('source_effective', 'first_observed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_confidence_score_check',
    `confidence_score IS NULL OR (confidence_score >= 0 AND confidence_score <= 1)`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_confidence_level_check',
    `confidence_level IS NULL OR confidence_level IN ('high', 'medium', 'low', 'manual')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_resolver_key_check',
    `length(btrim(resolver_key)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_identity_conn_check',
    `assignment_identity_id IS NULL OR connection_id IS NOT NULL`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_pool_allocation_shares',
    'marketplace_pool_allocation_shares_observation_conn_check',
    `source_observation_id IS NULL OR connection_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pool_allocation_shares_subject_start_ux
     ON marketplace_pool_allocation_shares (tenant, pool_subject_mapping_id, allocation_subject_key, effective_start)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_pool_allocation_shares_open_ux
     ON marketplace_pool_allocation_shares (tenant, pool_subject_mapping_id, allocation_subject_key)
     WHERE effective_end IS NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pool_allocation_shares_pool_interval_idx
     ON marketplace_pool_allocation_shares (tenant, pool_subject_mapping_id, effective_start, effective_end)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pool_allocation_shares_client_idx
     ON marketplace_pool_allocation_shares (tenant, client_id, effective_start)
     WHERE client_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_pool_allocation_shares_status_idx
     ON marketplace_pool_allocation_shares (tenant, pool_subject_mapping_id, allocation_status)`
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

  // marketplace_pool_funding_links FKs
  await fk(
    knex,
    'marketplace_pool_funding_links',
    'pool_subject_mapping_fk',
    ['tenant', 'pool_subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    'marketplace_pool_funding_links',
    'subscription_subject_mapping_fk',
    ['tenant', 'subscription_subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    'marketplace_pool_funding_links',
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );

  // marketplace_pool_allocation_shares FKs
  await fk(
    knex,
    'marketplace_pool_allocation_shares',
    'pool_subject_mapping_fk',
    ['tenant', 'pool_subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    'marketplace_pool_allocation_shares',
    'client_fk',
    ['tenant', 'client_id'],
    'clients',
    ['tenant', 'client_id']
  );
  await fk(
    knex,
    'marketplace_pool_allocation_shares',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_pool_allocation_shares',
    'assignment_identity_fk',
    ['tenant', 'connection_id', 'assignment_identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );
  await fk(
    knex,
    'marketplace_pool_allocation_shares',
    'source_observation_fk',
    ['tenant', 'connection_id', 'source_observation_id'],
    'marketplace_observations',
    ['tenant', 'connection_id', 'observation_id']
  );
};

exports.down = async function down(knex) {
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
