'use strict';

// Remember the timezone that produced next_run_at. Unknown provenance is
// deliberately NULL: the dispatcher rebases it before attempting a delivery.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('report_schedules', 'next_run_timezone'))) {
    await knex.schema.alterTable('report_schedules', (table) => {
      table.text('next_run_timezone').nullable();
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('report_schedules', 'next_run_timezone')) {
    await knex.schema.alterTable('report_schedules', (table) => {
      table.dropColumn('next_run_timezone');
    });
  }
};
