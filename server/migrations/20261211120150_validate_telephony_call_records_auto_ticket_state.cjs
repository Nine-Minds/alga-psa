'use strict';

/**
 * Finishes 20261211120100_telephony_call_records_auto_ticket_state on the
 * populated telephony_call_records table without blocking call ingestion:
 *   - validates telephony_call_records_auto_ticket_state_check, added NOT VALID
 *     there (every existing row is null, so validation passes);
 *   - builds the partial (tenant, auto_ticket_state) index CONCURRENTLY, which
 *     is what the per-tenant deferred-auto-ticket sweep scans.
 *
 * Runs outside a transaction: CREATE INDEX CONCURRENTLY cannot run in one, and
 * VALIDATE scans under SHARE UPDATE EXCLUSIVE while reads and writes continue.
 */

const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

exports.config = { transaction: false };

const TABLE_NAME = 'telephony_call_records';
const COLUMN = 'auto_ticket_state';
const CHECK = `${TABLE_NAME}_${COLUMN}_check`;
const INDEX = `idx_${TABLE_NAME}_deferred_auto_ticket`;

async function needsValidation(knex) {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [CHECK, TABLE_NAME]
  );
  return rows.length > 0 && !rows[0].convalidated;
}

exports.up = async function up(knex) {
  if (await needsValidation(knex)) {
    await knex.raw(`ALTER TABLE ${TABLE_NAME} VALIDATE CONSTRAINT ${CHECK}`);
  }

  await ensureConcurrentIndex(
    knex,
    INDEX,
    `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON ${TABLE_NAME} (tenant, ${COLUMN})
    WHERE ${COLUMN} = 'deferred'
  `
  );
};

exports.down = async function down(knex) {
  // A validated constraint is not un-validated; 20261211120100.down drops it.
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
};
