/**
 * Board notification rules: unassigned ticket escalation reminder ledger
 * (2026-12-07, alga-2026-0003555).
 *
 * Tracks reminder_count, last_sent_at, and unassigned_since per (tenant, rule_id, ticket_id)
 * so the unassigned escalation sweep can send bounded reminders idempotently and reset
 * cleanly on ticket reassignment or closure.
 */

const { ensureTenantDistribution, ensureCompositeFk } = require('./utils/citusDistribution.cjs');

const TABLE = 'board_notification_rule_escalations';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('rule_id').notNullable();
      table.uuid('ticket_id').notNullable();
      table.integer('reminder_count').notNullable().defaultTo(0);
      table.timestamp('last_sent_at', { useTz: true }).nullable();
      table.timestamp('unassigned_since', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'rule_id', 'ticket_id']);
      table.index(['tenant', 'ticket_id'], 'board_notification_rule_escalations_ticket_idx');
      table.check(
        'reminder_count >= 0',
        [],
        'board_notification_rule_escalations_reminder_count_check',
      );
    });
  }

  // Distribute before FKs — Citus requires both sides distributed first.
  await ensureTenantDistribution(knex, TABLE);

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: 'board_notification_rule_escalations_rule_fkey',
    columns: ['tenant', 'rule_id'],
    referencedTable: 'board_notification_rules',
    referencedColumns: ['tenant', 'rule_id'],
    onDelete: 'CASCADE',
  });

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: 'board_notification_rule_escalations_ticket_fkey',
    columns: ['tenant', 'ticket_id'],
    referencedTable: 'tickets',
    referencedColumns: ['tenant', 'ticket_id'],
    onDelete: 'CASCADE',
  });
};

// Citus requires distribution and FK manipulation outside a transaction block.
exports.config = { transaction: false };

// Forward-only: the release still serving during blue/green may read this table,
// so a rollback must not remove it.
exports.down = async function down() {
  throw new Error(
    'create_board_notification_rule_escalations is forward-only; remove the table in a later contract migration',
  );
};
