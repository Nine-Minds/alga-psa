import { builtWorkflowPayload } from '@alga-psa/event-schemas';
import { findBuiltInExternalSystem, renderExternalLinkUrl, type IExternalEntityLink } from '@alga-psa/types';

/**
 * Pure payload builders for the external link events of tickets, projects and project tasks. The envelope
 * (tenant, time, actor) is added by `publishWorkflowEvent`. The emitter contract test
 * (server/src/test/unit/workflow-event-contracts) calls these exact functions.
 */

export type ExternalLinkChange = 'ADDED' | 'UPDATED' | 'REMOVED';

/** The workflow run behind a change, for the trigger loop guard. */
export type ExternalLinkProvenance = { workflowRunId: string; workflowLineage: string[] };

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(value as string | Date);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function linkFields(row: IExternalEntityLink, userId: string | null, provenance?: ExternalLinkProvenance) {
  return {
    linkId: row.link_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    system: row.system,
    externalId: row.external_id,
    externalParentId: row.external_parent_id ?? null,
    realm: row.realm ?? null,
    // A custom system's own address template is tenant data, so those links carry only an explicit URL.
    url: renderExternalLinkUrl(findBuiltInExternalSystem(row.system), row),
    title: row.title ?? null,
    relationship: row.relationship,
    externalStatus: row.external_status ?? null,
    externalUpdatedAt: isoOrNull(row.external_updated_at),
    ...(userId ? { userId } : {}),
    ...provenance,
  };
}

export function buildTicketExternalLinkPayload<T extends `TICKET_EXTERNAL_LINK_${ExternalLinkChange}`>(
  eventType: T,
  row: IExternalEntityLink,
  userId: string | null,
  provenance?: ExternalLinkProvenance,
) {
  return builtWorkflowPayload(eventType, { ticketId: row.ticket_id, ...linkFields(row, userId, provenance) });
}

export function buildProjectExternalLinkPayload<T extends `PROJECT_EXTERNAL_LINK_${ExternalLinkChange}`>(
  eventType: T,
  row: IExternalEntityLink,
  userId: string | null,
  provenance?: ExternalLinkProvenance,
) {
  return builtWorkflowPayload(eventType, { projectId: row.project_id, ...linkFields(row, userId, provenance) });
}

export function buildProjectTaskExternalLinkPayload<T extends `PROJECT_TASK_EXTERNAL_LINK_${ExternalLinkChange}`>(
  eventType: T,
  row: IExternalEntityLink,
  userId: string | null,
  provenance?: ExternalLinkProvenance,
) {
  return builtWorkflowPayload(eventType, {
    projectId: row.project_id,
    taskId: row.task_id,
    ...linkFields(row, userId, provenance),
  });
}
