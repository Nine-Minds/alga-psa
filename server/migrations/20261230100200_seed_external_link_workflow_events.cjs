'use strict';

/**
 * Makes the external link events of tickets, projects and project tasks available as workflow triggers.
 * Mirrors WORKFLOW_EVENT_CATALOG in packages/event-schemas/src/workflowEventCatalog.ts;
 * server/src/test/infrastructure/workflowEventCatalogParity.test.ts keeps the two in step.
 */

const EVENTS = [
  ['TICKET_EXTERNAL_LINK_ADDED', 'Ticket External Link Added', 'An external record is linked to a ticket or one of its comments.', 'Tickets', 'payload.TicketExternalLinkAdded.v1'],
  ['TICKET_EXTERNAL_LINK_UPDATED', 'Ticket External Link Updated', 'An external link on a ticket or one of its comments is changed, including its external status.', 'Tickets', 'payload.TicketExternalLinkUpdated.v1'],
  ['TICKET_EXTERNAL_LINK_REMOVED', 'Ticket External Link Removed', 'An external link is removed from a ticket or one of its comments.', 'Tickets', 'payload.TicketExternalLinkRemoved.v1'],
  ['PROJECT_EXTERNAL_LINK_ADDED', 'Project External Link Added', 'An external record is linked to a project.', 'Projects', 'payload.ProjectExternalLinkAdded.v1'],
  ['PROJECT_EXTERNAL_LINK_UPDATED', 'Project External Link Updated', 'An external link on a project is changed, including its external status.', 'Projects', 'payload.ProjectExternalLinkUpdated.v1'],
  ['PROJECT_EXTERNAL_LINK_REMOVED', 'Project External Link Removed', 'An external link is removed from a project.', 'Projects', 'payload.ProjectExternalLinkRemoved.v1'],
  ['PROJECT_TASK_EXTERNAL_LINK_ADDED', 'Project Task External Link Added', 'An external record is linked to a project task or one of its comments.', 'Projects', 'payload.ProjectTaskExternalLinkAdded.v1'],
  ['PROJECT_TASK_EXTERNAL_LINK_UPDATED', 'Project Task External Link Updated', 'An external link on a project task or one of its comments is changed, including its external status.', 'Projects', 'payload.ProjectTaskExternalLinkUpdated.v1'],
  ['PROJECT_TASK_EXTERNAL_LINK_REMOVED', 'Project Task External Link Removed', 'An external link is removed from a project task or one of its comments.', 'Projects', 'payload.ProjectTaskExternalLinkRemoved.v1'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('system_event_catalog'))) return;

  // Literal timestamp: Citus rejects non-IMMUTABLE functions in ON CONFLICT DO UPDATE SET.
  const now = new Date().toISOString();

  for (const [eventType, name, description, category, payloadSchemaRef] of EVENTS) {
    // migration-lint: allow 5 - upserts nine event-catalog rows; bounded by the literal EVENTS list, not by table size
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
