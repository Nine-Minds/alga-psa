/**
 * Billing-contact notices for refunds and refund credit (AlgaPay S30, F095/F096).
 *
 *   - algapay_adjustment_notices            one material change of one adjustment,
 *                                           written with the financial outcome
 *   - algapay_adjustment_notice_deliveries  one row per recipient of a change, leased
 *                                           and retried after commit
 *
 * No foreign key points at invoices: a notice about an invoice that is later deleted
 * keeps its own copy of the number and never blocks the deletion.
 *
 * Citus notes: transaction-free DDL, composite (tenant, *) keys, both tables
 * distributed by tenant and colocated with the adjustment ledger.
 */
const { hasCitus, isDistributed, ensureCompositeFk } = require('./utils/citusDistribution.cjs');
const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
const { upsertEmailTemplates, deleteEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
const { getTemplate } = require('./utils/templates/email/billing/algapayAdjustmentNotice.cjs');

const NOTICES = 'algapay_adjustment_notices';
const DELIVERIES = 'algapay_adjustment_notice_deliveries';
const LEDGER = 'algapay_adjustments';

// Citus only accepts a foreign key once both sides are distributed and colocated.
async function colocateWithLedger(knex, table) {
  if (!await hasCitus(knex) || !await isDistributed(knex, LEDGER) || await isDistributed(knex, table)) return;
  await knex.raw("SELECT create_distributed_table(?, 'tenant', colocate_with => ?)", [table, LEDGER]);
}

exports.up = async function up(knex) {
  if (!await knex.schema.hasTable(NOTICES)) {
    await knex.schema.createTable(NOTICES, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('notice_id').notNullable();
      table.uuid('adjustment_id').notNullable();
      // The material state; one notice per adjustment and state.
      table.text('state_key').notNullable();
      table.text('kind').notNullable();
      // Changes written by one database transaction share this and one message.
      table.text('batch_key').notNullable();
      table.uuid('leg_id').nullable();
      table.uuid('attempt_id').nullable();
      table.bigInteger('amount_minor').notNullable();
      table.uuid('target_invoice_id').nullable();
      table.text('target_invoice_number').nullable();
      table.text('status').notNullable().defaultTo('pending');
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'notice_id']);
      table.unique(['tenant', 'adjustment_id', 'state_key'], 'algapay_adjustment_notices_state_ux');
      table.check(
        "kind IN ('refund_pending','funds_returned','refund_failed','credit_available','credit_failed'," +
          "'credit_used','credit_restored','repayment_due','repayment_requested')",
        [],
        'algapay_adjustment_notices_kind_check'
      );
      table.check("status IN ('pending','planned','suppressed','no_recipient')", [], 'algapay_adjustment_notices_status_check');
      table.index(['tenant', 'status', 'created_at'], 'algapay_adjustment_notices_status_idx');
    });
  }
  await colocateWithLedger(knex, NOTICES);
  await ensureCompositeFk(knex, {
    table: NOTICES, constraint: 'algapay_adjustment_notices_adjustment_fk',
    columns: ['tenant', 'adjustment_id'], referencedTable: LEDGER, referencedColumns: ['tenant', 'adjustment_id'],
  });

  if (!await knex.schema.hasTable(DELIVERIES)) {
    await knex.schema.createTable(DELIVERIES, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('delivery_id').notNullable();
      table.uuid('notice_id').notNullable();
      table.uuid('adjustment_id').notNullable();
      table.text('state_key').notNullable();
      // Rows sharing this and a recipient are sent as one message.
      table.text('message_key').notNullable();
      table.text('recipient_key').notNullable();
      table.text('recipient_email').notNullable();
      table.text('status').notNullable().defaultTo('pending');
      table.integer('attempt_count').notNullable().defaultTo(0);
      table.text('worker_id').nullable();
      // While processing, the lease; while pending, the earliest next attempt.
      table.timestamp('available_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.text('last_error').nullable();
      table.timestamp('sent_at', { useTz: true }).nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'delivery_id']);
      table.unique(
        ['tenant', 'adjustment_id', 'recipient_key', 'state_key'],
        'algapay_adjustment_notice_deliveries_identity_ux'
      );
      table.check(
        "status IN ('pending','processing','sent','superseded','skipped','exhausted')",
        [],
        'algapay_adjustment_notice_deliveries_status_check'
      );
      table.index(['tenant', 'status', 'available_at'], 'algapay_adjustment_notice_deliveries_claim_idx');
      table.index(['tenant', 'message_key', 'recipient_key'], 'algapay_adjustment_notice_deliveries_message_idx');
    });
  }
  await colocateWithLedger(knex, DELIVERIES);
  await ensureCompositeFk(knex, {
    table: DELIVERIES, constraint: 'algapay_adjustment_notice_deliveries_notice_fk',
    columns: ['tenant', 'notice_id'], referencedTable: NOTICES, referencedColumns: ['tenant', 'notice_id'],
  });

  await upsertEmailCategoriesAndSubtypes(knex);
  await upsertEmailTemplates(knex, [getTemplate()]);
};

exports.down = async function down(knex) {
  await deleteEmailTemplate(knex, 'algapay-adjustment-notice');
  await knex('notification_subtypes').where({ name: 'Refund and Credit Updates' }).del();
  await knex.schema.dropTableIfExists(DELIVERIES);
  await knex.schema.dropTableIfExists(NOTICES);
};

exports.config = { transaction: false };
