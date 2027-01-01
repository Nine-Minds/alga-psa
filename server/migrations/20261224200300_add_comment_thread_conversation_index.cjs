/**
 * Ticket conversations (4 of 4): partial index over the named minority of comment threads,
 * built CONCURRENTLY. It stays empty for tenants without named conversations. Idempotent,
 * including after an interrupted build that left an invalid index behind.
 */
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const INDEX = 'comment_threads_conversation_idx';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await ensureConcurrentIndex(knex, INDEX,
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON comment_threads (tenant, conversation_id) WHERE conversation_id IS NOT NULL`);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
};
