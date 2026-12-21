'use strict';

const { hasCitus, isFkCompatible } = require('./utils/citusDistribution.cjs');

const tables = [
  'algapay_adjustments',
  'algapay_adjustment_components',
  'algapay_adjustment_legs',
  'algapay_refund_credit_origins',
  'algapay_adjustment_attempts',
  'algapay_adjustment_component_allocations',
  'algapay_adjustment_effects',
];

const creditTables = ['invoices', 'transactions', 'credit_tracking'];

// Each key extends an existing unique identity. The additional columns let the ledger
// verify that a source belongs to this settlement/invoice, even within one tenant.
const sourceKeys = [
  ['algapay_allocation_identities', 'adjustment_source_allocation_ux',
    'tenant, connection_id, allocation_id, invoice_id, alga_payment_id, transaction_id, currency_code'],
  ['invoice_payments', 'adjustment_source_payment_ux', 'tenant, payment_id, invoice_id'],
  ['invoices', 'adjustment_source_invoice_ux', 'tenant, invoice_id, client_id, currency_code'],
  ['client_billing_profiles', 'adjustment_source_profile_ux', 'tenant, billing_profile_id, client_id'],
  ['invoice_charges', 'adjustment_source_charge_ux', 'tenant, item_id, invoice_id'],
  ['credit_tracking', 'adjustment_credit_tracking_ux', 'tenant, credit_id'],
];

exports.up = async function up(knex) {
  const citus = await hasCitus(knex);
  if (citus) await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");

  await knex.raw(`
    CREATE TABLE algapay_refund_credit_origins (
      tenant uuid NOT NULL,
      credit_origin_id uuid NOT NULL,
      billing_profile_id uuid NOT NULL,
      leg_kind text NOT NULL DEFAULT 'credit' CHECK (leg_kind = 'credit'),
      PRIMARY KEY (tenant, credit_origin_id),
      UNIQUE (tenant, credit_origin_id, billing_profile_id)
    );

    CREATE TABLE algapay_adjustments (
      tenant uuid NOT NULL,
      adjustment_id uuid NOT NULL DEFAULT gen_random_uuid(),
      connection_id uuid NOT NULL,
      source_invoice_id uuid NOT NULL,
      source_payment_id uuid NOT NULL,
      source_transaction_id text NOT NULL,
      source_allocation_id text NOT NULL,
      client_id uuid NOT NULL,
      billing_profile_id uuid NOT NULL,
      currency_code text NOT NULL,
      mode text NOT NULL,
      reason text NOT NULL CHECK (length(btrim(reason)) > 0),
      actor_user_id uuid NOT NULL,
      gross_minor bigint NOT NULL CHECK (gross_minor > 0),
      cash_minor bigint NOT NULL CHECK (cash_minor >= 0),
      credit_minor bigint NOT NULL CHECK (credit_minor >= 0),
      discounted_base_minor bigint NOT NULL CHECK (discounted_base_minor >= 0),
      discount_minor bigint NOT NULL CHECK (discount_minor >= 0),
      tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
      quote_version text NOT NULL,
      submission_key text NOT NULL CHECK (length(btrim(submission_key)) > 0),
      payload_fingerprint text NOT NULL CHECK (length(btrim(payload_fingerprint)) > 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, adjustment_id),
      CONSTRAINT algapay_adjustment_submission_ux UNIQUE (tenant, submission_key),
      UNIQUE (tenant, adjustment_id, source_invoice_id),
      UNIQUE (tenant, adjustment_id, connection_id, billing_profile_id),
      CHECK (gross_minor = cash_minor + credit_minor),
      CHECK (
        (mode <> 'repayment' AND gross_minor = discounted_base_minor + tax_minor) OR
        (mode = 'repayment' AND discounted_base_minor = 0 AND discount_minor = 0 AND tax_minor = 0)
      ),
      CHECK (
        (mode IN ('refund', 'repayment') AND cash_minor > 0 AND credit_minor = 0) OR
        (mode = 'credit' AND cash_minor = 0 AND credit_minor > 0) OR
        (mode = 'split' AND cash_minor > 0 AND credit_minor > 0)
      )
    );

    CREATE TABLE algapay_adjustment_components (
      tenant uuid NOT NULL,
      adjustment_id uuid NOT NULL,
      component_id uuid NOT NULL DEFAULT gen_random_uuid(),
      source_invoice_id uuid NOT NULL,
      source_item_id uuid NOT NULL,
      quantity numeric NOT NULL CHECK (quantity >= 0),
      discounted_base_minor bigint NOT NULL CHECK (discounted_base_minor >= 0),
      discount_minor bigint NOT NULL CHECK (discount_minor >= 0),
      tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
      tax_components jsonb NOT NULL CHECK (jsonb_typeof(tax_components) = 'array'),
      gross_minor bigint NOT NULL CHECK (gross_minor > 0),
      accounting_dimensions jsonb NOT NULL CHECK (jsonb_typeof(accounting_dimensions) = 'object'),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, adjustment_id, component_id),
      CHECK (gross_minor = discounted_base_minor + tax_minor)
    );

    CREATE TABLE algapay_adjustment_legs (
      tenant uuid NOT NULL,
      adjustment_id uuid NOT NULL,
      leg_id uuid NOT NULL DEFAULT gen_random_uuid(),
      connection_id uuid NOT NULL,
      billing_profile_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('cash', 'credit')),
      reserved_minor bigint NOT NULL CHECK (reserved_minor > 0),
      state text NOT NULL DEFAULT 'reserved'
        CHECK (state IN ('reserved', 'processing', 'unknown', 'succeeded', 'failed', 'replaced')),
      replaces_leg_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz,
      PRIMARY KEY (tenant, leg_id),
      UNIQUE (tenant, adjustment_id, leg_id),
      UNIQUE (tenant, adjustment_id, leg_id, connection_id),
      UNIQUE (tenant, adjustment_id, replaces_leg_id),
      UNIQUE (tenant, leg_id, billing_profile_id, kind),
      CHECK (replaces_leg_id <> leg_id)
    );

    CREATE TABLE algapay_adjustment_attempts (
      tenant uuid NOT NULL,
      adjustment_id uuid NOT NULL,
      leg_id uuid NOT NULL,
      connection_id uuid NOT NULL,
      attempt_id uuid NOT NULL DEFAULT gen_random_uuid(),
      attempt_number integer NOT NULL CHECK (attempt_number > 0),
      supersedes_attempt_number integer,
      command_id uuid,
      remote_ref text,
      state text NOT NULL DEFAULT 'reserved'
        CHECK (state IN ('reserved', 'processing', 'unknown', 'succeeded', 'failed', 'replaced')),
      outcome_evidence jsonb,
      failure_code text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz,
      PRIMARY KEY (tenant, adjustment_id, leg_id, attempt_id),
      UNIQUE (tenant, adjustment_id, leg_id, attempt_number),
      UNIQUE (tenant, adjustment_id, leg_id, supersedes_attempt_number),
      UNIQUE (tenant, connection_id, command_id),
      CHECK (supersedes_attempt_number < attempt_number)
    );

    CREATE TABLE algapay_adjustment_component_allocations (
      tenant uuid NOT NULL,
      adjustment_id uuid NOT NULL,
      component_id uuid NOT NULL,
      leg_id uuid NOT NULL,
      discounted_base_minor bigint NOT NULL CHECK (discounted_base_minor >= 0),
      discount_minor bigint NOT NULL CHECK (discount_minor >= 0),
      tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
      tax_components jsonb NOT NULL CHECK (jsonb_typeof(tax_components) = 'array'),
      gross_minor bigint NOT NULL CHECK (gross_minor > 0),
      accounting_dimensions jsonb NOT NULL CHECK (jsonb_typeof(accounting_dimensions) = 'object'),
      PRIMARY KEY (tenant, adjustment_id, component_id, leg_id),
      CHECK (gross_minor = discounted_base_minor + tax_minor)
    );

    CREATE TABLE algapay_adjustment_effects (
      tenant uuid NOT NULL,
      effect_id uuid NOT NULL DEFAULT gen_random_uuid(),
      adjustment_id uuid NOT NULL,
      leg_id uuid NOT NULL,
      attempt_id uuid NOT NULL,
      effect_kind text NOT NULL,
      source_effect_key text NOT NULL CHECK (length(btrim(source_effect_key)) > 0),
      transaction_id uuid NOT NULL,
      reversal_payment_id uuid,
      credit_note_invoice_id uuid,
      credit_tracking_id uuid,
      credit_allocation_id uuid,
      amount_minor bigint NOT NULL CHECK (amount_minor > 0),
      posted_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, effect_id),
      -- Use a stable economic source key, independent of attempts and delivery events.
      CONSTRAINT algapay_adjustment_posting_ux UNIQUE (tenant, leg_id, effect_kind, source_effect_key),
      CHECK (
        (effect_kind = 'cash_reversal' AND reversal_payment_id IS NOT NULL AND
          num_nonnulls(credit_note_invoice_id, credit_tracking_id, credit_allocation_id) = 0) OR
        (effect_kind = 'credit_issuance' AND credit_note_invoice_id IS NOT NULL AND
          credit_tracking_id IS NOT NULL AND num_nonnulls(reversal_payment_id, credit_allocation_id) = 0) OR
        (effect_kind IN ('consumed_adjustment', 'credit_application') AND credit_allocation_id IS NOT NULL AND
          num_nonnulls(reversal_payment_id, credit_note_invoice_id, credit_tracking_id) = 0)
      )
    );
  `);

  for (const table of tables) {
    if (citus) {
      await knex.raw("SELECT create_distributed_table(?, 'tenant', colocate_with => 'invoices')", [table]);
    }
    await knex.raw('ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (tenant) REFERENCES tenants (tenant)',
      [table, `${table}_tenant_fk`]);
  }

  for (const [table, index, columns] of sourceKeys) {
    await knex.raw(`CREATE UNIQUE INDEX ?? ON ?? (${columns})`, [index, table]);
  }

  // Citus propagates each distributed DDL statement separately.
  const constraintsAndIndexes = [
    `ALTER TABLE algapay_refund_credit_origins
      ADD CONSTRAINT algapay_credit_origin_leg_fk
        FOREIGN KEY (tenant, credit_origin_id, billing_profile_id, leg_kind)
        REFERENCES algapay_adjustment_legs (tenant, leg_id, billing_profile_id, kind)`,
    `ALTER TABLE algapay_adjustments
      ADD CONSTRAINT algapay_adj_allocation_fk
        FOREIGN KEY (tenant, connection_id, source_allocation_id, source_invoice_id, source_payment_id, source_transaction_id, currency_code)
        REFERENCES algapay_allocation_identities (tenant, connection_id, allocation_id, invoice_id, alga_payment_id, transaction_id, currency_code)`,
    `ALTER TABLE algapay_adjustments
      ADD CONSTRAINT algapay_adj_payment_fk
        FOREIGN KEY (tenant, source_payment_id, source_invoice_id)
        REFERENCES invoice_payments (tenant, payment_id, invoice_id)`,
    `ALTER TABLE algapay_adjustments
      ADD CONSTRAINT algapay_adj_invoice_fk
        FOREIGN KEY (tenant, source_invoice_id, client_id, currency_code) REFERENCES invoices (tenant, invoice_id, client_id, currency_code)`,
    `ALTER TABLE algapay_adjustments
      ADD CONSTRAINT algapay_adj_profile_fk
        FOREIGN KEY (tenant, billing_profile_id, client_id) REFERENCES client_billing_profiles (tenant, billing_profile_id, client_id)`,
    `ALTER TABLE algapay_adjustments
      ADD CONSTRAINT algapay_adj_actor_fk
        FOREIGN KEY (tenant, actor_user_id) REFERENCES users (tenant, user_id)`,
    `ALTER TABLE algapay_adjustment_components
      ADD CONSTRAINT algapay_adj_component_adjustment_fk
        FOREIGN KEY (tenant, adjustment_id, source_invoice_id) REFERENCES algapay_adjustments (tenant, adjustment_id, source_invoice_id)`,
    `ALTER TABLE algapay_adjustment_components
      ADD CONSTRAINT algapay_adj_component_charge_fk
        FOREIGN KEY (tenant, source_item_id, source_invoice_id) REFERENCES invoice_charges (tenant, item_id, invoice_id)`,
    `ALTER TABLE algapay_adjustment_legs
      ADD CONSTRAINT algapay_adj_leg_adjustment_fk
        FOREIGN KEY (tenant, adjustment_id, connection_id, billing_profile_id)
        REFERENCES algapay_adjustments (tenant, adjustment_id, connection_id, billing_profile_id)`,
    `ALTER TABLE algapay_adjustment_legs
      ADD CONSTRAINT algapay_adj_leg_replaces_fk
        FOREIGN KEY (tenant, adjustment_id, replaces_leg_id) REFERENCES algapay_adjustment_legs (tenant, adjustment_id, leg_id)`,
    `ALTER TABLE algapay_adjustment_attempts
      ADD CONSTRAINT algapay_adj_attempt_leg_fk
        FOREIGN KEY (tenant, adjustment_id, leg_id, connection_id)
        REFERENCES algapay_adjustment_legs (tenant, adjustment_id, leg_id, connection_id)`,
    `ALTER TABLE algapay_adjustment_attempts
      ADD CONSTRAINT algapay_adj_attempt_supersedes_fk
        FOREIGN KEY (tenant, adjustment_id, leg_id, supersedes_attempt_number)
        REFERENCES algapay_adjustment_attempts (tenant, adjustment_id, leg_id, attempt_number)`,
    `ALTER TABLE algapay_adjustment_attempts
      ADD CONSTRAINT algapay_adj_attempt_command_fk
        FOREIGN KEY (tenant, connection_id, command_id) REFERENCES algapay_command_outbox (tenant, connection_id, command_id)`,
    `ALTER TABLE algapay_adjustment_component_allocations
      ADD CONSTRAINT algapay_adj_allocation_component_fk
        FOREIGN KEY (tenant, adjustment_id, component_id) REFERENCES algapay_adjustment_components (tenant, adjustment_id, component_id)`,
    `ALTER TABLE algapay_adjustment_component_allocations
      ADD CONSTRAINT algapay_adj_allocation_leg_fk
        FOREIGN KEY (tenant, adjustment_id, leg_id) REFERENCES algapay_adjustment_legs (tenant, adjustment_id, leg_id)`,
    `ALTER TABLE algapay_adjustment_effects
      ADD CONSTRAINT algapay_adj_effect_attempt_fk
        FOREIGN KEY (tenant, adjustment_id, leg_id, attempt_id)
        REFERENCES algapay_adjustment_attempts (tenant, adjustment_id, leg_id, attempt_id)`,
    `ALTER TABLE algapay_adjustment_effects
      ADD CONSTRAINT algapay_adj_effect_transaction_fk
        FOREIGN KEY (tenant, transaction_id) REFERENCES transactions (tenant, transaction_id)`,
    `ALTER TABLE algapay_adjustment_effects
      ADD CONSTRAINT algapay_adj_effect_payment_fk
        FOREIGN KEY (tenant, reversal_payment_id) REFERENCES invoice_payments (tenant, payment_id)`,
    `ALTER TABLE algapay_adjustment_effects
      ADD CONSTRAINT algapay_adj_effect_note_fk
        FOREIGN KEY (tenant, credit_note_invoice_id) REFERENCES invoices (tenant, invoice_id)`,
    `ALTER TABLE algapay_adjustment_effects
      ADD CONSTRAINT algapay_adj_effect_tracking_fk
        FOREIGN KEY (tenant, credit_tracking_id) REFERENCES credit_tracking (tenant, credit_id)`,
    `CREATE UNIQUE INDEX algapay_adj_single_posting_ux ON algapay_adjustment_effects (tenant, leg_id, effect_kind)
      WHERE effect_kind IN ('cash_reversal', 'consumed_adjustment', 'credit_issuance')`,
    `CREATE UNIQUE INDEX algapay_adj_reversal_payment_ux ON algapay_adjustment_effects (tenant, reversal_payment_id)
      WHERE reversal_payment_id IS NOT NULL`,
    `CREATE UNIQUE INDEX algapay_adj_consumed_allocation_ux ON algapay_adjustment_effects (tenant, credit_allocation_id)
      WHERE effect_kind = 'consumed_adjustment'`,
    `CREATE UNIQUE INDEX algapay_adj_issued_note_ux ON algapay_adjustment_effects (tenant, credit_note_invoice_id)
      WHERE credit_note_invoice_id IS NOT NULL`,
    `CREATE UNIQUE INDEX algapay_adj_issued_tracking_ux ON algapay_adjustment_effects (tenant, credit_tracking_id)
      WHERE credit_tracking_id IS NOT NULL`,
    `CREATE UNIQUE INDEX algapay_adj_application_ux ON algapay_adjustment_effects (tenant, leg_id, credit_allocation_id)
      WHERE effect_kind = 'credit_application'`,
    // Several original credits can contribute to one later application transaction.
    `CREATE UNIQUE INDEX algapay_adj_effect_transaction_ux ON algapay_adjustment_effects (tenant, transaction_id)
      WHERE effect_kind <> 'credit_application'`,
    `CREATE INDEX algapay_adj_source_invoice_idx ON algapay_adjustments (tenant, source_invoice_id)`,
    `CREATE INDEX algapay_adj_source_payment_idx ON algapay_adjustments (tenant, source_payment_id)`,
    `CREATE INDEX algapay_adj_source_allocation_idx ON algapay_adjustments (tenant, connection_id, source_allocation_id)`,
    `CREATE INDEX algapay_adj_leg_outstanding_idx ON algapay_adjustment_legs (tenant, state, updated_at)
      WHERE state IN ('reserved', 'processing', 'unknown', 'failed')`,
    `CREATE INDEX algapay_adj_attempt_remote_idx ON algapay_adjustment_attempts (tenant, connection_id, remote_ref)
      WHERE remote_ref IS NOT NULL`,
    `CREATE INDEX algapay_adj_component_leg_idx ON algapay_adjustment_component_allocations (tenant, adjustment_id, leg_id)`,
  ];
  for (const statement of constraintsAndIndexes) {
    await knex.raw(statement);
  }

  // Production credit_allocations is coordinator-local. The required transaction FK
  // enforces application ownership everywhere. Add the finer link when both tables
  // support a composite FK without changing the existing table's distribution.
  if (await isFkCompatible(knex, 'algapay_adjustment_effects', 'credit_allocations')) {
    await knex.raw(`
      CREATE UNIQUE INDEX adjustment_credit_allocation_ux
        ON credit_allocations (tenant, allocation_id, transaction_id)
    `);
    await knex.raw(`
      ALTER TABLE algapay_adjustment_effects ADD CONSTRAINT algapay_adj_effect_allocation_fk
        FOREIGN KEY (tenant, credit_allocation_id, transaction_id)
        REFERENCES credit_allocations (tenant, allocation_id, transaction_id);
    `);
  }

  for (const table of creditTables) {
    await knex.raw('ALTER TABLE ?? ADD COLUMN refund_origin_leg_id uuid', [table]);
    await knex.raw(`
      ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (refund_origin_leg_id IS NULL OR billing_profile_id IS NOT NULL)
    `, [table, `${table}_refund_origin_profile_check`]);
    await knex.raw(`
      ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (tenant, refund_origin_leg_id, billing_profile_id)
        REFERENCES algapay_refund_credit_origins (tenant, credit_origin_id, billing_profile_id)
    `, [table, `${table}_refund_origin_fk`]);
    await knex.raw('CREATE INDEX ?? ON ?? (tenant, refund_origin_leg_id) WHERE refund_origin_leg_id IS NOT NULL',
      [`${table}_refund_origin_idx`, table]);
  }

  // These triggers compare only two versions of the same row. They perform no
  // queries or writes on workers. Opt in for this migration transaction only.
  if (citus) await knex.raw("SET LOCAL citus.enable_unsafe_triggers TO on");
  await knex.raw(`
    CREATE FUNCTION check_algapay_adjustment_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'Accepted AlgaPay adjustment snapshots are immutable'
          USING ERRCODE = '23514', CONSTRAINT = 'algapay_adjustment_snapshot_immutable';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  for (const table of ['algapay_adjustments', 'algapay_adjustment_components', 'algapay_adjustment_component_allocations']) {
    await knex.raw(`
      CREATE TRIGGER algapay_adjustment_snapshot_immutable
        BEFORE UPDATE ON ?? FOR EACH ROW EXECUTE FUNCTION check_algapay_adjustment_snapshot()
    `, [table]);
  }
};

exports.down = async function down(knex) {
  if (await hasCitus(knex)) {
    await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    await knex.raw("SET LOCAL citus.enable_unsafe_triggers TO on");
  }
  for (const table of creditTables) {
    await knex.raw('ALTER TABLE ?? DROP COLUMN refund_origin_leg_id', [table]);
  }
  for (const table of [...tables].reverse()) {
    await knex.schema.dropTable(table);
  }
  await knex.raw('DROP FUNCTION check_algapay_adjustment_snapshot()');
  for (const [, index] of sourceKeys) {
    await knex.raw('DROP INDEX ??', [index]);
  }
  await knex.raw('DROP INDEX IF EXISTS adjustment_credit_allocation_ux');
};

exports.config = { transaction: true };
