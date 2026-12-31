'use strict';

/**
 * Registers CHECKOUT_CHECKIN_REQUESTED in system_event_catalog
 * (plan 2026-11-09-asset-checkout-parity, S24 / PRD A11 strict custody).
 * Mirrors WORKFLOW_EVENT_CATALOG in packages/event-schemas/src/workflowEventCatalog.ts;
 * the integration-lane parity test (server/src/test/infrastructure/workflowEventCatalogParity.test.ts)
 * keeps the two in step.
 */

const EVENTS = [
  [
    'CHECKOUT_CHECKIN_REQUESTED',
    'Checkout Check-in Requested',
    'The user holding an open checkout asked another authorized user to check it in.',
    'Assets',
    'payload.CheckoutCheckinRequested.v1',
  ],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('system_event_catalog'))) return;
  if (!(await knex.schema.hasColumn('system_event_catalog', 'payload_schema_ref'))) return;

  // Literal timestamp: Citus rejects non-IMMUTABLE functions in ON CONFLICT DO UPDATE SET.
  const now = new Date().toISOString();

  for (const [eventType, name, description, category, payloadSchemaRef] of EVENTS) {
    // migration-lint: allow 5 - seeds one event-catalog row via upsert; row count is bounded by the literal EVENTS list, not by table size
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
      [eventType, name, description, category, payloadSchemaRef, now, now, now],
    );
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('system_event_catalog'))) return;
  await knex('system_event_catalog')
    .whereIn(
      'event_type',
      EVENTS.map(([eventType]) => eventType),
    )
    .del();
};
