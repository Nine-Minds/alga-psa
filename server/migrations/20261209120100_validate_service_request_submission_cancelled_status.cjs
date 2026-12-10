const { validateWidenedCheck, promoteWidenedCheck } = require('./utils/widenCheckIn.cjs');

// Steps 2 and 3 of widening service_request_submissions.execution_status to admit 'cancelled'.
// VALIDATE the replacement (one scan under SHARE UPDATE EXCLUSIVE, reads and writes continue),
// then drop the old constraint and re-create the widened check under the original name. The drop
// never precedes a successful validate. Idempotent.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  const spec = {
    table: 'service_request_submissions',
    name: 'service_request_submissions_execution_status_check',
  };
  await validateWidenedCheck(knex, spec);
  await promoteWidenedCheck(knex, spec);
};

exports.down = async function down() {
  // Forward-only: a validated constraint is not un-validated, and the wider list is a superset.
};
