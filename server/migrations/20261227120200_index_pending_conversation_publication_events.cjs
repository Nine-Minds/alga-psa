'use strict';

const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');
const INDEX = 'conversation_publications_workflow_event_due_idx';

exports.config = { transaction: false };

exports.up = (knex) => ensureConcurrentIndex(knex, INDEX, `
  CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
  ON conversation_message_publications (workflow_event_due_at, tenant, operation_id)
  WHERE workflow_event_due_at IS NOT NULL
`);

exports.down = (knex) => knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
