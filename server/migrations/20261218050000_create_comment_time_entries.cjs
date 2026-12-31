/**
 * comment_time_entries (2026-12-18): links a ticket comment to the time entries logged with it in the
 * same submit. Several rows per comment are normal: a stopwatch session that crosses midnight is logged
 * as one entry per work day.
 *
 * Distributed and colocated like time_tracking_session_entries: created empty, distributed before the FKs.
 */
const { ensureTenantDistribution, ensureCompositeFk } = require('./utils/citusDistribution.cjs');

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('comment_time_entries'))) {
    await knex.schema.createTable('comment_time_entries', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('comment_id').notNullable();
      table.uuid('entry_id').notNullable();
      table.primary(['tenant', 'comment_id', 'entry_id']);
      table.index(['tenant', 'entry_id'], 'comment_time_entries_entry_idx');
    });
  }

  await ensureTenantDistribution(knex, 'comment_time_entries');

  // The helper skips an FK the two tables' distribution cannot enforce instead of failing.
  await ensureCompositeFk(knex, {
    table: 'comment_time_entries',
    constraint: 'comment_time_entries_comment_fkey',
    columns: ['tenant', 'comment_id'],
    referencedTable: 'comments',
    referencedColumns: ['tenant', 'comment_id'],
    onDelete: 'CASCADE',
  });
  await ensureCompositeFk(knex, {
    table: 'comment_time_entries',
    constraint: 'comment_time_entries_entry_fkey',
    columns: ['tenant', 'entry_id'],
    referencedTable: 'time_entries',
    referencedColumns: ['tenant', 'entry_id'],
    onDelete: 'CASCADE',
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('comment_time_entries');
};

// Citus requires FK manipulation to run outside a transaction block.
exports.config = { transaction: false };
