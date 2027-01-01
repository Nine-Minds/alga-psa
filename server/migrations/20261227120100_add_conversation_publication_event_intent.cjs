'use strict';

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

exports.up = (knex) => inLockBoundedTransaction(knex, (trx) => trx.raw(`
  ALTER TABLE conversation_message_publications
    ADD COLUMN IF NOT EXISTS workflow_event_payload jsonb,
    ADD COLUMN IF NOT EXISTS workflow_event_due_at timestamptz
`));

exports.down = (knex) => inLockBoundedTransaction(knex, (trx) => trx.raw(`
  ALTER TABLE conversation_message_publications
    DROP COLUMN IF EXISTS workflow_event_payload,
    DROP COLUMN IF EXISTS workflow_event_due_at
`));
