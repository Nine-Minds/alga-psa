/**
 * Marketplace subscription renewal-window scheduling rules and occurrence linkage
 * (plan pl-1c2265e9, slice S15, features F030, F031).
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Additive changes only:
 *   1. Creates `marketplace_renewal_window_rules` (tenant-scoped lead-window
 *      configuration with scope coherence, business timezone override, and
 *      partial unique indexes preventing duplicate active rules).
 *   2. Extends `marketplace_workflow_occurrences` (from S14) with nullable
 *      `external_identity_id`, `renewal_window_rule_id`, and `term_fingerprint`
 *      columns, composite FKs, NOT VALID -> VALIDATE CHECK constraints, and
 *      concurrent lookup indexes for due-window scans and invalidation.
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

const RULES_TABLE = 'marketplace_renewal_window_rules';
const OCCURRENCES_TABLE = 'marketplace_workflow_occurrences';

const OCCURRENCES_RENEWAL_DUE_INDEX =
  'marketplace_workflow_occurrences_renewal_due_idx';
const OCCURRENCES_IDENTITY_KIND_INDEX =
  'marketplace_workflow_occurrences_identity_kind_idx';

async function fk(knex, table, suffix, columns, referencedTable, referencedColumns) {
  await ensureCompositeFk(knex, {
    table,
    constraint: `${table}_${suffix}`,
    columns,
    referencedTable,
    referencedColumns,
  });
}

async function ensureNewTableCheckConstraint(knex, table, constraintName, expression) {
  if (!(await hasConstraint(knex, table, constraintName))) {
    await knex.raw(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${expression})`
    );
  }
}

async function ensureExistingTableCheckConstraint(knex, table, constraintName, expression) {
  await knex.raw(
    `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${constraintName}`
  );
  await knex.raw(
    `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${expression}) NOT VALID`
  );
}

exports.up = async function up(knex) {
  // ── 1. Renewal-Window Scheduling Rules ──────────────────────────────────
  if (!(await knex.schema.hasTable(RULES_TABLE))) {
    await knex.schema.createTable(RULES_TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('rule_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));

      table.text('scope_kind').notNullable();
      table.uuid('connection_id').nullable();
      table.uuid('supplier_offer_id').nullable();
      table.uuid('service_id').nullable();
      table.uuid('subject_mapping_id').nullable();
      table.uuid('external_identity_id').nullable();

      table.integer('lead_days').notNullable();
      table.text('business_timezone').nullable();
      table.text('local_trigger_time').notNullable().defaultTo('00:00');
      table.text('status').notNullable().defaultTo('active');

      table.text('name').nullable();
      table.text('description').nullable();
      table.jsonb('metadata').notNullable().defaultTo('{}');

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.primary(['tenant', 'rule_id']);
    });
  }

  await ensureNewTableCheckConstraint(
    knex,
    RULES_TABLE,
    'mrwr_scope_kind_check',
    `scope_kind IN ('tenant', 'connection', 'supplier_offer', 'service', 'subject_mapping', 'subscription')`
  );
  await ensureNewTableCheckConstraint(
    knex,
    RULES_TABLE,
    'mrwr_scope_coherence_check',
    `(
      (scope_kind = 'tenant'
        AND connection_id IS NULL
        AND supplier_offer_id IS NULL
        AND service_id IS NULL
        AND subject_mapping_id IS NULL
        AND external_identity_id IS NULL)
      OR (scope_kind = 'connection'
        AND connection_id IS NOT NULL
        AND supplier_offer_id IS NULL
        AND service_id IS NULL
        AND subject_mapping_id IS NULL
        AND external_identity_id IS NULL)
      OR (scope_kind = 'supplier_offer'
        AND connection_id IS NULL
        AND supplier_offer_id IS NOT NULL
        AND service_id IS NULL
        AND subject_mapping_id IS NULL
        AND external_identity_id IS NULL)
      OR (scope_kind = 'service'
        AND connection_id IS NULL
        AND supplier_offer_id IS NULL
        AND service_id IS NOT NULL
        AND subject_mapping_id IS NULL
        AND external_identity_id IS NULL)
      OR (scope_kind = 'subject_mapping'
        AND connection_id IS NULL
        AND supplier_offer_id IS NULL
        AND service_id IS NULL
        AND subject_mapping_id IS NOT NULL
        AND external_identity_id IS NULL)
      OR (scope_kind = 'subscription'
        AND connection_id IS NOT NULL
        AND supplier_offer_id IS NULL
        AND service_id IS NULL
        AND subject_mapping_id IS NULL
        AND external_identity_id IS NOT NULL)
    )`
  );
  await ensureNewTableCheckConstraint(
    knex,
    RULES_TABLE,
    'mrwr_lead_days_check',
    `lead_days >= 0 AND lead_days <= 3650`
  );
  await ensureNewTableCheckConstraint(
    knex,
    RULES_TABLE,
    'mrwr_business_timezone_check',
    `business_timezone IS NULL OR length(btrim(business_timezone)) > 0`
  );
  await ensureNewTableCheckConstraint(
    knex,
    RULES_TABLE,
    'mrwr_local_trigger_time_check',
    `local_trigger_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`
  );
  await ensureNewTableCheckConstraint(
    knex,
    RULES_TABLE,
    'mrwr_status_check',
    `status IN ('active', 'disabled', 'archived')`
  );

  // Partial unique indexes per scope kind preventing duplicate active rules for the exact same target + lead_days.
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS mrwr_active_tenant_ux
     ON ${RULES_TABLE} (tenant, lead_days)
     WHERE status = 'active' AND scope_kind = 'tenant'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS mrwr_active_connection_ux
     ON ${RULES_TABLE} (tenant, connection_id, lead_days)
     WHERE status = 'active' AND scope_kind = 'connection'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS mrwr_active_supplier_offer_ux
     ON ${RULES_TABLE} (tenant, supplier_offer_id, lead_days)
     WHERE status = 'active' AND scope_kind = 'supplier_offer'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS mrwr_active_service_ux
     ON ${RULES_TABLE} (tenant, service_id, lead_days)
     WHERE status = 'active' AND scope_kind = 'service'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS mrwr_active_subject_mapping_ux
     ON ${RULES_TABLE} (tenant, subject_mapping_id, lead_days)
     WHERE status = 'active' AND scope_kind = 'subject_mapping'`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS mrwr_active_subscription_ux
     ON ${RULES_TABLE} (tenant, connection_id, external_identity_id, lead_days)
     WHERE status = 'active' AND scope_kind = 'subscription'`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS mrwr_tenant_status_idx
     ON ${RULES_TABLE} (tenant, status, scope_kind)`
  );

  // Distribute colocated with `tenants` BEFORE adding composite FKs.
  await ensureTenantDistribution(knex, RULES_TABLE);

  await ensureCompositeFk(knex, {
    table: RULES_TABLE,
    constraint: `${RULES_TABLE}_tenant_foreign`,
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
  });
  await fk(
    knex,
    RULES_TABLE,
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    RULES_TABLE,
    'supplier_offer_fk',
    ['tenant', 'supplier_offer_id'],
    'marketplace_supplier_offers',
    ['tenant', 'supplier_offer_id']
  );
  await fk(
    knex,
    RULES_TABLE,
    'service_fk',
    ['tenant', 'service_id'],
    'service_catalog',
    ['tenant', 'service_id']
  );
  await fk(
    knex,
    RULES_TABLE,
    'subject_mapping_fk',
    ['tenant', 'subject_mapping_id'],
    'marketplace_subject_mappings',
    ['tenant', 'subject_mapping_id']
  );
  await fk(
    knex,
    RULES_TABLE,
    'external_identity_fk',
    ['tenant', 'connection_id', 'external_identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );

  // ── 2. Additive Renewal-Window Linkage on marketplace_workflow_occurrences ─
  if (await knex.schema.hasTable(OCCURRENCES_TABLE)) {
    const hasExternalIdentityId = await knex.schema.hasColumn(
      OCCURRENCES_TABLE,
      'external_identity_id'
    );
    if (!hasExternalIdentityId) {
      await knex.schema.alterTable(OCCURRENCES_TABLE, (table) => {
        table.uuid('external_identity_id').nullable();
      });
    }

    const hasRenewalWindowRuleId = await knex.schema.hasColumn(
      OCCURRENCES_TABLE,
      'renewal_window_rule_id'
    );
    if (!hasRenewalWindowRuleId) {
      await knex.schema.alterTable(OCCURRENCES_TABLE, (table) => {
        table.uuid('renewal_window_rule_id').nullable();
      });
    }

    const hasTermFingerprint = await knex.schema.hasColumn(
      OCCURRENCES_TABLE,
      'term_fingerprint'
    );
    if (!hasTermFingerprint) {
      await knex.schema.alterTable(OCCURRENCES_TABLE, (table) => {
        table.text('term_fingerprint').nullable();
      });
    }

    await ensureExistingTableCheckConstraint(
      knex,
      OCCURRENCES_TABLE,
      'mwo_external_identity_requires_connection_check',
      `external_identity_id IS NULL OR connection_id IS NOT NULL`
    );
    await ensureExistingTableCheckConstraint(
      knex,
      OCCURRENCES_TABLE,
      'mwo_term_fingerprint_nonempty_check',
      `term_fingerprint IS NULL OR length(btrim(term_fingerprint)) > 0`
    );
    await ensureExistingTableCheckConstraint(
      knex,
      OCCURRENCES_TABLE,
      'mwo_renewal_window_links_check',
      `(
        occurrence_kind <> 'renewal_window'
        OR (
          external_identity_id IS NOT NULL
          AND connection_id IS NOT NULL
          AND renewal_window_rule_id IS NOT NULL
          AND scheduled_for IS NOT NULL
          AND term_fingerprint IS NOT NULL
        )
      )`
    );

    await fk(
      knex,
      OCCURRENCES_TABLE,
      'external_identity_fk',
      ['tenant', 'connection_id', 'external_identity_id'],
      'marketplace_external_identities',
      ['tenant', 'connection_id', 'identity_id']
    );
    await fk(
      knex,
      OCCURRENCES_TABLE,
      'renewal_window_rule_fk',
      ['tenant', 'renewal_window_rule_id'],
      RULES_TABLE,
      ['tenant', 'rule_id']
    );

    await knex.raw(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${OCCURRENCES_RENEWAL_DUE_INDEX}
       ON ${OCCURRENCES_TABLE} (tenant, occurrence_kind, delivery_status, scheduled_for)`
    );
    await knex.raw(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${OCCURRENCES_IDENTITY_KIND_INDEX}
       ON ${OCCURRENCES_TABLE} (tenant, connection_id, external_identity_id, occurrence_kind)
       WHERE external_identity_id IS NOT NULL`
    );
  }
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OCCURRENCES_IDENTITY_KIND_INDEX}`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OCCURRENCES_RENEWAL_DUE_INDEX}`);

  if (await knex.schema.hasTable(OCCURRENCES_TABLE)) {
    // Remove renewal_window occurrence rows introduced by this slice so a
    // subsequent up() + VALIDATE CONSTRAINT roundtrip never sees orphaned
    // renewal_window rows with NULL linkage columns.
    await knex(OCCURRENCES_TABLE).where({ occurrence_kind: 'renewal_window' }).del();

    const constraintsToDrop = [
      'mwo_renewal_window_links_check',
      'mwo_term_fingerprint_nonempty_check',
      'mwo_external_identity_requires_connection_check',
      `${OCCURRENCES_TABLE}_renewal_window_rule_fk`,
      `${OCCURRENCES_TABLE}_external_identity_fk`,
    ];
    for (const constraintName of constraintsToDrop) {
      await knex.raw(
        `ALTER TABLE ${OCCURRENCES_TABLE} DROP CONSTRAINT IF EXISTS ${constraintName}`
      );
    }

    for (const col of ['term_fingerprint', 'renewal_window_rule_id', 'external_identity_id']) {
      if (await knex.schema.hasColumn(OCCURRENCES_TABLE, col)) {
        await knex.schema.alterTable(OCCURRENCES_TABLE, (table) => {
          table.dropColumn(col);
        });
      }
    }
  }

  await knex.schema.dropTableIfExists(RULES_TABLE);
};

// create_distributed_table and CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction block.
exports.config = { transaction: false };
