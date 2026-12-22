const { addWidenedCheckNotValid } = require('./utils/widenCheckIn.cjs');

// service_request_submissions.execution_status may now be 'cancelled', so an MSP user can
// retire a stuck request instead of leaving it pending forever. Step 1 of 3: the replacement
// CHECK is added NOT VALID (no scan) beside the old one, which keeps rejecting nothing an old
// reader writes. The allowed list is built from the live constraint, never hard-coded.
// 20261209120100 validates it and only then drops the old constraint.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await addWidenedCheckNotValid(knex, {
    table: 'service_request_submissions',
    name: 'service_request_submissions_execution_status_check',
    column: 'execution_status',
    add: ['cancelled'],
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('service_request_submissions'))) return;
  await knex.raw(
    'ALTER TABLE service_request_submissions DROP CONSTRAINT IF EXISTS service_request_submissions_execution_status_check_v2'
  );
};
