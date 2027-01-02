import logger from '@alga-psa/core/logger';
import type { Event } from '@alga-psa/event-schemas';
import { getConnection } from '../../db/db';
import { getEventBus } from '../index';
import { publicEventsFor, type TicketWebhookInternalEvent } from './webhook/webhookEventMap';
import {
  buildTicketWebhookPayload,
  fetchTicketCommentsForWebhook,
  type TicketWebhookSourceEvent,
} from './webhook/webhookTicketPayload';
import { applyPayloadAllowlist, webhookEntityForEventType } from '../../webhooks/payloadFields';
import { fetchTagIdsForEntity } from '../../webhooks/entityTags';
import { matchesEventFilter } from '../../webhooks/eventFilter';
import { buildIdsOnlyPayload } from '../../webhooks/idsOnlyPayload';
import { webhookModel } from '../../webhooks/webhookModel';
import { WebhookDeliveryQueue } from '../../webhooks/WebhookDeliveryQueue';
import {
  INBOUND_OUTBOX_EVENT_TYPES,
  withInboundOutboxDelivery,
  newInboundDeliveryOwner,
} from '@alga-psa/shared/services/email/inboundEmailConsumerDedupe';

/** Stable ledger consumer id for the webhook subscriber. */
const INBOUND_OUTBOX_WEBHOOK_CONSUMER = 'webhook';

const WEBHOOK_TICKET_EVENT_TYPES = [
  'TICKET_CREATED',
  'TICKET_UPDATED',
  'TICKET_STATUS_CHANGED',
  'TICKET_CLOSED',
  'TICKET_ASSIGNED',
  'TICKET_COMMENT_ADDED',
  'TICKET_RESPONSE_STATE_CHANGED',
  'TICKET_PRIORITY_CHANGED',
  'TICKET_UNASSIGNED',
  'TICKET_REOPENED',
  'TICKET_SLA_STAGE_BREACHED',
  'TICKET_EXTERNAL_LINK_ADDED',
  'TICKET_EXTERNAL_LINK_UPDATED',
  'TICKET_EXTERNAL_LINK_REMOVED',
] as const satisfies readonly TicketWebhookInternalEvent[];

let isRegistered = false;

export async function registerWebhookSubscriber(): Promise<void> {
  if (isRegistered) {
    return;
  }

  for (const eventType of WEBHOOK_TICKET_EVENT_TYPES) {
    await getEventBus().subscribe(eventType, handleTicketEvent, { subscriberId: 'webhook' });
  }

  isRegistered = true;
  logger.info('[WebhookSubscriber] Registered webhook ticket event handlers');
}

export async function unregisterWebhookSubscriber(): Promise<void> {
  if (!isRegistered) {
    return;
  }

  for (const eventType of WEBHOOK_TICKET_EVENT_TYPES) {
    await getEventBus().unsubscribe(eventType, handleTicketEvent);
  }

  isRegistered = false;
  logger.info('[WebhookSubscriber] Unregistered webhook ticket event handlers');
}

async function handleTicketEvent(event: unknown): Promise<void> {
  // TEMP DIAGNOSTIC — remove once we've confirmed COMMENT_ADDED reaches the subscriber.
  const rawEventType =
    typeof event === 'object' && event !== null && 'eventType' in event
      ? String((event as { eventType?: unknown }).eventType)
      : 'unknown';
  logger.info('[WebhookSubscriber] handleTicketEvent invoked', { eventType: rawEventType });

  const internalEvent = toTicketWebhookSourceEvent(event);
  if (!internalEvent) {
    logger.info('[WebhookSubscriber] event rejected by toTicketWebhookSourceEvent', { eventType: rawEventType });
    return;
  }

  // Durable inbound outbox events: webhook enqueues are external effects, so the
  // delivery is at-least-once with a bounded duplicate window — fenced
  // reservation -> enqueue -> fenced completion. A crash between reservation and
  // completion leaves an expired reclaimable reservation and redelivery retries
  // the enqueue (a duplicate webhook delivery inside the window is inherent to
  // external effects). See inboundEmailConsumerDedupe.ts.
  const tenantId = internalEvent.payload.tenantId;
  const isCandidate = typeof tenantId === 'string' && tenantId
    && INBOUND_OUTBOX_EVENT_TYPES.has(internalEvent.eventType);
  if (isCandidate) {
    let db: Awaited<ReturnType<typeof getConnection>>;
    try {
      db = await getConnection(tenantId);
    } catch (error) {
      logger.warn('[WebhookSubscriber] Tenant connection unavailable; delivering normally', {
        eventType: rawEventType,
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        await dispatchWebhookDelivery(internalEvent);
      } catch (dispatchError) {
        logger.error('[WebhookSubscriber] Failed to handle ticket event', {
          error: dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
          eventType: rawEventType,
        });
      }
      return;
    }
    const outcome = await withInboundOutboxDelivery({
      event: { id: internalEvent.id, eventType: internalEvent.eventType, payload: internalEvent.payload },
      consumer: INBOUND_OUTBOX_WEBHOOK_CONSUMER,
      db,
      owner: newInboundDeliveryOwner(),
      effect: () => dispatchWebhookDelivery(internalEvent),
    });
    if (outcome.status === 'skipped') {
      logger.info('[WebhookSubscriber] Skipping already-delivered inbound outbox event', {
        eventId: internalEvent.id,
        eventType: rawEventType,
        tenantId,
        consumer: INBOUND_OUTBOX_WEBHOOK_CONSUMER,
      });
    } else if (outcome.status === 'failed') {
      logger.warn('[WebhookSubscriber] Inbound outbox delivery failed; recovery will retry', {
        eventId: internalEvent.id,
        eventType: rawEventType,
        tenantId,
        consumer: INBOUND_OUTBOX_WEBHOOK_CONSUMER,
      });
    }
    return;
  }

  try {
    await dispatchWebhookDelivery(internalEvent);
  } catch (error) {
    logger.error('[WebhookSubscriber] Failed to handle ticket event', {
      error: error instanceof Error ? error.message : 'Unknown error',
      eventType: rawEventType,
    });
  }
}

async function dispatchWebhookDelivery(internalEvent: TicketWebhookBusEvent): Promise<void> {
  const publicEvents = publicEventsFor(internalEvent.eventType);
  if (publicEvents.length === 0) {
    logger.info('[WebhookSubscriber] no public events mapped', { eventType: internalEvent.eventType });
    return;
  }

  const tenantId = internalEvent.payload.tenantId;
  const knex = await getConnection(tenantId);
  const payload = await buildTicketWebhookPayload(internalEvent, knex);

  let tagIdsPromise: Promise<string[]> | undefined;
  for (const publicEventType of publicEvents) {
    const subscribers = await webhookModel.listForEventType(tenantId, publicEventType);
    logger.info('[WebhookSubscriber] resolved subscribers', {
      publicEventType,
      tenantId,
      count: subscribers.length,
    });
    if (subscribers.length === 0) {
      continue;
    }

    const entity = webhookEntityForEventType(publicEventType);

    // Filters run against the full payload, before the per-subscriber allowlist.
    const matchingSubscribers: typeof subscribers = [];
    for (const subscriber of subscribers) {
      const matches = await matchesEventFilter(subscriber.eventFilter, {
        entityType: entity,
        candidateIds: [internalEvent.payload.ticketId],
        payload,
        getTags: () => payload.tags ?? [],
        getTagIds: () => tagIdsPromise ??= fetchTagIdsForEntity(knex, tenantId, internalEvent.payload.ticketId, 'ticket'),
      });
      if (matches) {
        matchingSubscribers.push(subscriber);
      }
    }

    // Per-subscriber allowlist for THIS entity.
    // - subscriber.payloadFields === null/undefined  -> full payload
    // - subscriber.payloadFields[entity] absent        -> full payload for entity
    // - subscriber.payloadFields[entity] === null      -> full payload for entity
    // - subscriber.payloadFields[entity] === [...]     -> only these fields
    const allowlistFor = (sub: {
      payloadFields: Record<string, string[] | null> | null | undefined;
    }): string[] | null => {
      if (sub.payloadFields == null) return null;
      const perEntity = sub.payloadFields[entity];
      return perEntity === undefined || perEntity === null ? null : perEntity;
    };

    // Fetch the full comment thread once if any matching subscriber wants
    // it (full payload OR explicit `comments` selection on the ticket entity).
    const wantsCommentsFor = (sub: {
      payloadFields: Record<string, string[] | null> | null | undefined;
      payloadMode?: string;
    }) => {
      if (sub.payloadMode === 'ids_only') return false;
      const fields = allowlistFor(sub);
      return fields === null || fields.includes('comments');
    };
    const anyWantsComments = entity === 'ticket'
      && matchingSubscribers.some(wantsCommentsFor);
    const fullCommentThread = anyWantsComments
      ? await fetchTicketCommentsForWebhook(knex, tenantId, internalEvent.payload.ticketId)
      : null;

    for (const subscriber of matchingSubscribers) {
      const payloadWithComments = wantsCommentsFor(subscriber) && fullCommentThread !== null
        ? { ...payload, comments: fullCommentThread }
        : payload;
      const subscriberPayload = subscriber.payloadMode === 'ids_only'
        ? buildIdsOnlyPayload(publicEventType, payload, commentIdOf(internalEvent))
        : applyPayloadAllowlist(
          entity,
          payloadWithComments,
          allowlistFor(subscriber),
        );
      await WebhookDeliveryQueue.getInstance().enqueue({
        webhookId: subscriber.webhookId,
        eventId: internalEvent.id,
        eventType: publicEventType,
        occurredAt: internalEvent.timestamp,
        tenantId,
        payload: subscriberPayload,
        attempt: 1,
        deliverAt: Date.now(),
      });
    }
  }
}

function commentIdOf(event: TicketWebhookBusEvent): string | undefined {
  const { commentId, comment } = event.payload as { commentId?: unknown; comment?: { id?: unknown } | null };
  const id = commentId ?? comment?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

type EventPayloadShape = {
  tenantId: string;
  ticketId: string;
  occurredAt?: string;
  changes?: unknown;
  comment?: unknown;
  [key: string]: unknown;
};

type TicketWebhookBusEvent = TicketWebhookSourceEvent & {
  id: string;
  timestamp: string;
};

function toTicketWebhookSourceEvent(event: unknown): TicketWebhookBusEvent | null {
  if (!event || typeof event !== 'object') {
    return null;
  }

  const candidate = event as Partial<Event> & {
    payload?: EventPayloadShape;
  };

  if (
    typeof candidate.id !== 'string'
    || typeof candidate.timestamp !== 'string'
    || typeof candidate.eventType !== 'string'
    || !WEBHOOK_TICKET_EVENT_TYPES.includes(candidate.eventType as TicketWebhookInternalEvent)
    || !candidate.payload
    || typeof candidate.payload.tenantId !== 'string'
    || typeof candidate.payload.ticketId !== 'string'
  ) {
    return null;
  }

  return {
    id: candidate.id,
    timestamp: candidate.timestamp,
    eventType: candidate.eventType as TicketWebhookInternalEvent,
    payload: candidate.payload,
  };
}
