const { addWidenedCheckNotValid, validateWidenedCheck, promoteWidenedCheck } = require('./utils/widenCheckIn.cjs');

// A license order waits for the customer to pay: service_request_submissions.execution_status
// may now be 'awaiting_payment' (checkout created, license not issued) or 'unpaid' (the
// checkout ended without payment). The widened CHECK is added NOT VALID, validated, then put
// back under the original name, so reads and writes continue. Existing rows are not changed.
// Idempotent.
exports.config = { transaction: false };

const SPEC = {
  table: 'service_request_submissions',
  name: 'service_request_submissions_execution_status_check',
};

exports.up = async function up(knex) {
  await addWidenedCheckNotValid(knex, {
    ...SPEC,
    column: 'execution_status',
    add: ['awaiting_payment', 'unpaid'],
  });
  await validateWidenedCheck(knex, SPEC);
  await promoteWidenedCheck(knex, SPEC);
};

exports.down = async function down() {
  // Forward-only: rows may already hold the new values, and the wider list is a superset.
};
