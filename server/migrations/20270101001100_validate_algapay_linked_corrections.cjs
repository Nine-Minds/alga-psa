'use strict';

const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const index = 'algapay_adj_consumed_note_ux';

exports.up = async function up(knex) {
  await ensureConcurrentIndex(knex, index, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${index}
      ON algapay_adjustment_effects (tenant, consumed_credit_note_invoice_id)
      WHERE consumed_credit_note_invoice_id IS NOT NULL
  `);
  await knex.raw('ALTER TABLE algapay_adjustment_effects VALIDATE CONSTRAINT algapay_adj_effect_consumed_note_check');
  await knex.raw('ALTER TABLE algapay_adjustment_effects VALIDATE CONSTRAINT algapay_adj_effect_consumed_note_fk');
  await knex.raw('ALTER TABLE invoices VALIDATE CONSTRAINT invoices_refund_origin_state_check');
  await knex.raw('ALTER TABLE credit_tracking VALIDATE CONSTRAINT credit_tracking_refund_origin_state_check');
  await knex.raw('ALTER TABLE transactions VALIDATE CONSTRAINT transactions_refund_origin_state_check');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [index]);
};

exports.config = { transaction: false };
