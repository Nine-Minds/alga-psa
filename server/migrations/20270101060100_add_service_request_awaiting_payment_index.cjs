const { ensureDistributedConcurrentIndex } = require('./utils/ensureDistributedConcurrentIndex.cjs');

// The recovery fan-out looks across every tenant, once a minute, for orders awaiting payment
// that are due a check. Leads with the tenant distribution column; built CONCURRENTLY.
exports.config = { transaction: false };

const TABLE = 'service_request_submissions';
const INDEX = 'service_request_submissions_awaiting_payment_idx';

exports.up = async function up(knex) {
  await ensureDistributedConcurrentIndex(knex, TABLE, INDEX, `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON ${TABLE} (tenant, execution_next_retry_at)
    WHERE execution_status = 'awaiting_payment'`);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
};
