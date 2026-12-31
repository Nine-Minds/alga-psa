'use strict';

/**
 * Registers ASSET_CHECKIN_DUE in system_event_catalog (plan 2026-11-09-asset-checkout-parity, S28 / F029).
 * Emitted by the asset.checkin_due date source (reminder, due and overdue phases); its overdue phase is the source of
 * the checkout.overdue webhook.
 * Mirrors WORKFLOW_EVENT_CATALOG in packages/event-schemas/src/workflowEventCatalog.ts; the integration-lane parity test
 * (server/src/test/infrastructure/workflowEventCatalogParity.test.ts) keeps the two in step.
 * Idempotent upsert keyed on event_type; no new constraints.
 */

const EVENTS = [
  [
    'ASSET_CHECKIN_DUE',
    'Asset Check-in Due',
    'An open checkout reached its reminder lead time, its expected check-in date, or became overdue (phase reminder, due or overdue). Published by the hourly date-trigger scan, once per checkout, phase and expected check-in.',
    'Assets',
    'payload.AssetCheckinDueEvent.v1',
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
