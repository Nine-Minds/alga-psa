exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE accounting_sync_operations
      DROP CONSTRAINT IF EXISTS accounting_sync_algapay_binding_check
  `);
  // The existing immutability trigger also protects the prerequisite in payload.
  await knex.raw(`
    ALTER TABLE accounting_sync_operations
      ADD CONSTRAINT accounting_sync_algapay_binding_check CHECK (
        CASE WHEN operation IN ('algapay_cash_correction', 'algapay_spendable_credit', 'algapay_repayment_reversal')
          THEN algapay_effect_id IS NOT NULL
            AND alga_entity_id = algapay_effect_id AND alga_entity_type = 'algapay_adjustment_effect'
            AND payload IS NOT NULL
            AND CASE WHEN adapter_type = 'algapay_unresolved'
              THEN target_realm IS NULL AND target_organisation_id IS NULL
                AND status = 'pending' AND attempts = 0
                AND jsonb_typeof(payload -> 'destinationPrerequisite') IS NOT DISTINCT FROM 'object'
              ELSE target_realm IS NOT NULL AND target_realm <> ''
                AND target_organisation_id IS NOT NULL AND target_organisation_id <> ''
                AND (adapter_type = 'xero' OR
                  (adapter_type = 'quickbooks_online' AND target_organisation_id = target_realm))
                AND NOT jsonb_exists(payload, 'destinationPrerequisite')
            END
          ELSE algapay_effect_id IS NULL AND target_organisation_id IS NULL
        END
      ) NOT VALID
  `);
};

exports.down = async function down() {
  throw new Error('Retain unresolved AlgaPay accounting obligations when rolling back.');
};

exports.config = { transaction: true };
