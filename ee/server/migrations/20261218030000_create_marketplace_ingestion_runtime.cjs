/**
 * Marketplace ingestion runtime persistence & observation deduplication
 * (plan pl-1c2265e9, slice S2, features F005, F006).
 *
 * Dark slice: additive, tenant-scoped EE runtime tables for per-stream
 * compare-and-set (CAS) checkpoints, run history, page staging, and row-level
 * rejections, plus tenant-first partial unique deduplication indexes on
 * `marketplace_observations`.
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
  'marketplace_stream_checkpoints',
  'marketplace_ingestion_runs',
  'marketplace_ingestion_staged_pages',
  'marketplace_ingestion_row_rejections',
];

const OBSERVATION_DEDUPE_REVISION_INDEX = 'marketplace_observations_dedupe_revision_ux';
const OBSERVATION_DEDUPE_FINGERPRINT_INDEX = 'marketplace_observations_dedupe_fingerprint_ux';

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
  // ── Per-Stream Checkpoints & CAS Lease State ─────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_stream_checkpoints'))) {
    await knex.schema.createTable('marketplace_stream_checkpoints', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table.uuid('source_id').notNullable();
      table.text('checkpoint').nullable();
      table.bigInteger('checkpoint_version').notNullable().defaultTo(0);
      // Lease ownership for single-writer coordination and crash detection.
      table.uuid('active_run_id').nullable();
      table.text('lease_owner').nullable();
      table.timestamp('lease_acquired_at', { useTz: true }).nullable();
      table.timestamp('lease_heartbeat_at', { useTz: true }).nullable();
      table.timestamp('lease_expires_at', { useTz: true }).nullable();
      // Last committed stream progress and coverage metadata.
      table.uuid('last_run_id').nullable();
      table.timestamp('last_committed_at', { useTz: true }).nullable();
      table.text('last_feed_mode').nullable();
      table.text('last_completeness').nullable();
      table.jsonb('last_coverage_scope').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'source_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_stream_checkpoints',
    'marketplace_stream_checkpoints_version_check',
    'checkpoint_version >= 0'
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_stream_checkpoints',
    'marketplace_stream_checkpoints_feed_mode_check',
    `last_feed_mode IS NULL OR last_feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_stream_checkpoints',
    'marketplace_stream_checkpoints_completeness_check',
    `last_completeness IS NULL OR last_completeness IN ('complete', 'partial', 'unknown')`
  );

  // ── Ingestion Run History ────────────────────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_ingestion_runs'))) {
    await knex.schema.createTable('marketplace_ingestion_runs', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('run_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('source_id').notNullable();
      table.text('job_id').nullable();
      table.text('worker_id').notNullable();
      table.text('status').notNullable().defaultTo('running');
      table.text('feed_mode').notNullable();
      table.text('starting_checkpoint').nullable();
      table.bigInteger('starting_checkpoint_version').notNullable().defaultTo(0);
      table.text('committed_checkpoint').nullable();
      table.bigInteger('committed_checkpoint_version').nullable();
      table.integer('pages_processed').notNullable().defaultTo(0);
      table.integer('records_accepted').notNullable().defaultTo(0);
      table.integer('records_deduplicated').notNullable().defaultTo(0);
      table.integer('records_rejected').notNullable().defaultTo(0);
      table.integer('attempt_count').notNullable().defaultTo(1);
      table.text('failure_code').nullable();
      table.text('failure_message').nullable();
      table.uuid('superseded_by_run_id').nullable();
      table
        .timestamp('started_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('heartbeat_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('completed_at', { useTz: true }).nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'run_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_runs',
    'marketplace_ingestion_runs_status_check',
    `status IN ('running', 'completed', 'failed_retryable', 'failed_auth', 'failed_validation', 'failed_conflict', 'interrupted')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_runs',
    'marketplace_ingestion_runs_feed_mode_check',
    `feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_runs',
    'marketplace_ingestion_runs_counters_check',
    'pages_processed >= 0 AND records_accepted >= 0 AND records_deduplicated >= 0 AND records_rejected >= 0 AND attempt_count >= 1'
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_ingestion_runs_source_started_idx
     ON marketplace_ingestion_runs (tenant, connection_id, source_id, started_at)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_ingestion_runs_source_status_idx
     ON marketplace_ingestion_runs (tenant, connection_id, source_id, status)`
  );

  // ── Staged Pages ─────────────────────────────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_ingestion_staged_pages'))) {
    await knex.schema.createTable('marketplace_ingestion_staged_pages', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('staged_page_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('source_id').notNullable();
      table.uuid('run_id').notNullable();
      table.integer('page_sequence').notNullable();
      table.text('requested_checkpoint').nullable();
      table.bigInteger('expected_checkpoint_version').notNullable();
      table.text('next_checkpoint').nullable();
      table.text('feed_mode').notNullable();
      table.text('completeness').notNullable();
      table.jsonb('coverage_scope').notNullable().defaultTo('{}');
      table.integer('record_count').notNullable().defaultTo(0);
      table.integer('accepted_count').notNullable().defaultTo(0);
      table.integer('deduplicated_count').notNullable().defaultTo(0);
      table.integer('rejected_count').notNullable().defaultTo(0);
      table.text('status').notNullable().defaultTo('staged');
      table.text('abort_reason').nullable();
      table
        .timestamp('staged_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('committed_at', { useTz: true }).nullable();
      table.timestamp('aborted_at', { useTz: true }).nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'staged_page_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_staged_pages',
    'marketplace_ingestion_staged_pages_seq_check',
    'page_sequence >= 1 AND expected_checkpoint_version >= 0'
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_staged_pages',
    'marketplace_ingestion_staged_pages_feed_mode_check',
    `feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_staged_pages',
    'marketplace_ingestion_staged_pages_completeness_check',
    `completeness IN ('complete', 'partial', 'unknown')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_staged_pages',
    'marketplace_ingestion_staged_pages_status_check',
    `status IN ('staged', 'committed', 'aborted')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_ingestion_staged_pages_run_seq_ux
     ON marketplace_ingestion_staged_pages (tenant, connection_id, run_id, page_sequence)`
  );

  // ── Durable Row-Level Rejections ─────────────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_ingestion_row_rejections'))) {
    await knex.schema.createTable('marketplace_ingestion_row_rejections', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('rejection_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('source_id').notNullable();
      table.uuid('run_id').notNullable();
      table.uuid('staged_page_id').nullable();
      table.text('source_evidence_ref').notNullable();
      table.text('external_id').nullable();
      table.text('entity_family').nullable();
      table.text('reason').notNullable();
      table.text('field').nullable();
      table.jsonb('details').notNullable().defaultTo('{}');
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.primary(['tenant', 'connection_id', 'rejection_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_ingestion_row_rejections',
    'marketplace_ingestion_row_rejections_family_check',
    `entity_family IS NULL OR entity_family IN ('offer', 'subscription_term', 'pool', 'assignment', 'statement')`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_ingestion_row_rejections_run_idx
     ON marketplace_ingestion_row_rejections (tenant, connection_id, run_id, created_at)`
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

  // marketplace_stream_checkpoints FKs
  await fk(
    knex,
    'marketplace_stream_checkpoints',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_stream_checkpoints',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );

  // marketplace_ingestion_runs FKs
  await fk(
    knex,
    'marketplace_ingestion_runs',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_ingestion_runs',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );

  // marketplace_ingestion_staged_pages FKs
  await fk(
    knex,
    'marketplace_ingestion_staged_pages',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_ingestion_staged_pages',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );
  await fk(
    knex,
    'marketplace_ingestion_staged_pages',
    'run_fk',
    ['tenant', 'connection_id', 'run_id'],
    'marketplace_ingestion_runs',
    ['tenant', 'connection_id', 'run_id']
  );

  // marketplace_ingestion_row_rejections FKs
  await fk(
    knex,
    'marketplace_ingestion_row_rejections',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_ingestion_row_rejections',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );
  await fk(
    knex,
    'marketplace_ingestion_row_rejections',
    'run_fk',
    ['tenant', 'connection_id', 'run_id'],
    'marketplace_ingestion_runs',
    ['tenant', 'connection_id', 'run_id']
  );
  await fk(
    knex,
    'marketplace_ingestion_row_rejections',
    'staged_page_fk',
    ['tenant', 'connection_id', 'staged_page_id'],
    'marketplace_ingestion_staged_pages',
    ['tenant', 'connection_id', 'staged_page_id']
  );

  // ── Structural Deduplication Indexes on marketplace_observations ─────────
  // Clean up any stale Citus coordinator local heap rows before adding unique indexes.
  const citusCheck = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS has_citus"
  );
  if (citusCheck.rows?.[0]?.has_citus) {
    const distCheck = await knex.raw(
      "SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'public.marketplace_observations'::regclass"
    );
    if ((distCheck.rows?.length ?? 0) > 0) {
      await knex.raw(
        "SELECT truncate_local_data_after_distributing_table('public.marketplace_observations')"
      );
    }
  }

  // Deduplicate by stable source identity + source_revision when revision is present,
  // or by stable source identity + canonical content_fingerprint when revision is null.
  await knex.raw(
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${OBSERVATION_DEDUPE_REVISION_INDEX}
     ON marketplace_observations (tenant, connection_id, source_id, identity_id, measure, source_revision)
     WHERE source_revision IS NOT NULL`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${OBSERVATION_DEDUPE_FINGERPRINT_INDEX}
     ON marketplace_observations (tenant, connection_id, source_id, identity_id, measure, content_fingerprint)
     WHERE source_revision IS NULL`
  );
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OBSERVATION_DEDUPE_FINGERPRINT_INDEX}`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OBSERVATION_DEDUPE_REVISION_INDEX}`);
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table and CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction block.
exports.config = { transaction: false };
