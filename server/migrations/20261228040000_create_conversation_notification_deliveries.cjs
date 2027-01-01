'use strict';

const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

const TABLE = 'conversation_notification_deliveries';
exports.config = { transaction: false };

exports.up = async (knex) => {
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE conversation_message_events ADD COLUMN IF NOT EXISTS notification_due_at timestamptz
  `));

  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('comment_id').notNullable();
      table.uuid('user_id').notNullable();
      table.text('delivery_kind').notNullable();
      table.text('state').notNullable();
      table.integer('attempts').notNullable().defaultTo(1);
      table.timestamp('updated_at', { useTz: true }).notNullable();
      table.text('last_error');
      table.text('error_code');
      table.boolean('requires_reconciliation').notNullable().defaultTo(false);
      table.primary(['tenant', 'comment_id', 'user_id', 'delivery_kind']);
      table.check("delivery_kind IN ('in_app', 'email')");
      table.check("state IN ('sending', 'sent', 'failed')");
    });
  }
  await ensureTenantDistribution(knex, TABLE);
  // Ticket deletion already deletes the attention events. Their ledger follows them.
  await inLockBoundedTransaction(knex, (trx) => ensureCompositeFk(trx, {
    table: TABLE,
    constraint: 'conversation_notification_deliveries_event_fk',
    columns: ['tenant', 'comment_id'],
    referencedTable: 'conversation_message_events',
    referencedColumns: ['tenant', 'comment_id'],
    onDelete: 'CASCADE',
  }));
};

exports.down = async (knex) => {
  if (await knex('conversation_message_events').whereNotNull('notification_due_at').first() ||
      await knex(TABLE).first()) {
    throw new Error('Cannot discard retained conversation notification work');
  }
  await knex.schema.dropTableIfExists(TABLE);
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE conversation_message_events DROP COLUMN IF EXISTS notification_due_at
  `));
};
