/**
 * Marketplace exact-scope coverage tracking, multi-page snapshot sweep state,
 * and temporal read indexing (plan pl-1c2265e9, slice S3, features F007, F008).
 *
 * Dark slice: additive, tenant-scoped EE tables only. No existing catalogue,
 * vendor, contract, or billing table is altered, and zero providers are
 * registered by default.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE constraint/index, and every composite FOREIGN KEY;
 *   - every new table is distributed by `tenant` colocated with `tenants`
 *     before composite foreign keys are added;
 *   - every child carries `(tenant, connection_id, ...)` composite FKs so
 *     PostgreSQL rejects cross-tenant and cross-connection links with SQLSTATE 23503;
 *   - no secret or credential value columns;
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
  'marketplace_scope_coverage',
  'marketplace_snapshot_cycle_seen',
];

const OBSERVATION_SCOPE_EFFECTIVE_INDEX = 'marketplace_observations_scope_effective_idx';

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
  // ── Per-Scope Durable Coverage & Completeness Health ─────────────────────
  if (!(await knex.schema.hasTable('marketplace_scope_coverage'))) {
    await knex.schema.createTable('marketplace_scope_coverage', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table.uuid('source_id').notNullable();
      table.text('account_scope').notNullable();
      table.text('provider_namespace').notNullable();
      table.text('stream_key').notNullable();
      table.text('feed_mode').notNullable();
      table.text('removal_semantics').notNullable();

      // Latest committed / attempted run state (may be partial, unknown, non-authoritative, or failed).
      table.uuid('latest_run_id').nullable();
      table.text('latest_run_status').nullable();
      table.timestamp('latest_committed_at', { useTz: true }).nullable();
      table.text('latest_feed_mode').nullable();
      table.text('latest_completeness').nullable();
      table.boolean('latest_authoritative').notNullable().defaultTo(false);
      table.timestamp('latest_window_start', { useTz: true }).nullable();
      table.timestamp('latest_window_end', { useTz: true }).nullable();
      table.jsonb('latest_coverage_scope').notNullable().defaultTo('{}');
      table.text('latest_failure_code').nullable();
      table.timestamp('latest_failure_at', { useTz: true }).nullable();

      // Last known complete authoritative coverage (never erased by partial/unknown/non-authoritative/failed runs).
      table.uuid('last_complete_run_id').nullable();
      table.timestamp('last_complete_at', { useTz: true }).nullable();
      table.text('last_complete_feed_mode').nullable();
      table.timestamp('last_complete_window_start', { useTz: true }).nullable();
      table.timestamp('last_complete_window_end', { useTz: true }).nullable();
      table.jsonb('last_complete_coverage_scope').notNullable().defaultTo('{}');

      // Active multi-page snapshot sweep tracking (survives crash & resume across pages).
      table.uuid('active_snapshot_cycle_id').nullable();
      table.timestamp('active_snapshot_started_at', { useTz: true }).nullable();
      table.boolean('active_snapshot_authoritative').notNullable().defaultTo(true);
      table.boolean('active_snapshot_has_unknown_completeness').notNullable().defaultTo(false);
      table.boolean('active_snapshot_has_row_rejections').notNullable().defaultTo(false);
      table.integer('active_snapshot_pages_committed').notNullable().defaultTo(0);

      // Audit counters for inferred absence-based removals.
      table.integer('last_inferred_removal_count').notNullable().defaultTo(0);
      table.timestamp('last_inferred_removal_at', { useTz: true }).nullable();

      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'source_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_feed_mode_check',
    `feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_removal_semantics_check',
    `removal_semantics IN ('complete_snapshot_absence', 'explicit_event', 'explicit_only')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_latest_run_status_check',
    `latest_run_status IS NULL OR latest_run_status IN ('running', 'completed', 'failed_retryable', 'failed_auth', 'failed_validation', 'failed_conflict', 'interrupted')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_latest_feed_mode_check',
    `latest_feed_mode IS NULL OR latest_feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_latest_completeness_check',
    `latest_completeness IS NULL OR latest_completeness IN ('complete', 'partial', 'unknown')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_last_complete_feed_mode_check',
    `last_complete_feed_mode IS NULL OR last_complete_feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_scope_coverage',
    'marketplace_scope_coverage_counters_check',
    'active_snapshot_pages_committed >= 0 AND last_inferred_removal_count >= 0'
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_scope_coverage_scope_idx
     ON marketplace_scope_coverage (tenant, connection_id, account_scope, provider_namespace, stream_key)`
  );

  // ── Durable Multi-Page Snapshot Sweep Seen Subjects ──────────────────────
  if (!(await knex.schema.hasTable('marketplace_snapshot_cycle_seen'))) {
    await knex.schema.createTable('marketplace_snapshot_cycle_seen', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table.uuid('source_id').notNullable();
      table.uuid('snapshot_cycle_id').notNullable();
      table.uuid('identity_id').notNullable();
      table.text('measure').notNullable();
      table.text('entity_family').notNullable();
      table.text('last_value_status').notNullable();
      table.timestamp('observed_at', { useTz: true }).notNullable();
      table.uuid('seen_in_run_id').notNullable();
      table.integer('seen_page_sequence').notNullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.primary([
        'tenant',
        'connection_id',
        'source_id',
        'snapshot_cycle_id',
        'identity_id',
        'measure',
      ]);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_snapshot_cycle_seen',
    'marketplace_snapshot_cycle_seen_family_check',
    `entity_family IN ('offer', 'subscription_term', 'pool', 'assignment', 'statement')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_snapshot_cycle_seen',
    'marketplace_snapshot_cycle_seen_status_check',
    `last_value_status IN ('present', 'explicit_zero', 'missing', 'unsupported', 'stale', 'removed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_snapshot_cycle_seen',
    'marketplace_snapshot_cycle_seen_page_seq_check',
    'seen_page_sequence >= 1'
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_snapshot_cycle_seen_cycle_idx
     ON marketplace_snapshot_cycle_seen (tenant, connection_id, source_id, snapshot_cycle_id)`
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

  // marketplace_scope_coverage FKs
  await fk(
    knex,
    'marketplace_scope_coverage',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_scope_coverage',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );

  // marketplace_snapshot_cycle_seen FKs
  await fk(
    knex,
    'marketplace_snapshot_cycle_seen',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_snapshot_cycle_seen',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );
  await fk(
    knex,
    'marketplace_snapshot_cycle_seen',
    'identity_fk',
    ['tenant', 'connection_id', 'identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );

  // ── Temporal Read Lookup Index on marketplace_observations ───────────────
  await knex.raw(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${OBSERVATION_SCOPE_EFFECTIVE_INDEX}
     ON marketplace_observations (tenant, connection_id, source_id, identity_id, measure, effective_at, observed_at)`
  );
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OBSERVATION_SCOPE_EFFECTIVE_INDEX}`);
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table and CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction block.
exports.config = { transaction: false };
