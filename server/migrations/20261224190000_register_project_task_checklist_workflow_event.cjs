'use strict';

/**
 * Makes PROJECT_TASK_CHECKLIST_UPDATED (checklist items of a task are added, changed, ticked off or removed)
 * available as a workflow trigger.
 * Mirrors WORKFLOW_EVENT_CATALOG in packages/event-schemas/src/workflowEventCatalog.ts;
 * server/src/test/infrastructure/workflowEventCatalogParity.test.ts keeps the two in step.
 */

const EVENTS = [
  ['PROJECT_TASK_CHECKLIST_UPDATED', 'Project Task Checklist Updated', 'Checklist items of a project task are added, changed, completed or removed.', 'Projects', 'payload.ProjectTaskChecklistUpdated.v1'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('system_event_catalog'))) return;

  // Literal timestamp: Citus rejects non-IMMUTABLE functions in ON CONFLICT DO UPDATE SET.
  const now = new Date().toISOString();

  for (const [eventType, name, description, category, payloadSchemaRef] of EVENTS) {
    // migration-lint: allow 5 - upserts one event-catalog row; bounded by the literal EVENTS list, not by table size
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
  await knex('system_event_catalog').whereIn('event_type', EVENTS.map(([eventType]) => eventType)).del();
};
