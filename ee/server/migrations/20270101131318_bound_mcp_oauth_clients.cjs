'use strict';

const { resolve } = require('node:path');
const { ensureConcurrentIndex } = require(require.resolve('./utils/ensureConcurrentIndex.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

const EXPIRY_INDEX = 'mcp_oauth_clients_expiry_seen_idx';
const ACTIVE_GRANT_INDEX = 'mcp_oauth_active_grant_client_idx';

// CREATE INDEX CONCURRENTLY cannot run inside a transaction.
exports.config = { transaction: false };

// Both tables are instance-wide, coordinator-local tables under Citus.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('mcp_oauth_clients', 'expires_at'))) {
    await knex.schema.alterTable('mcp_oauth_clients', (table) => {
      table.timestamp('expires_at', { useTz: true }).nullable();
    });
  }
  await ensureConcurrentIndex(knex, EXPIRY_INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${EXPIRY_INDEX}
    ON mcp_oauth_clients (expires_at, last_seen_at)
  `);
  await ensureConcurrentIndex(knex, ACTIVE_GRANT_INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ACTIVE_GRANT_INDEX}
    ON mcp_oauth_grants (client_id)
    WHERE revoked_at IS NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${ACTIVE_GRANT_INDEX}`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${EXPIRY_INDEX}`);
  if (await knex.schema.hasColumn('mcp_oauth_clients', 'expires_at')) {
    await knex.schema.alterTable('mcp_oauth_clients', (table) => {
      table.dropColumn('expires_at');
    });
  }
};
