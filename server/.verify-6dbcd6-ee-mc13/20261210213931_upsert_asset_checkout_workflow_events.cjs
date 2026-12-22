'use strict';

/**
 * Registers ASSET_CHECKED_OUT, ASSET_CHECKED_IN, CHECKOUT_ACCEPTED, and CHECKOUT_DECLINED
 * in system_event_catalog (plan 2026-11-09-asset-checkout-parity, F015).
 * Mirrors WORKFLOW_EVENT_CATALOG in packages/event-schemas/src/workflowEventCatalog.ts;
 * the integration-lane parity test (server/src/test/infrastructure/workflowEventCatalogParity.test.ts)
 * keeps the two in step.
 */

const EVENTS = [
  [
    'ASSET_CHECKED_OUT',
    'Asset Checked Out',
    'An asset or holdable item was checked out to a contact, MSP user, location, asset, or client holder.',
    'Assets',
    'payload.AssetCheckedOut.v1',
  ],
  [
    'ASSET_CHECKED_IN',
    'Asset Checked In',
    'A checked-out asset or holdable item was checked back in from its holder.',
    'Assets',
    'payload.AssetCheckedIn.v1',
  ],
  [
    'CHECKOUT_ACCEPTED',
    'Checkout Accepted',
    'A holder accepted a checkout agreement through an email link, client portal, or MSP-recorded confirmation.',
    'Assets',
    'payload.CheckoutAccepted.v1',
  ],
  [
    'CHECKOUT_DECLINED',
    'Checkout Declined',
    'A holder declined a checkout agreement through an email link, client portal, or MSP-recorded response.',
    'Assets',
    'payload.CheckoutDeclined.v1',
  ],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('system_event_catalog'))) return;
  if (!(await knex.schema.hasColumn('system_event_catalog', 'payload_schema_ref'))) return;

  // Literal timestamp: Citus rejects non-IMMUTABLE functions in ON CONFLICT DO UPDATE SET.
  const now = new Date().toISOString();

  for (const [eventType, name, description, category, payloadSchemaRef] of EVENTS) {
    // migration-lint: allow 5 - seeds four event-catalog rows via upsert; row count is bounded by the literal EVENTS list, not by table size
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
