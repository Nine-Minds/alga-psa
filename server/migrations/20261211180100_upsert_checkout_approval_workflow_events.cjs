'use strict';

/**
 * Registers CHECKOUT_REQUESTED, CHECKOUT_APPROVED, and CHECKOUT_REJECTED
 * in system_event_catalog (plan 2026-11-09-asset-checkout-parity, S24 / F089–F091).
 * Mirrors WORKFLOW_EVENT_CATALOG in packages/event-schemas/src/workflowEventCatalog.ts;
 * the integration-lane parity test (server/src/test/infrastructure/workflowEventCatalogParity.test.ts)
 * keeps the two in step.
 */

const EVENTS = [
  [
    'CHECKOUT_REQUESTED',
    'Checkout Requested',
    'A checkout of an asset, license seat, or accessory product was requested and awaits approval.',
    'Assets',
    'payload.CheckoutRequested.v1',
  ],
  [
    'CHECKOUT_APPROVED',
    'Checkout Approved',
    'A requested checkout was approved by another authorized user and opened.',
    'Assets',
    'payload.CheckoutApproved.v1',
  ],
  [
    'CHECKOUT_REJECTED',
    'Checkout Rejected',
    'A requested checkout was rejected and closed without opening.',
    'Assets',
    'payload.CheckoutRejected.v1',
  ],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('system_event_catalog'))) return;
  if (!(await knex.schema.hasColumn('system_event_catalog', 'payload_schema_ref'))) return;

  // Literal timestamp: Citus rejects non-IMMUTABLE functions in ON CONFLICT DO UPDATE SET.
  const now = new Date().toISOString();

  for (const [eventType, name, description, category, payloadSchemaRef] of EVENTS) {
    // migration-lint: allow 5 - seeds three event-catalog rows via upsert; row count is bounded by the literal EVENTS list, not by table size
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
