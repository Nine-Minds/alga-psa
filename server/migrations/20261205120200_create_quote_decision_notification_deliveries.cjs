const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

// The delivery ledger for "MSP notified that a client decided a quote" (in-app and email).
// One row per (tenant, decision, recipient, channel), claimed with the shared
// claimDelivery/finishDelivery protocol so the decision seam's after-commit hook and the
// email-link finalization path can both run without delivering twice.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('quote_decision_notification_deliveries'))) {
    await knex.schema.createTable('quote_decision_notification_deliveries', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('decision_id').notNullable();
      table.uuid('user_id').notNullable();
      table.text('channel').notNullable();
      table.string('state', 16).notNullable().defaultTo('sending');
      table.integer('attempts').notNullable().defaultTo(1);
      table.text('last_error').nullable();
      table.text('error_code').nullable();
      table.boolean('requires_reconciliation').notNullable().defaultTo(false);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'decision_id', 'user_id', 'channel']);
      table.index(['tenant', 'state', 'updated_at'], 'quote_decision_notification_deliveries_recovery_idx');
      table.check("channel IN ('in_app', 'email')", [], 'quote_decision_notification_deliveries_channel_check');
      table.check(
        "state IN ('sending', 'sent', 'failed')",
        [],
        'quote_decision_notification_deliveries_state_check'
      );
    });
  }
  await ensureTenantDistribution(knex, 'quote_decision_notification_deliveries');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('quote_decision_notification_deliveries'))) return;
  if (await knex('quote_decision_notification_deliveries').first()) {
    throw new Error('Cannot remove retained quote decision notification deliveries');
  }
  await knex.schema.dropTable('quote_decision_notification_deliveries');
};

exports.config = { transaction: false };
