'use strict';

const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const INDEX = 'idx_telephony_call_artifacts_document';

// CREATE INDEX CONCURRENTLY cannot run inside a transaction.
exports.config = { transaction: false };

exports.up = async function (knex) {
  // Document lists and authorization look up call media by document.
  await ensureConcurrentIndex(knex, INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON telephony_call_artifacts (tenant, document_id)
    WHERE document_id IS NOT NULL
  `);
};

exports.down = async function (knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
};
