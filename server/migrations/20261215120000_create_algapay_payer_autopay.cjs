/**
 * AlgaPay payer saved-method, profile-scoped autopay authorization, and above-cap
 * invoice approval persistence (plan pl-9b55ce36, slice S13, feature F009).
 *
 * Placement: CE (`server/migrations`) because AlgaPay is shared by Essentials (CE)
 * and Pro (EE).
 *
 * Key design:
 *   - Citus-safe (`transaction: false`, `ensureTenantDistribution`, composite PKs
 *     starting with `tenant` and `(tenant, connection_id, ...)` for connection children).
 *   - Zero credential/secret columns (no card numbers, CVV, bank account/routing numbers,
 *     or processor tokens). Stores opaque references and masked display labels only.
 *   - No ON DELETE CASCADE / SET NULL and no triggers.
 *   - Retry-safe `hasTable` / `hasConstraint` / `IF NOT EXISTS` guards.
 */

const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require('./utils/citusDistribution.cjs');

const CREATION_ORDER = [
  'algapay_billing_profile_authorizations',
  'algapay_invoice_cap_approvals',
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

exports.up = async function up(knex) {
  // ── Profile-scoped AlgaPay payer authorization & autopay policy ──────────
  if (!(await knex.schema.hasTable('algapay_billing_profile_authorizations'))) {
    await knex.schema.createTable('algapay_billing_profile_authorizations', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table.uuid('billing_profile_id').notNullable();
      table.uuid('client_id').notNullable();
      // Opaque AlgaPay references and masked display metadata only — never raw credentials.
      table.text('customer_reference').notNullable();
      table.text('authorization_reference').nullable();
      table.text('method').nullable();
      table.text('masked_label').nullable();
      table.text('consent_status').notNullable().defaultTo('pending');
      table.bigInteger('max_amount_minor').nullable();
      table.text('currency_code').nullable();
      table.text('schedule_timing').notNullable().defaultTo('due_date');
      table.integer('advance_notice_days').notNullable().defaultTo(3);
      table.timestamp('next_attempt_at', { useTz: true }).nullable();
      table.timestamp('authorized_at', { useTz: true }).nullable();
      table.timestamp('revoked_at', { useTz: true }).nullable();
      table.text('revoked_reason').nullable();
      table.uuid('revoked_by_user_id').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'billing_profile_id']);
    });
  }

  if (
    !(await hasConstraint(
      knex,
      'algapay_billing_profile_authorizations',
      'algapay_profile_authz_consent_status_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_billing_profile_authorizations ADD CONSTRAINT algapay_profile_authz_consent_status_check CHECK (consent_status IN ('pending', 'active', 'revoked'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_billing_profile_authorizations',
      'algapay_profile_authz_method_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_billing_profile_authorizations ADD CONSTRAINT algapay_profile_authz_method_check CHECK (method IS NULL OR method IN ('ach_debit', 'card'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_billing_profile_authorizations',
      'algapay_profile_authz_schedule_timing_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_billing_profile_authorizations ADD CONSTRAINT algapay_profile_authz_schedule_timing_check CHECK (schedule_timing IN ('due_date', 'finalization'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_billing_profile_authorizations',
      'algapay_profile_authz_notice_days_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_billing_profile_authorizations ADD CONSTRAINT algapay_profile_authz_notice_days_check CHECK (advance_notice_days >= 0 AND advance_notice_days <= 30)`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_billing_profile_authorizations',
      'algapay_profile_authz_max_amount_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_billing_profile_authorizations ADD CONSTRAINT algapay_profile_authz_max_amount_check CHECK (max_amount_minor IS NULL OR max_amount_minor > 0)`,
    );
  }

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_profile_authz_customer_ux
     ON algapay_billing_profile_authorizations (tenant, connection_id, customer_reference)`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_profile_authz_ref_ux
     ON algapay_billing_profile_authorizations (tenant, connection_id, authorization_reference)
     WHERE authorization_reference IS NOT NULL`,
  );
  // At most one active AlgaPay authorization per billing profile across connections.
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_profile_authz_active_profile_ux
     ON algapay_billing_profile_authorizations (tenant, billing_profile_id)
     WHERE consent_status = 'active'`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_profile_authz_client_idx
     ON algapay_billing_profile_authorizations (tenant, client_id, billing_profile_id)`,
  );

  // ── Per-invoice above-cap payer approvals ────────────────────────────────
  if (!(await knex.schema.hasTable('algapay_invoice_cap_approvals'))) {
    await knex.schema.createTable('algapay_invoice_cap_approvals', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('approval_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('delegation_id').notNullable();
      table.uuid('invoice_id').notNullable();
      table.uuid('billing_profile_id').notNullable();
      table.integer('approved_revision').notNullable();
      table.bigInteger('approved_amount_minor').notNullable();
      table.text('currency_code').notNullable();
      table.uuid('approved_by_user_id').notNullable();
      table
        .timestamp('approved_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.text('status').notNullable().defaultTo('active');
      table.timestamp('invalidated_at', { useTz: true }).nullable();
      table.text('invalidation_reason').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'approval_id']);
    });
  }

  if (
    !(await hasConstraint(
      knex,
      'algapay_invoice_cap_approvals',
      'algapay_cap_approvals_revision_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_invoice_cap_approvals ADD CONSTRAINT algapay_cap_approvals_revision_check CHECK (approved_revision > 0)`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_invoice_cap_approvals',
      'algapay_cap_approvals_amount_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_invoice_cap_approvals ADD CONSTRAINT algapay_cap_approvals_amount_check CHECK (approved_amount_minor > 0)`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_invoice_cap_approvals',
      'algapay_cap_approvals_status_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_invoice_cap_approvals ADD CONSTRAINT algapay_cap_approvals_status_check CHECK (status IN ('active', 'revoked', 'invalidated'))`,
    );
  }

  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_cap_approvals_active_ux
     ON algapay_invoice_cap_approvals (tenant, connection_id, delegation_id, approved_revision)
     WHERE status = 'active'`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_cap_approvals_invoice_idx
     ON algapay_invoice_cap_approvals (tenant, invoice_id, status)`,
  );

  // ── Distribution first, then composite foreign keys ──────────────────────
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

  await fk(
    knex,
    'algapay_billing_profile_authorizations',
    'connection_fk',
    ['tenant', 'connection_id'],
    'algapay_connections',
    ['tenant', 'connection_id'],
  );
  await fk(
    knex,
    'algapay_billing_profile_authorizations',
    'client_fk',
    ['tenant', 'client_id'],
    'clients',
    ['tenant', 'client_id'],
  );
  await fk(
    knex,
    'algapay_billing_profile_authorizations',
    'billing_profile_fk',
    ['tenant', 'billing_profile_id'],
    'client_billing_profiles',
    ['tenant', 'billing_profile_id'],
  );

  await fk(
    knex,
    'algapay_invoice_cap_approvals',
    'connection_fk',
    ['tenant', 'connection_id'],
    'algapay_connections',
    ['tenant', 'connection_id'],
  );
  await fk(
    knex,
    'algapay_invoice_cap_approvals',
    'delegation_fk',
    ['tenant', 'connection_id', 'delegation_id'],
    'algapay_invoice_delegations',
    ['tenant', 'connection_id', 'delegation_id'],
  );
  await fk(
    knex,
    'algapay_invoice_cap_approvals',
    'invoice_fk',
    ['tenant', 'invoice_id'],
    'invoices',
    ['tenant', 'invoice_id'],
  );
  await fk(
    knex,
    'algapay_invoice_cap_approvals',
    'billing_profile_fk',
    ['tenant', 'billing_profile_id'],
    'client_billing_profiles',
    ['tenant', 'billing_profile_id'],
  );
};

exports.down = async function down(knex) {
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

exports.config = { transaction: false };
