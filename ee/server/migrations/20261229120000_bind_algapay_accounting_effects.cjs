exports.up = async function up(knex) {
  const { rows: [extensions] } = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS citus"
  );
  if (extensions.citus) await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
  await knex.raw(`
    ALTER TABLE accounting_sync_operations
      ADD COLUMN IF NOT EXISTS algapay_effect_id uuid,
      ADD COLUMN IF NOT EXISTS target_organisation_id varchar(255)
  `);
  // Both tables are distributed by tenant in EE. The nullable key leaves legacy rows intact.
  // migration-lint: allow 7 - Transactional migration installs the new tenant-scoped foreign key once.
  await knex.raw(`
    ALTER TABLE accounting_sync_operations
      ADD CONSTRAINT accounting_sync_algapay_effect_fk
      FOREIGN KEY (tenant, algapay_effect_id) REFERENCES algapay_adjustment_effects (tenant, effect_id)
      NOT VALID
  `);
  // migration-lint: allow 7 - Transactional migration installs the new binding constraint once.
  await knex.raw(`
    ALTER TABLE accounting_sync_operations
      ADD CONSTRAINT accounting_sync_algapay_binding_check CHECK (
        CASE WHEN operation IN ('algapay_cash_correction', 'algapay_spendable_credit', 'algapay_repayment_reversal')
          THEN algapay_effect_id IS NOT NULL
            AND alga_entity_id = algapay_effect_id AND alga_entity_type = 'algapay_adjustment_effect'
            AND target_realm IS NOT NULL AND target_realm <> ''
            AND target_organisation_id IS NOT NULL AND target_organisation_id <> ''
            AND (adapter_type = 'xero' OR
              (adapter_type = 'quickbooks_online' AND target_organisation_id = target_realm))
            AND payload IS NOT NULL
          ELSE algapay_effect_id IS NULL AND target_organisation_id IS NULL
        END
      ) NOT VALID
  `);
  if (extensions.citus) await knex.raw("SET LOCAL citus.enable_unsafe_triggers TO on");
  await knex.raw(`
    CREATE FUNCTION check_algapay_accounting_binding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ROW(NEW.tenant, NEW.op_id, NEW.algapay_effect_id, NEW.operation, NEW.alga_entity_type,
             NEW.alga_entity_id, NEW.adapter_type, NEW.target_realm, NEW.target_organisation_id, NEW.payload)
         IS DISTINCT FROM
         ROW(OLD.tenant, OLD.op_id, OLD.algapay_effect_id, OLD.operation, OLD.alga_entity_type,
             OLD.alga_entity_id, OLD.adapter_type, OLD.target_realm, OLD.target_organisation_id, OLD.payload)
      THEN
        RAISE EXCEPTION 'AlgaPay accounting effect, destination and payload are immutable'
          USING ERRCODE = '23514', CONSTRAINT = 'accounting_sync_algapay_binding_immutable';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  // migration-lint: allow 4 - Row-local comparisons only. Explicitly enabled on Citus for this migration.
  await knex.raw(`
    CREATE TRIGGER accounting_sync_algapay_binding_immutable
      BEFORE UPDATE ON accounting_sync_operations FOR EACH ROW
      WHEN (OLD.algapay_effect_id IS NOT NULL OR NEW.algapay_effect_id IS NOT NULL)
      EXECUTE FUNCTION check_algapay_accounting_binding()
  `);
};

exports.down = async function down() {
  throw new Error('Retain accounting obligations when rolling back AlgaPay adjustment admission.');
};

exports.config = { transaction: true };
