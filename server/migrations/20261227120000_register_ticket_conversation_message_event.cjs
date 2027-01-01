'use strict';

const EVENT_TYPE = 'TICKET_CONVERSATION_MESSAGE_ADDED';

exports.up = async function up(knex) {
  const now = new Date().toISOString();
  // migration-lint: allow R5 - bounded upsert of one system event type
  await knex.raw(
    `
    INSERT INTO system_event_catalog (event_id, event_type, name, description, category, payload_schema_ref, created_at, updated_at)
    VALUES (gen_random_uuid(), ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz)
    ON CONFLICT (event_type) DO UPDATE SET
      name = EXCLUDED.name,
      description = EXCLUDED.description,
      category = EXCLUDED.category,
      payload_schema_ref = EXCLUDED.payload_schema_ref,
      updated_at = ?::timestamptz
    `,
    [
      EVENT_TYPE,
      'Ticket Conversation Message Added',
      'A message is published in a named ticket conversation.',
      'Tickets',
      'payload.TicketConversationMessageAdded.v1',
      now, now, now,
    ],
  );
};

exports.down = async function down(knex) {
  await knex('system_event_catalog').where({ event_type: EVENT_TYPE }).del();
};
