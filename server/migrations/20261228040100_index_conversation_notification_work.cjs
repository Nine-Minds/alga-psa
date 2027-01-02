'use strict';

const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');
const INDEX = 'conversation_message_events_notification_due_idx';

exports.config = { transaction: false };
exports.up = (knex) => ensureConcurrentIndex(knex, INDEX, `
  CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
  ON conversation_message_events (notification_due_at, tenant, comment_id)
  WHERE notification_due_at IS NOT NULL
`);
exports.down = (knex) => knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
