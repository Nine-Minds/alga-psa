'use strict';

const { hasCitus } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  if (await hasCitus(knex)) await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");

  await knex.raw(
    'ALTER TABLE algapay_adjustment_effects ADD COLUMN IF NOT EXISTS consumed_credit_note_invoice_id uuid'
  );

  // Consumed notes were linked only by their correction transaction's metadata.
  // migration-lint: allow 5 - AlgaPay adjustments are unreleased, so this table holds few rows, and the backfill belongs with its column.
  await knex.raw(`
    UPDATE algapay_adjustment_effects AS effect
    SET consumed_credit_note_invoice_id = note.invoice_id
    FROM transactions AS correction, invoices AS note
    WHERE effect.effect_kind = 'consumed_adjustment'
      AND effect.consumed_credit_note_invoice_id IS NULL
      AND correction.tenant = effect.tenant
      AND correction.transaction_id = effect.transaction_id
      AND note.tenant = effect.tenant
      AND note.invoice_id::text = correction.metadata->>'algapay_consumed_credit_note_id'
  `);

  await knex.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT IF EXISTS algapay_adj_effect_consumed_note_check');
  await knex.raw(`
    ALTER TABLE algapay_adjustment_effects ADD CONSTRAINT algapay_adj_effect_consumed_note_check
      CHECK (consumed_credit_note_invoice_id IS NULL OR effect_kind = 'consumed_adjustment') NOT VALID
  `);
  await knex.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT IF EXISTS algapay_adj_effect_consumed_note_fk');
  await knex.raw(`
    ALTER TABLE algapay_adjustment_effects ADD CONSTRAINT algapay_adj_effect_consumed_note_fk
      FOREIGN KEY (tenant, consumed_credit_note_invoice_id) REFERENCES invoices (tenant, invoice_id) NOT VALID
  `);

  // A refund credit note and everything it issued stay as posted. Each rule reads
  // only its own row, so it holds on every Citus shard without a trigger.
  await knex.raw('ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_refund_origin_state_check');
  await knex.raw(`
    ALTER TABLE invoices ADD CONSTRAINT invoices_refund_origin_state_check
      CHECK (refund_origin_leg_id IS NULL OR (
        finalized_at IS NOT NULL AND invoice_type IS NOT DISTINCT FROM 'credit_note'
        AND status IS NOT NULL AND status NOT IN ('draft', 'cancelled', 'void')
      )) NOT VALID
  `);
  await knex.raw('ALTER TABLE credit_tracking DROP CONSTRAINT IF EXISTS credit_tracking_refund_origin_state_check');
  await knex.raw(`
    ALTER TABLE credit_tracking ADD CONSTRAINT credit_tracking_refund_origin_state_check
      CHECK (refund_origin_leg_id IS NULL OR (
        expiration_date IS NULL AND is_expired IS FALSE
        AND remaining_amount >= 0 AND remaining_amount <= amount
      )) NOT VALID
  `);
  await knex.raw('ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_refund_origin_state_check');
  await knex.raw(`
    ALTER TABLE transactions ADD CONSTRAINT transactions_refund_origin_state_check
      CHECK (refund_origin_leg_id IS NULL OR (
        status IS NOT DISTINCT FROM 'completed' AND expiration_date IS NULL
      )) NOT VALID
  `);
};

exports.down = async function down(knex) {
  if (await hasCitus(knex)) await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
  await knex.raw('ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_refund_origin_state_check');
  await knex.raw('ALTER TABLE credit_tracking DROP CONSTRAINT IF EXISTS credit_tracking_refund_origin_state_check');
  await knex.raw('ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_refund_origin_state_check');
  await knex.raw('ALTER TABLE algapay_adjustment_effects DROP COLUMN consumed_credit_note_invoice_id');
};

exports.config = { transaction: true };
