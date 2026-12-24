/**
 * Durable marketplace workflow occurrence ledger (plan pl-1c2265e9, slice S14,
 * features F029, F031).
 *
 * Designed so S15 (renewal-window scheduling) shares the exact same occurrence
 * ledger and delivery mechanism without schema rework, while S14 implements
 * only the issue-opened occurrence path (`occurrence_kind = 'issue_opened'`).
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of the PRIMARY KEY, every
 *     UNIQUE index, and every composite FOREIGN KEY;
 *   - distributed by `tenant` colocated with `tenants` before composite FKs;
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

const OCCURRENCES_TABLE = 'marketplace_workflow_occurrences';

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
  if (!(await knex.schema.hasTable(OCCURRENCES_TABLE))) {
    await knex.schema.createTable(OCCURRENCES_TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('occurrence_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));

      // Discriminator & workflow event identity (shared with S15 renewal windows).
      table.text('occurrence_kind').notNullable();
      table.text('event_type').notNullable();
      table.text('occurrence_key').notNullable();
      table.uuid('event_id').notNullable();

      // Issue-opened links (required when occurrence_kind = 'issue_opened').
      table.uuid('issue_id').nullable();
      table.uuid('history_id').nullable();
      table.integer('issue_sequence_number').nullable();
      table.text('transition_kind').nullable();

      // Shared attribution & record links for filtering and authorized lookups.
      table.text('provider_key').nullable();
      table.uuid('connection_id').nullable();
      table.uuid('source_id').nullable();
      table.uuid('client_id').nullable();
      table.uuid('binding_id').nullable();
      table.uuid('client_contract_id').nullable();
      table.uuid('contract_line_id').nullable();
      table.uuid('service_id').nullable();
      table.uuid('subject_mapping_id').nullable();
      table.uuid('supplier_offer_id').nullable();

      // S15-ready scheduling & invalidation metadata (unused in S14).
      table.timestamp('scheduled_for', { useTz: true }).nullable();
      table.timestamp('invalidated_at', { useTz: true }).nullable();
      table.text('invalidation_reason').nullable();

      // Immutable typed payload & authorized record reference snapshot.
      table.timestamp('occurred_at', { useTz: true }).notNullable();
      table.text('payload_schema_ref').notNullable();
      table.jsonb('payload_snapshot').notNullable().defaultTo('{}');
      table.jsonb('record_reference').notNullable().defaultTo('{}');

      // Delivery tracking for retry-safe post-commit dispatch.
      table.text('delivery_status').notNullable().defaultTo('pending');
      table.integer('delivery_attempts').notNullable().defaultTo(0);
      table.timestamp('last_attempt_at', { useTz: true }).nullable();
      table.timestamp('delivered_at', { useTz: true }).nullable();
      table.text('last_error').nullable();

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'occurrence_id']);
    });
  }

  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_occurrence_kind_check',
    `occurrence_kind IN ('issue_opened', 'renewal_window')`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_event_type_nonempty_check',
    `length(btrim(event_type)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_occurrence_key_nonempty_check',
    `length(btrim(occurrence_key)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_payload_schema_ref_nonempty_check',
    `length(btrim(payload_schema_ref)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_provider_key_nonempty_check',
    `provider_key IS NULL OR length(btrim(provider_key)) > 0`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_source_requires_connection_check',
    `source_id IS NULL OR connection_id IS NOT NULL`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_issue_opened_links_check',
    `(
      occurrence_kind <> 'issue_opened'
      OR (
        issue_id IS NOT NULL
        AND history_id IS NOT NULL
        AND issue_sequence_number IS NOT NULL
        AND issue_sequence_number >= 1
        AND transition_kind IN ('opened', 'reopened')
      )
    )`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_delivery_status_check',
    `delivery_status IN ('pending', 'delivered', 'failed', 'invalidated')`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_delivery_attempts_check',
    `delivery_attempts >= 0`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_delivered_at_invariant_check',
    `(
      (delivery_status = 'delivered' AND delivered_at IS NOT NULL)
      OR (delivery_status <> 'delivered' AND delivered_at IS NULL)
    )`
  );
  await ensureCheckConstraint(
    knex,
    OCCURRENCES_TABLE,
    'mwo_invalidated_at_invariant_check',
    `(
      (delivery_status = 'invalidated' AND invalidated_at IS NOT NULL)
      OR (delivery_status <> 'invalidated' AND invalidated_at IS NULL)
    )`
  );

  // Tenant-inclusive uniqueness preventing duplicate occurrences or event IDs on retry.
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_workflow_occurrences_key_ux
     ON ${OCCURRENCES_TABLE} (tenant, occurrence_key)`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_workflow_occurrences_event_id_ux
     ON ${OCCURRENCES_TABLE} (tenant, event_id)`
  );

  // Lookup indexes for post-commit dispatch, retry scans, and issue/client queries.
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_workflow_occurrences_delivery_idx
     ON ${OCCURRENCES_TABLE} (tenant, delivery_status, occurred_at)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_workflow_occurrences_issue_idx
     ON ${OCCURRENCES_TABLE} (tenant, issue_id, occurred_at)
     WHERE issue_id IS NOT NULL`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_workflow_occurrences_client_idx
     ON ${OCCURRENCES_TABLE} (tenant, client_id, occurred_at)
     WHERE client_id IS NOT NULL`
  );

  // Distribute colocated with `tenants` BEFORE adding composite FKs.
  await ensureTenantDistribution(knex, OCCURRENCES_TABLE);

  await ensureCompositeFk(knex, {
    table: OCCURRENCES_TABLE,
    constraint: `${OCCURRENCES_TABLE}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'issue_fk',
    ['tenant', 'issue_id'],
    'marketplace_reconciliation_issues',
    ['tenant', 'issue_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'history_fk',
    ['tenant', 'history_id'],
    'marketplace_reconciliation_issue_history',
    ['tenant', 'history_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'client_fk',
    ['tenant', 'client_id'],
    'clients',
    ['tenant', 'client_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'binding_fk',
    ['tenant', 'binding_id'],
    'marketplace_contract_item_bindings',
    ['tenant', 'binding_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'client_contract_fk',
    ['tenant', 'client_contract_id'],
    'client_contracts',
    ['tenant', 'client_contract_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'contract_line_fk',
    ['tenant', 'contract_line_id'],
    'contract_lines',
    ['tenant', 'contract_line_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'subject_mapping_fk',
    ['tenant', 'subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    OCCURRENCES_TABLE,
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(OCCURRENCES_TABLE);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
