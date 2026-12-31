import logger from '@alga-psa/core/logger';
import type { Event, EventType } from '@alga-psa/event-schemas';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

import { getEventBus } from '../index';
import { allIndexers, getIndexer } from '@alga-psa/search';
import { deleteSearchDoc, upsertSearchDoc } from '@alga-psa/search/upsert';
import type { EntityIndexer, SearchObjectType } from '@alga-psa/types';
import {
  INBOUND_OUTBOX_EVENT_TYPES,
  withInboundOutboxDelivery,
  newInboundDeliveryOwner,
} from '@alga-psa/shared/services/email/inboundEmailConsumerDedupe';

/** Stable ledger consumer id for the search index subscriber. */
const INBOUND_OUTBOX_SEARCH_INDEX_CONSUMER = 'search-index';

let isRegistered = false;
let subscribedEventTypes: EventType[] = [];

const OBJECT_ID_FIELDS: Record<SearchObjectType, string[]> = {
  client: ['clientId', 'client_id'],
  contact: ['contactNameId', 'contact_name_id', 'contactId', 'contact_id'],
  user: ['userId', 'user_id'],
  ticket: ['ticketId', 'ticket_id'],
  ticket_comment: ['commentId', 'comment_id'],
  project: ['projectId', 'project_id'],
  project_phase: ['phaseId', 'phase_id'],
  project_task: ['taskId', 'task_id'],
  project_task_comment: ['taskCommentId', 'task_comment_id', 'commentId', 'comment_id'],
  asset: ['assetId', 'asset_id'],
  sales_order: ['soId', 'so_id'],
  purchase_order: ['poId', 'po_id'],
  stock_unit: ['unitId', 'unit_id'],
  invoice: ['invoiceId', 'invoice_id'],
  invoice_item: ['itemId', 'item_id', 'invoiceItemId', 'invoice_item_id'],
  invoice_annotation: ['annotationId', 'annotation_id'],
  contract: ['contractId', 'contract_id'],
  client_contract: ['clientContractId', 'client_contract_id'],
  document: ['documentId', 'document_id'],
  kb_article: ['articleId', 'article_id'],
  service_catalog: ['serviceId', 'service_id'],
  service_request_submission: ['submissionId', 'submission_id'],
  service_request_definition: ['definitionId', 'definition_id'],
  workflow_task: ['taskId', 'task_id'],
  interaction: ['interactionId', 'interaction_id'],
  schedule_entry: ['entryId', 'entry_id', 'scheduleEntryId', 'schedule_entry_id'],
  time_entry: ['timeEntryId', 'time_entry_id', 'entryId', 'entry_id'],
  board: ['boardId', 'board_id'],
  category: ['categoryId', 'category_id'],
  tag: ['tagId', 'tag_id'],
  status: ['statusId', 'status_id'],
};

const CASCADE_BATCH_SIZE = 500;

function tenantScopedTable<Row extends object>(
  knex: Knex,
  tenant: string,
  tableExpression: string,
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(knex, tenant).table<Row>(tableExpression);
}

function buildIndexersByEvent(): Map<EventType, EntityIndexer[]> {
  const byEvent = new Map<EventType, EntityIndexer[]>();

  for (const indexer of allIndexers()) {
    for (const eventType of indexer.sourceEvents as readonly EventType[]) {
      const existing = byEvent.get(eventType) ?? [];
      existing.push(indexer);
      byEvent.set(eventType, existing);
    }
  }

  return byEvent;
}

export function resolveSearchIndexersForEvent(eventType: EventType): EntityIndexer[] {
  return buildIndexersByEvent().get(eventType) ?? [];
}

export function getSearchIndexSubscriberEventTypes(): EventType[] {
  return [...buildIndexersByEvent().keys()];
}

function payloadRecord(event: Event): Record<string, unknown> {
  return event.payload && typeof event.payload === 'object'
    ? event.payload as Record<string, unknown>
    : {};
}

function extractTenant(event: Event): string | undefined {
  const payload = payloadRecord(event);
  const value = payload.tenantId ?? payload.tenant;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function extractObjectId(event: Event, objectType: SearchObjectType): string | undefined {
  const payload = payloadRecord(event);

  for (const field of OBJECT_ID_FIELDS[objectType]) {
    const value = payload[field];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }

  return undefined;
}

function extractLocationId(event: Event): string | undefined {
  const payload = payloadRecord(event);
  for (const field of ['locationId', 'location_id']) {
    const value = payload[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function isDeleteEvent(eventType: EventType): boolean {
  return eventType.endsWith('_DELETED') || eventType === 'TAG_DEFINITION_DELETED';
}

export function isSearchIndexLiveEnabled(): boolean {
  return process.env.SEARCH_INDEX_LIVE === 'true';
}

async function reindexTicketComments(knex: Knex, tenant: string, ticketId: string): Promise<number> {
  const commentIndexer = getIndexer('ticket_comment');
  if (!commentIndexer) {
    logger.warn('[SearchIndexSubscriber] Ticket comment indexer is not registered');
    return 0;
  }

  const rows = await tenantScopedTable<{ comment_id: string }>(knex, tenant, 'comments')
    .select('comment_id')
    .where('ticket_id', ticketId)
    .orderBy('comment_id', 'asc');

  for (const row of rows) {
    const doc = await commentIndexer.loadOne(knex, tenant, row.comment_id);
    if (doc) {
      await upsertSearchDoc(knex, doc);
    } else {
      // Deleted/unpublished comments must not linger in the index.
      await deleteSearchDoc(knex, tenant, 'ticket_comment', row.comment_id);
    }
  }

  return rows.length;
}

/**
 * A contact's indexed subtitle and body carry its locations' names and cities, so renaming or
 * deactivating a location leaves every linked contact stale in the index — "warehouse" would keep
 * finding people at a site now called Depot. Re-index them the way a renamed ticket re-indexes its
 * comments. (A delete cannot reach here: contact_locations is ON DELETE RESTRICT, so a location
 * with links cannot be deleted at all.)
 */
async function reindexContactsAtLocation(knex: Knex, tenant: string, locationId: string): Promise<number> {
  const contactIndexer = getIndexer('contact');
  if (!contactIndexer) {
    logger.warn('[SearchIndexSubscriber] Contact indexer is not registered');
    return 0;
  }

  const rows = await tenantScopedTable<{ contact_name_id: string }>(knex, tenant, 'contact_locations')
    .select('contact_name_id')
    .where('location_id', locationId)
    .orderBy('contact_name_id', 'asc');

  for (const row of rows) {
    const doc = await contactIndexer.loadOne(knex, tenant, row.contact_name_id);
    if (doc) {
      await upsertSearchDoc(knex, doc);
    } else {
      await deleteSearchDoc(knex, tenant, 'contact', row.contact_name_id);
    }
  }

  return rows.length;
}

async function reindexProjectTaskComments(knex: Knex, tenant: string, taskId: string): Promise<number> {
  const commentIndexer = getIndexer('project_task_comment');
  if (!commentIndexer) {
    logger.warn('[SearchIndexSubscriber] Project task comment indexer is not registered');
    return 0;
  }

  // Task-comment rows denormalize the parent task's project_id (and task name)
  // into their URL/title. When a task is renamed or moved between phases —
  // possibly into a different project — those comments go stale until the
  // daily reconcile unless we re-index them here.
  const rows = await tenantScopedTable<{ task_comment_id: string }>(knex, tenant, 'project_task_comments')
    .select('task_comment_id')
    .where('task_id', taskId)
    .orderBy('task_comment_id', 'asc');

  for (const row of rows) {
    const doc = await commentIndexer.loadOne(knex, tenant, row.task_comment_id);
    if (doc) {
      await upsertSearchDoc(knex, doc);
    } else {
      // Deleted/unpublished comments must not linger in the index.
      await deleteSearchDoc(knex, tenant, 'project_task_comment', row.task_comment_id);
    }
  }

  return rows.length;
}

async function reindexInvoiceChildren(knex: Knex, tenant: string, invoiceId: string): Promise<{
  items: number;
  annotations: number;
}> {
  const itemIndexer = getIndexer('invoice_item');
  const annotationIndexer = getIndexer('invoice_annotation');
  let items = 0;
  let annotations = 0;

  if (itemIndexer) {
    const rows = await tenantScopedTable<{ item_id: string }>(knex, tenant, 'invoice_items')
      .select('item_id')
      .where('invoice_id', invoiceId)
      .orderBy('item_id', 'asc');

    for (const row of rows) {
      const doc = await itemIndexer.loadOne(knex, tenant, row.item_id);
      if (doc) {
        await upsertSearchDoc(knex, doc);
      }
    }
    items = rows.length;
  } else {
    logger.warn('[SearchIndexSubscriber] Invoice item indexer is not registered');
  }

  if (annotationIndexer) {
    const rows = await tenantScopedTable<{ annotation_id: string }>(
      knex,
      tenant,
      'invoice_annotations',
    )
      .select('annotation_id')
      .where('invoice_id', invoiceId)
      .orderBy('annotation_id', 'asc');

    for (const row of rows) {
      const doc = await annotationIndexer.loadOne(knex, tenant, row.annotation_id);
      if (doc) {
        await upsertSearchDoc(knex, doc);
      }
    }
    annotations = rows.length;
  } else {
    logger.warn('[SearchIndexSubscriber] Invoice annotation indexer is not registered');
  }

  return { items, annotations };
}

async function reindexProjectChildren(knex: Knex, tenant: string, projectId: string): Promise<{
  phases: number;
  tasks: number;
  taskComments: number;
}> {
  const phaseIndexer = getIndexer('project_phase');
  const taskIndexer = getIndexer('project_task');
  const taskCommentIndexer = getIndexer('project_task_comment');
  let phases = 0;
  let tasks = 0;
  let taskComments = 0;

  if (phaseIndexer) {
    let cursor: string | undefined;
    while (true) {
      const query = tenantScopedTable<{ phase_id: string }>(knex, tenant, 'project_phases')
        .select('phase_id')
        .where('project_id', projectId)
        .orderBy('phase_id', 'asc')
        .limit(CASCADE_BATCH_SIZE);

      if (cursor) {
        query.andWhere('phase_id', '>', cursor);
      }

      const rows = await query;
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const doc = await phaseIndexer.loadOne(knex, tenant, row.phase_id);
        if (doc) {
          await upsertSearchDoc(knex, doc);
        }
      }

      phases += rows.length;
      cursor = rows[rows.length - 1]?.phase_id;
      if (rows.length < CASCADE_BATCH_SIZE) {
        break;
      }
    }
  } else {
    logger.warn('[SearchIndexSubscriber] Project phase indexer is not registered');
  }

  if (taskIndexer) {
    let cursor: string | undefined;
    while (true) {
      const db = tenantDb(knex, tenant);
      const query = db.table<{ task_id: string }>('project_tasks as pt')
        .select('pt.task_id')
        .where('pp.project_id', projectId)
        .orderBy('pt.task_id', 'asc')
        .limit(CASCADE_BATCH_SIZE);
      db.tenantJoin(query, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');

      if (cursor) {
        query.andWhere('pt.task_id', '>', cursor);
      }

      const rows = await query;
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const doc = await taskIndexer.loadOne(knex, tenant, row.task_id);
        if (doc) {
          await upsertSearchDoc(knex, doc);
        }
      }

      tasks += rows.length;
      cursor = rows[rows.length - 1]?.task_id;
      if (rows.length < CASCADE_BATCH_SIZE) {
        break;
      }
    }
  } else {
    logger.warn('[SearchIndexSubscriber] Project task indexer is not registered');
  }

  if (taskCommentIndexer) {
    let cursor: string | undefined;
    while (true) {
      const db = tenantDb(knex, tenant);
      const query = db.table<{ task_comment_id: string }>('project_task_comments as ptc')
        .select('ptc.task_comment_id')
        .where('pp.project_id', projectId)
        .orderBy('ptc.task_comment_id', 'asc')
        .limit(CASCADE_BATCH_SIZE);
      db.tenantJoin(query, 'project_tasks as pt', 'pt.task_id', 'ptc.task_id');
      db.tenantJoin(query, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');

      if (cursor) {
        query.andWhere('ptc.task_comment_id', '>', cursor);
      }

      const rows = await query;
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const doc = await taskCommentIndexer.loadOne(knex, tenant, row.task_comment_id);
        if (doc) {
          await upsertSearchDoc(knex, doc);
        }
      }

      taskComments += rows.length;
      cursor = rows[rows.length - 1]?.task_comment_id;
      if (rows.length < CASCADE_BATCH_SIZE) {
        break;
      }
    }
  } else {
    logger.warn('[SearchIndexSubscriber] Project task comment indexer is not registered');
  }

  return { phases, tasks, taskComments };
}

async function enqueueVisibleUserReindex(tenant: string, userId: string, event: Event): Promise<void> {
  try {
    const { scheduleSearchVisibleUserReindexJob } = await import('../../jobs');
    const jobId = await scheduleSearchVisibleUserReindexJob(tenant, userId);
    logger.debug('[SearchIndexSubscriber] Enqueued visible-user search re-index', {
      eventType: event.eventType,
      eventId: event.id,
      tenant,
      userId,
      jobId,
    });
  } catch (error) {
    logger.error('[SearchIndexSubscriber] Failed to enqueue visible-user search re-index', {
      eventType: event.eventType,
      eventId: event.id,
      tenant,
      userId,
      error,
    });
  }
}

export async function registerSearchIndexSubscriber(): Promise<void> {
  if (isRegistered) {
    return;
  }

  const indexersByEvent = buildIndexersByEvent();
  subscribedEventTypes = [...indexersByEvent.keys()];

  for (const eventType of subscribedEventTypes) {
    await getEventBus().subscribe(eventType, handleSearchIndexEvent, { subscriberId: 'search-index' });
  }

  isRegistered = true;
  logger.info('[SearchIndexSubscriber] Registered search index subscriber', {
    eventTypes: subscribedEventTypes,
  });
}

export async function unregisterSearchIndexSubscriber(): Promise<void> {
  if (!isRegistered) {
    return;
  }

  for (const eventType of subscribedEventTypes) {
    await getEventBus().unsubscribe(eventType, handleSearchIndexEvent);
  }

  const eventTypes = subscribedEventTypes;
  subscribedEventTypes = [];
  isRegistered = false;
  logger.info('[SearchIndexSubscriber] Unregistered search index subscriber', { eventTypes });
}

async function handleSearchIndexEvent(event: Event): Promise<void> {
  const indexers = resolveSearchIndexersForEvent(event.eventType);

  if (indexers.length === 0) {
    logger.warn('[SearchIndexSubscriber] Received event without a registered indexer', {
      eventType: event.eventType,
      eventId: event.id,
    });
    return;
  }

  logger.debug('[SearchIndexSubscriber] Resolved event to search indexers', {
    eventType: event.eventType,
    eventId: event.id,
    objectTypes: indexers.map((indexer) => indexer.objectType),
  });

  if (!isSearchIndexLiveEnabled()) {
    logger.debug('[SearchIndexSubscriber] Live indexing disabled; acknowledging event without DB writes', {
      eventType: event.eventType,
      eventId: event.id,
      searchIndexLive: process.env.SEARCH_INDEX_LIVE ?? 'false',
    });
    return;
  }

  const tenant = extractTenant(event);
  if (!tenant) {
    logger.warn('[SearchIndexSubscriber] Event payload missing tenant', {
      eventType: event.eventType,
      eventId: event.id,
    });
    return;
  }

  // Durable inbound outbox events: search indexing is a DB write performed by
  // this subscriber's own connection, so it is treated as a fenced/lease
  // consumer — at-least-once with a bounded duplicate window. Re-indexing is
  // an idempotent upsert, so a duplicate within the crash window is harmless.
  if (INBOUND_OUTBOX_EVENT_TYPES.has(event.eventType)) {
    let knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'];
    try {
      ({ knex } = await createTenantKnex(tenant));
    } catch (error) {
      // Ledger outage fails open: index normally so a transient DB error never
      // suppresses search indexing.
      logger.warn('[SearchIndexSubscriber] Delivery gate unavailable; delivering normally', {
        eventType: event.eventType,
        eventId: event.id,
        tenant,
        error: error instanceof Error ? error.message : String(error),
      });
      await dispatchSearchIndexEvent(event, tenant, indexers);
      return;
    }
    const outcome = await withInboundOutboxDelivery({
      event: { id: event.id, eventType: event.eventType, payload: event.payload as Record<string, unknown> },
      consumer: INBOUND_OUTBOX_SEARCH_INDEX_CONSUMER,
      db: knex,
      owner: newInboundDeliveryOwner(),
      effect: () => dispatchSearchIndexEvent(event, tenant, indexers),
    });
    if (outcome.status === 'skipped') {
      logger.info('[SearchIndexSubscriber] Skipping already-delivered inbound outbox event', {
        eventId: event.id,
        eventType: event.eventType,
        tenant,
        consumer: INBOUND_OUTBOX_SEARCH_INDEX_CONSUMER,
      });
    } else if (outcome.status === 'failed') {
      logger.warn('[SearchIndexSubscriber] Inbound outbox delivery failed; recovery will retry', {
        eventId: event.id,
        eventType: event.eventType,
        tenant,
        consumer: INBOUND_OUTBOX_SEARCH_INDEX_CONSUMER,
      });
    }
    return;
  }

  await dispatchSearchIndexEvent(event, tenant, indexers);
}

async function dispatchSearchIndexEvent(
  event: Event,
  tenant: string,
  indexers: EntityIndexer[]
): Promise<void> {
  const { knex } = await createTenantKnex(tenant);

  // Schedule deletion events can remove an occurrence while retaining the master.
  if (isDeleteEvent(event.eventType) && event.eventType !== 'SCHEDULE_ENTRY_DELETED') {
    for (const indexer of indexers) {
      const objectId = extractObjectId(event, indexer.objectType);
      if (!objectId) {
        logger.warn('[SearchIndexSubscriber] Delete event payload missing source object id', {
          eventType: event.eventType,
          eventId: event.id,
          objectType: indexer.objectType,
        });
        continue;
      }

      if (indexer.objectType === 'category') {
        // A standard category is indexed once. Keep its link on a surviving board's copy.
        const documents = await tenantDb(knex, tenant).table('app_search_index')
          .where({ object_type: 'category' })
          .whereRaw("metadata->>'category_id' = ?", [objectId])
          .select('object_id');
        for (const document of documents) {
          const surviving = await indexer.loadOne(knex, tenant, document.object_id);
          if (surviving) await upsertSearchDoc(knex, surviving);
          else await deleteSearchDoc(knex, tenant, 'category', document.object_id);
        }
      }

      await deleteSearchDoc(knex, tenant, indexer.objectType, objectId);
      logger.debug('[SearchIndexSubscriber] Deleted search index row', {
        eventType: event.eventType,
        eventId: event.id,
        objectType: indexer.objectType,
        objectId,
      });
    }
    return;
  }

  for (const indexer of indexers) {
    // A location event names a location, not a contact: the cascade is the whole point of
    // subscribing, so it runs instead of the usual single-object upsert.
    if (
      (event.eventType === 'CLIENT_LOCATION_UPDATED' || event.eventType === 'CLIENT_LOCATION_DEACTIVATED')
      && indexer.objectType === 'contact'
    ) {
      const locationId = extractLocationId(event);
      if (!locationId) {
        logger.warn('[SearchIndexSubscriber] Location event payload missing location id', {
          eventType: event.eventType,
          eventId: event.id,
        });
        continue;
      }
      const count = await reindexContactsAtLocation(knex, tenant, locationId);
      logger.debug('[SearchIndexSubscriber] Cascaded contact re-index for a location change', {
        eventType: event.eventType,
        eventId: event.id,
        locationId,
        count,
      });
      continue;
    }

    const objectId = extractObjectId(event, indexer.objectType);
    if (!objectId) {
      logger.warn('[SearchIndexSubscriber] Event payload missing source object id', {
        eventType: event.eventType,
        eventId: event.id,
        objectType: indexer.objectType,
      });
      continue;
    }

    const doc = await indexer.loadOne(knex, tenant, objectId);
    if (!doc) {
      logger.warn('[SearchIndexSubscriber] Source row missing during upsert event', {
        eventType: event.eventType,
        eventId: event.id,
        objectType: indexer.objectType,
        objectId,
      });
      await deleteSearchDoc(knex, tenant, indexer.objectType, objectId);
      continue;
    }

    await upsertSearchDoc(knex, doc);
    logger.debug('[SearchIndexSubscriber] Upserted search index row', {
      eventType: event.eventType,
      eventId: event.id,
      objectType: indexer.objectType,
      objectId,
    });

    if (event.eventType === 'TICKET_UPDATED' && indexer.objectType === 'ticket') {
      const count = await reindexTicketComments(knex, tenant, objectId);
      logger.debug('[SearchIndexSubscriber] Cascaded ticket comment re-index', {
        eventType: event.eventType,
        eventId: event.id,
        ticketId: objectId,
        count,
      });
    }

    if (event.eventType === 'INVOICE_UPDATED' && indexer.objectType === 'invoice') {
      const counts = await reindexInvoiceChildren(knex, tenant, objectId);
      logger.debug('[SearchIndexSubscriber] Cascaded invoice child re-index', {
        eventType: event.eventType,
        eventId: event.id,
        invoiceId: objectId,
        ...counts,
      });
    }

    if (event.eventType === 'PROJECT_UPDATED' && indexer.objectType === 'project') {
      const counts = await reindexProjectChildren(knex, tenant, objectId);
      logger.debug('[SearchIndexSubscriber] Cascaded project child re-index', {
        eventType: event.eventType,
        eventId: event.id,
        projectId: objectId,
        ...counts,
      });
    }

    if (event.eventType === 'PROJECT_TASK_UPDATED' && indexer.objectType === 'project_task') {
      const count = await reindexProjectTaskComments(knex, tenant, objectId);
      logger.debug('[SearchIndexSubscriber] Cascaded project task comment re-index', {
        eventType: event.eventType,
        eventId: event.id,
        taskId: objectId,
        count,
      });
    }

    if (event.eventType === 'USER_ROLES_UPDATED' && indexer.objectType === 'user') {
      await enqueueVisibleUserReindex(tenant, objectId, event);
    }
  }
}

export async function handleSearchIndexEventForTest(event: Event): Promise<void> {
  await handleSearchIndexEvent(event);
}
