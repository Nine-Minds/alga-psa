import type { Knex } from 'knex';
import { getConnection, registerAfterCommit } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  TICKET_LINK_ENTITY_TYPES,
  isCustomExternalSystemKey,
  resolveExternalSystem,
  type ExternalEntityLinkEntityType,
  type IExternalEntityLink,
  type ITenantExternalSystem,
} from '@alga-psa/types';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '../../lib/ticketActivity';
import {
  buildProjectExternalLinkPayload,
  buildProjectTaskExternalLinkPayload,
  buildTicketExternalLinkPayload,
  type ExternalLinkChange,
} from '../../lib/externalLinks/externalLinkWorkflowEventPayloads';
import {
  applyExternalLinkUpdate,
  deleteExternalLinkRow,
  insertExternalLink,
  isExternalLinkChanged,
  loadTenantExternalSystems,
  lockExternalLink,
  prepareExternalLinkFor,
  type ExternalLinkFields,
  type LinkOwnerTarget,
  type UpdateExternalLinkPatch,
} from './externalLinkPersistence';

/**
 * What happens around a link write, whatever the link is on: who did it, the ticket timeline entry, the
 * lifecycle event, and the link changes trusted server code makes without a user.
 */

/**
 * Who changes a link from trusted server code. `integration` is an outside system acting on its own;
 * `workflow` carries its run, which the trigger loop guard reads from the event.
 */
export type ExternalLinkActor =
  | { type: 'system' }
  | { type: 'integration'; name: string }
  | { type: 'user'; userId: string }
  | { type: 'workflow'; userId: string; runId: string; workflowId: string; lineage: string[] };

function actorUserId(actor: ExternalLinkActor): string | null {
  return actor.type === 'user' || actor.type === 'workflow' ? actor.userId : null;
}

function ticketActivityActor(actor: ExternalLinkActor): Parameters<typeof writeTicketActivity>[1]['actor'] {
  switch (actor.type) {
    case 'user':
      return { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: actor.userId };
    case 'workflow':
      return { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: actor.userId };
    case 'integration':
      return { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM, displayName: actor.name };
    case 'system':
      return { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM };
  }
}

/** The ticket timeline entry for a link that appeared or went away. Projects keep no such timeline. */
async function writeTicketLinkActivity(
  trx: Knex.Transaction,
  tenant: string,
  row: IExternalEntityLink,
  systems: readonly ITenantExternalSystem[],
  eventType: typeof TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_ADDED | typeof TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_REMOVED,
  actor: ExternalLinkActor,
): Promise<void> {
  if (!row.ticket_id) return;
  const definition = resolveExternalSystem(systems, row.system);
  await writeTicketActivity(trx, {
    tenant,
    ticketId: row.ticket_id,
    eventType,
    entityType: TICKET_ACTIVITY_ENTITY.SYSTEM,
    entityId: row.link_id,
    actor: ticketActivityActor(actor),
    source: TICKET_ACTIVITY_SOURCE.EXTERNAL_LINK,
    occurredAt: new Date().toISOString(),
    details: {
      system: row.system,
      system_label: definition?.label ?? row.system,
      system_label_key: definition?.labelKey,
      external_id: row.external_id,
      realm: row.realm ?? null,
      relationship: row.relationship,
      entity_type: row.entity_type,
      portal_visible: row.portal_visible === true,
      ...(row.title ? { title: row.title } : {}),
    },
  });
}

/**
 * Create the links an entity is created with, in the entity's own transaction. Each ticket-side link gets
 * its timeline entry here too; events are published by the caller only after the transaction commits
 * (`queueExternalLinkEvent`). Any conflict (a second origin, a duplicate external record, an unusable
 * destination) throws and rolls the whole entity creation back.
 */
export async function persistExternalLinksForOwner(
  trx: Knex.Transaction,
  tenant: string,
  links: ReadonlyArray<{ target: LinkOwnerTarget; fields: ExternalLinkFields }>,
  actor: ExternalLinkActor,
): Promise<IExternalEntityLink[]> {
  if (links.length === 0) return [];
  const systems = await loadTenantExternalSystems(trx, tenant);
  const inserted: IExternalEntityLink[] = [];
  for (const { target, fields } of links) {
    // Imports and inline entity creation never share links; use an authorized explicit link mutation.
    const prepared = await prepareExternalLinkFor(trx, tenant, target, { ...fields, portal_visible: false });
    const row = await insertExternalLink(trx, tenant, prepared, actorUserId(actor));
    await writeTicketLinkActivity(trx, tenant, row, systems, TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_ADDED, actor);
    inserted.push(row);
  }
  return inserted;
}

/**
 * Publish a link lifecycle event after the write transaction commits. The link's own type decides which
 * family it belongs to. Best effort: a broker outage must not roll back a persisted link.
 */
export async function publishExternalLinkChange(
  change: ExternalLinkChange,
  tenant: string,
  row: IExternalEntityLink,
  actor: ExternalLinkActor,
): Promise<void> {
  const userId = actorUserId(actor);
  const ctx = {
    tenantId: tenant,
    occurredAt: new Date().toISOString(),
    actor: userId ? { actorType: 'USER' as const, actorUserId: userId } : { actorType: 'SYSTEM' as const },
  };
  const provenance = actor.type === 'workflow'
    ? { workflowRunId: actor.runId, workflowLineage: [...actor.lineage, actor.workflowId] }
    : undefined;
  try {
    const systems = await loadLinkEventSystems(tenant, row);
    if (isTicketLinkType(row.entity_type)) {
      const eventType = `TICKET_EXTERNAL_LINK_${change}` as const;
      await publishWorkflowEvent({ eventType, payload: buildTicketExternalLinkPayload(eventType, row, systems, userId, provenance), ctx });
    } else if (row.entity_type === 'project') {
      const eventType = `PROJECT_EXTERNAL_LINK_${change}` as const;
      await publishWorkflowEvent({ eventType, payload: buildProjectExternalLinkPayload(eventType, row, systems, userId, provenance), ctx });
    } else {
      const eventType = `PROJECT_TASK_EXTERNAL_LINK_${change}` as const;
      await publishWorkflowEvent({ eventType, payload: buildProjectTaskExternalLinkPayload(eventType, row, systems, userId, provenance), ctx });
    }
  } catch (error) {
    console.error('[externalLinks] failed to publish event', { change, linkId: row.link_id, entityType: row.entity_type, error });
  }
}

/** Only a custom system's address pattern lives in the database. A failed read costs the event its address, not its delivery. */
async function loadLinkEventSystems(tenant: string, row: IExternalEntityLink): Promise<ITenantExternalSystem[]> {
  if (!isCustomExternalSystemKey(row.system)) return [];
  try {
    return await loadTenantExternalSystems(await getConnection(tenant), tenant);
  } catch (error) {
    console.error('[externalLinks] failed to load external systems for event', { linkId: row.link_id, system: row.system, error });
    return [];
  }
}

function isTicketLinkType(entityType: ExternalEntityLinkEntityType): boolean {
  return (TICKET_LINK_ENTITY_TYPES as readonly string[]).includes(entityType);
}

/** Publish once the transaction that owns the write commits; a rollback announces nothing. */
export function queueExternalLinkEvent(
  trx: Knex.Transaction,
  change: ExternalLinkChange,
  tenant: string,
  row: IExternalEntityLink,
  actor: ExternalLinkActor,
): void {
  registerAfterCommit(
    trx,
    () => publishExternalLinkChange(change, tenant, row, actor),
    `EXTERNAL_LINK_${change} ${row.entity_type}=${row.entity_id} link=${row.link_id}`,
  );
}

/*
 * Link changes by trusted server code (a connector, a job, an inbound webhook) for which no user can be
 * asked for permission. They never run on behalf of a request without their own authorization, so do not
 * export them from a `'use server'` module. Each runs in the caller's transaction and announces itself
 * after commit.
 */

export async function addExternalLinkAsActor(
  trx: Knex.Transaction,
  tenant: string,
  target: LinkOwnerTarget,
  fields: Omit<ExternalLinkFields, 'portal_visible'>,
  actor: ExternalLinkActor,
): Promise<IExternalEntityLink> {
  const [row] = await persistExternalLinksForOwner(trx, tenant, [{ target, fields }], actor);
  queueExternalLinkEvent(trx, 'ADDED', tenant, row, actor);
  return row;
}

/** Keeps `external_status`, `external_updated_at` and `last_synced_at` current; sharing stays a person's decision. */
export async function updateExternalLinkAsActor(
  trx: Knex.Transaction,
  tenant: string,
  linkId: string,
  patch: Omit<UpdateExternalLinkPatch, 'portal_visible'>,
  actor: ExternalLinkActor,
): Promise<IExternalEntityLink> {
  const existing = await lockExternalLink(trx, tenant, linkId);
  const row = await applyExternalLinkUpdate(trx, tenant, existing, patch);
  if (isExternalLinkChanged(existing, row)) queueExternalLinkEvent(trx, 'UPDATED', tenant, row, actor);
  return row;
}

export async function removeExternalLinkAsActor(
  trx: Knex.Transaction,
  tenant: string,
  linkId: string,
  actor: ExternalLinkActor,
): Promise<IExternalEntityLink> {
  const existing = await lockExternalLink(trx, tenant, linkId);
  await deleteExternalLinkRow(trx, tenant, linkId);
  await writeTicketLinkActivity(
    trx, tenant, existing, await loadTenantExternalSystems(trx, tenant), TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_REMOVED, actor,
  );
  queueExternalLinkEvent(trx, 'REMOVED', tenant, existing, actor);
  return existing;
}
