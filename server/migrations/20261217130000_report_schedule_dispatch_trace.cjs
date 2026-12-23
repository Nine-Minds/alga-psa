'use strict';

// The dispatcher advances next_run_at before the send job runs, so a worker
// that dies mid-send leaves no trace on the schedule. These columns are it:
//   last_dispatched_at  when the latest cadence occurrence was handed off
//   dispatch_pending    that hand-off has not reported an outcome yet
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('report_schedules', 'last_dispatched_at'))) {
    await knex.schema.alterTable('report_schedules', (table) => {
      table.timestamp('last_dispatched_at', { useTz: true }).nullable();
    });
  }
  if (!(await knex.schema.hasColumn('report_schedules', 'dispatch_pending'))) {
    await knex.schema.alterTable('report_schedules', (table) => {
      table.boolean('dispatch_pending').notNullable().defaultTo(false);
    });
  }
};

exports.down = async function down(knex) {
  for (const column of ['dispatch_pending', 'last_dispatched_at']) {
    if (await knex.schema.hasColumn('report_schedules', column)) {
      await knex.schema.alterTable('report_schedules', (table) => {
        table.dropColumn(column);
      });
    }
  }
};
